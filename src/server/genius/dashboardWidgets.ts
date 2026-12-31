import { z } from 'zod'
import { ADVANCED_WIDGETS, advancedWidget } from '#/analytics/registry'
import { AGGREGATIONS, OPERATIONS, PRESETS, WIDGET_KINDS, WIDGET_VARIANTS, schemasFor, type DashboardWidgetShape } from '#/engine/schema'
import { validateConfig } from '#/engine/validate'
import { wrapEngineWidget, unwrapEngineWidget } from '#/engine/syncedWidgets'
import type { Module, Widget } from '#/types'
import type { CrmRepository } from '#/server/crm/repository'
import { sameJson } from '#/server/crm/repository'
import { mapLimit } from '#/lib/batch'
import { ApiError } from '#/server/http'
import type { SchemaOp } from './schemaOps'

/** No arbitrary component code, raw queries, client-provided approval metadata, or opaque model JSON. */
const Engine = schemasFor(6).bodies.dashboard_widgets
const Ref = z.string().min(1).max(120)
const Patch = z.object({ title: z.string().min(1).max(120).optional(), type: z.enum(WIDGET_KINDS).optional(), source: z.record(z.string(), z.unknown()).optional(), layout: z.record(z.string(), z.unknown()).optional(), format: z.record(z.string(), z.unknown()).optional(), style: z.record(z.string(), z.unknown()).optional(), advanced: z.record(z.string(), z.unknown()).optional(), calculation: z.union([Ref,z.record(z.string(), z.unknown())]).optional(), target: z.number().optional(), limit: z.number().int().optional(), enabled: z.boolean().optional(), definition: z.string().max(300).optional() }).strict()
const Position=z.number().int().min(0).max(59)
const Change = z.discriminatedUnion('action', [
 z.object({action:z.literal('add'),widget:z.unknown()}).strict(),
 z.object({action:z.literal('update'),widgetId:Ref,patch:Patch}).strict(),
 z.object({action:z.literal('remove'),widgetId:Ref}).strict(),
 z.object({action:z.literal('move'),widgetId:Ref,order:Position}).strict(),
 z.object({action:z.literal('resize'),widgetId:Ref,w:z.number().int().min(1).max(4),h:z.number().int().min(1).max(3)}).strict(),
 z.object({action:z.literal('duplicate'),widgetId:Ref,newId:Ref,title:z.string().min(1).max(120).optional(),order:Position.optional()}).strict(),
 z.object({action:z.literal('reorder'),widgetIds:z.array(Ref).max(60)}).strict(),
 z.object({action:z.literal('organize')}).strict()
])
const ChangeList = z.array(Change).min(1).max(60)
export const WidgetNames = () => ADVANCED_WIDGETS.map(w => `${w.key} (${w.title}; ${w.definition}; options ${JSON.stringify(w.options)}; size ${w.size.w}x${w.size.h})`).join('; ')
export const widgetPlannerContract = () => `Use dashboard.create with widgets [{id,title,type:"metric",engineWidget:{id,title,type,layout:{w:2,h:2,order:0},source?:{entity,field,aggregation,groupBy,dateField,dateRange,filters},style?,advanced?,format?,target?,calculation?,limit?}}] for new dashboards; engine widget types: ${WIDGET_KINDS.join(', ')}. aggregation is ${AGGREGATIONS.join(', ')}; dateRange presets ${PRESETS.join(', ')} (or {preset,from,to,field,bucket}); style.variant ${WIDGET_VARIANTS.join(', ')}. Filter condition {field,operator,value} (operator equal,not_equal,greater_than,less_than,contains,between,in,is_empty,etc). Inline calculation is {type:"calculation",name,entity:<real module ID>,scope:"aggregate",operation:<one of ${OPERATIONS.join(", ")}>,inputs:[{field:<real field ID>} or {value:<constant>} or {calc:{operation,inputs}}],filters?,groupBy?,dateRange?,output?:{type,precision,currency}}. Do not use saved local calculation IDs. Advanced fixed metrics resolve canonical CRM sources by definition; do not pretend a fixed metric accepts custom modules/filters; use standard or configurable advanced reports instead. Advanced widgets use type "advanced" and advanced:{key,modules?,field?,groupBy?,range?,scope?,chart?,goalRevenue?,goalDeals?}; registry: ${WidgetNames()}. For EXISTING dashboard use object.update kind dashboard objectId EXACT visible existing ID patch:{widgetChanges:[{action:"add",widget:<engine widget, matching shape above>},{action:"update",widgetId:"real existing widget ID",patch:{source?:{only changed source settings},style?,advanced?,title?,type?,layout?,target?,calculation?,limit?}}]}. Additional widgetChanges actions: {action:"remove",widgetId}, {action:"move",widgetId,order:<zero-based index>}, {action:"resize",widgetId,w:1..4,h:1..3}, {action:"duplicate",widgetId,newId,title?,order?}, {action:"reorder",widgetIds:[ALL existing IDs exactly once]}, {action:"organize"} (summary cards first, then charts, then detail tables; preserves sizes/source). New widget layout order may be explicit; new widgets without layout get sensible defaults. Use one dashboard edit operation with all changes, do not replace entire widget list or invent IDs for existing widgets. If multiple dashboards or widgets match the requested name, or dashboard is missing, return [] and ask the user to name a synced dashboard; never silently select one. Local-only private dashboards are not server-visible; ask user to explicitly copy to workspace from Dashboards. Every widget needs real compatible fields; never invent data.`
const fail = (message:string): never => { throw new ApiError(422,'dashboard_widget_invalid',`${message} Nothing was changed.`,{details:{}}) }
const numeric = new Set(['number','currency','percentage','rating','formula'])
const choice = new Set(['dropdown','radio','multiSelect','checkboxes','tags'])
const userFields = new Set(['user','users','userSelect','member','assignee','people'])
const obj = (x:unknown):Record<string,unknown> => x && typeof x==='object' && !Array.isArray(x) ? x as Record<string,unknown> : {}

function fieldType(m:Module, id:string|undefined) { return id ? m.fields.find(f=>f.id===id)?.type : undefined }
export function validateEngineWidget(raw:unknown, modules:Module[]):DashboardWidgetShape {
  let input=obj(raw)
  if(!input.layout){const adv=advancedWidget(obj(input.advanced).key as string);const small=['kpi','record_count','revenue','average','percentage','progress','conditional_stat','calculation'].includes(String(input.type));input={...input,layout:{w:adv?.size.w??(small?1:2),h:adv?.size.h??(small?1:2),order:1000}}}
  const parsed=Engine.safeParse({type:'dashboard_widget',name:input.title,widget:input})
  if(!parsed.success) return fail(`Invalid dashboard widget (${parsed.error.issues[0]?.path.join('.') || 'shape'}).`)
  const w=parsed.data.widget
  if(w.type==='calculation'&&w.source){if(typeof w.calculation==='object'&&w.source.entity&&w.source.entity!==w.calculation.entity)fail('Calculation source must match its own entity.');delete w.source}
  // A saved calculation in the local engine store is not a server-resolvable reference.
  if(typeof w.calculation==='string') fail('For a synced calculation widget, use an inline aggregate calculation rather than a local saved-calculation ID.')
  if(w.calculation&&w.type!=='calculation')fail('Use type calculation for an inline aggregate calculation.')
  if(w.calculation && typeof w.calculation==='object' && w.calculation.scope!=='aggregate') fail('A synced calculation widget requires an aggregate calculation, not a record write.')
  if(w.calculation&&typeof w.calculation==='object'&&!modules.some(m=>m.id===obj(w.calculation).entity&&!m.archived))fail('The calculation must bind to a real source module ID.')
  const res=validateConfig(parsed.data,{modules,calculations:[],rules:[]},'dashboard_widgets')
  if(!res.ok) fail(res.errors[0]?.message || 'Invalid dashboard widget source.')
  if(w.source?.entity && !modules.some(m=>m.id===w.source?.entity && !m.archived)) fail('The source must be an existing module ID in this workspace.')
  // The renderer uses actual IDs. Reject guessed field names/hidden or missing fields instead of silently computing from other data.
  if(w.source?.entity){const m=modules.find(m=>m.id===w.source!.entity)!;for(const f of [w.source.field,w.source.groupBy,w.source.dateField,w.source.expenseField,typeof w.source.dateRange==='object'?w.source.dateRange.field:undefined])if(f && !['__createdAt','__updatedAt'].includes(f) && !m.fields.some(x=>x.id===f))fail(`The widget references a missing field ${f}.`)}
  if(w.type==='progress'&&!(typeof w.target==='number'&&w.target>0))fail('A progress widget needs a positive target.')
  const range=w.source?.dateRange
  if(typeof range==='object'&&range.preset==='custom'){
    if(!range.from&&!range.to)fail('A custom date range needs at least one bound.')
    if([range.from,range.to].some(d=>d&&!Number.isFinite(Date.parse(d))))fail('Custom date range bounds must be valid dates.')
    if(range.from&&range.to&&Date.parse(range.from)>Date.parse(range.to))fail('Custom date range ends before it starts.')
  }
  if((w.type==='bar_chart'||w.type==='pie_chart'||w.type==='doughnut_chart'||w.type==='status_breakdown')&&!w.source?.groupBy){const m=modules.find(x=>x.id===w.source?.entity);if(!m?.fields.some(f=>['dropdown','radio'].includes(f.type)&&f.options?.length))fail('This chart needs a real group-by field.')}
  if(w.type==='advanced'){
    if(w.source||w.calculation)fail('Advanced widgets use their catalog definition and advanced configuration, not an ignored source/calculation override.')
    const a=w.advanced, def=advancedWidget(a?.key)
    if(!a || !def) return fail('That advanced analytics key is not in the Add Widget catalog.')
    const o=def.options, ids=a.modules??[]
    if(ids.length!==new Set(ids).size || (!o.modules && ids.length) || (o.modules==='one' && ids.length!==1) || (o.modules==='many' && !ids.length))fail(`Select ${o.modules==='one'?'one source module':'valid source modules'} for ${def.title}.`)
    const m=modules.find(m=>m.id===ids[0]&&!m.archived)
    if(ids.some(id=>!modules.some(x=>x.id===id&&!x.archived)))fail('An advanced widget references a missing source module.')
    if(a.field && (!o.field || !m || !fieldType(m,a.field)))fail(`Choose an existing field for ${def.title}.`)
    if(a.groupBy && (!o.groupBy || !m || !fieldType(m,a.groupBy)))fail(`Choose an existing group field for ${def.title}.`)
    if(o.groupByType==='status' && (!m || !choice.has(fieldType(m,a.groupBy)??'')))fail(`Choose a choice/status field for ${def.title}.`)
    if(o.groupByType==='assignee' && (!m || !userFields.has(fieldType(m,a.groupBy)??'')))fail(`Choose a user field for ${def.title}.`)
    if(o.fieldType==='status' && (!m || !choice.has(fieldType(m,a.field)??'')))fail(`Choose a completion/status field for ${def.title}.`)
    if(a.field && o.fieldType!=='status' && (!m || !numeric.has(fieldType(m,a.field)??'')))fail(`Choose a numeric field for ${def.title}.`)
    if(o.fieldType==='numericRequired' && !a.field)fail('Choose a numeric field for Metric range.')
    if(a.chart && !o.chart?.includes(a.chart))fail(`That chart is not supported by ${def.title}.`)
    if(a.range && !o.range || a.scope && !o.scope || (a.goalDeals!==undefined || a.goalRevenue!==undefined) && !o.goals)fail(`An option is not supported by ${def.title}.`)
  }
  return w
}

/** Convert only older widgets whose calculation has an exact engine equivalent. */
function fromLegacy(w:Widget, order:number):DashboardWidgetShape|undefined {
  const types:Record<string,DashboardWidgetShape['type']>={stat:'kpi',metric:'kpi',number:'kpi',kpi:'kpi',count:'record_count',bar:'bar_chart',line:'line_chart',pie:w.donut===false?'pie_chart':'doughnut_chart',table:'table',recentRecords:'recent_records',recentActivities:'recent_activity',progress:'progress',revenue:'revenue',average:'average',percentage:'percentage',profit_loss:'profit_loss',status:'status_breakdown',conditional:'conditional_stat',calculation:'calculation'}
  const type=types[w.type];if(!type||w.conditions)return undefined
  const ops:Record<string,string>={equals:'equal',not_equals:'not_equal',greater:'greater_than',less:'less_than',contains:'contains',not_contains:'not_contains',empty:'is_empty',not_empty:'is_not_empty'}
  if(w.filters?.some(f=>!ops[f.op]))return undefined
  const ranges:Record<string,string>={'7d':'last_7_days','30d':'last_30_days','90d':'last_90_days',year:'this_year'}
  const preset=ranges[w.dateRange]??w.dateRange??'all'
  const raw={id:w.id,type,title:w.title,enabled:w.enabled,layout:{w:w.w??1,h:w.h??1,order},format:w.format,target:w.target,limit:w.limit,definition:w.definition,calculation:w.calculation,source:w.moduleId?{entity:w.moduleId,field:w.fieldId,expenseField:w.expenseFieldId,aggregation:w.agg==='avg'?'average':w.agg??'count',groupBy:w.groupBy??(['bar','pie','status'].includes(w.type)?w.fieldId:undefined),dateField:w.dateField,dateRange:{preset,from:w.dateFrom,to:w.dateTo,bucket:w.bucket},filters:(w.filters??[]).map(f=>({field:f.fieldId,operator:ops[f.op],value:f.value}))}:undefined}
  return raw as DashboardWidgetShape
}
/** Only add or replace a single identified widget; unrelated widgets are preserved verbatim. */
export function applyWidgetChanges(old:Widget[], raw:unknown, modules:Module[]):Widget[] {
  const parsed=ChangeList.safeParse(raw)
  if(!parsed.success) return fail('Invalid dashboard widget changes.')
  const next=structuredClone(old)
  let arranged=false
  const insert=(w:Widget,order:number)=>{next.splice(Math.min(Math.max(order,0),next.length),0,w);arranged=true}
  const layout=(w:Widget,order:number)=>{const e=unwrapEngineWidget(w);return e?wrapEngineWidget({...e,layout:{...e.layout,order}}):w}
  const rank=(w:Widget)=>{const e=unwrapEngineWidget(w);const t=e?.type??w.type;const a=e?.advanced?.key??'';return ['kpi','record_count','revenue','average','percentage','progress','conditional_stat','calculation','metric','stat','count'].includes(t)||a.startsWith('kpi_')?0:['table','recent_records','recent_activity','recentRecords','recentActivities'].includes(t)?2:1}
  for(const c of parsed.data){
    if(c.action==='add'){
      const w=validateEngineWidget(c.widget,modules)
      if(next.some(x=>x.id===w.id))fail(`Widget ID ${w.id} already exists; use update.`)
      insert(wrapEngineWidget(w),w.layout.order)
      continue
    }
    if(c.action==='organize'){next.sort((a,b)=>rank(a)-rank(b));arranged=true;continue}
    if(c.action==='reorder'){
      const ids=c.widgetIds
      if(ids.length!==next.length||new Set(ids).size!==next.length||ids.some(id=>!next.some(w=>w.id===id)))fail('Reorder must name every current widget exactly once.')
      const ordered=ids.map(id=>next.find(w=>w.id===id)!)
      next.splice(0,next.length,...ordered);arranged=true;continue
    }
    const at=next.findIndex(w=>w.id===c.widgetId)
    if(at<0)fail(`Widget ${c.widgetId} no longer exists. Choose its real ID.`)
    if(c.action==='remove'){next.splice(at,1);arranged=true;continue}
    if(c.action==='move'){const [w]=next.splice(at,1);insert(w,c.order);continue}
    if(c.action==='resize'){const w=next[at];const e=unwrapEngineWidget(w);next[at]=e?wrapEngineWidget({...e,layout:{...e.layout,w:c.w,h:c.h}}):{...w,w:c.w as Widget['w'],h:c.h as Widget['h']};continue}
    const base=unwrapEngineWidget(next[at])??fromLegacy(next[at],at)
    if(!base) return fail(`Widget ${c.widgetId} is an older-format widget; use its existing legacy editor or create an engine widget.`)
    if(c.action==='duplicate'){
      if(next.some(x=>x.id===c.newId))fail('Duplicate widget ID must be new.')
      const w=validateEngineWidget({...base,id:c.newId,title:c.title??base.title+' (copy)'},modules)
      insert(wrapEngineWidget(w),c.order??at+1);continue
    }
    const p=c.patch
    // A new module cannot inherit the old module's field/filter references.
    const source=p.source && p.source.entity && p.source.entity!==base.source?.entity?p.source:p.source?{...base.source,...p.source}:base.source
    const advanced=p.advanced && (p.advanced.key&&p.advanced.key!==base.advanced?.key||p.advanced.modules&&JSON.stringify(p.advanced.modules)!==JSON.stringify(base.advanced?.modules))?p.advanced:p.advanced?{...base.advanced,...p.advanced}:base.advanced
    const candidate={...base,...p,id:base.id,source,advanced,...(p.layout?{layout:{...base.layout,...p.layout}}:{}),...(p.style?{style:{...base.style,...p.style}}:{})}
    if(p.type&&p.type!==base.type){if(p.type!=='advanced')delete candidate.advanced;else {delete candidate.source;delete candidate.calculation}if(p.type!=='calculation')delete candidate.calculation;if(!p.style&&candidate.style)candidate.style=candidate.style.color?{color:candidate.style.color}:undefined}
    const w=wrapEngineWidget(validateEngineWidget(candidate,modules))
    next[at]=w
    if(p.layout&&typeof p.layout.order==='number'){next.splice(at,1);insert(w,p.layout.order)}
  }
  if(next.length>60)fail('A dashboard can hold at most 60 widgets.')
  return JSON.parse(JSON.stringify(arranged?next.map(layout):next)) as Widget[]
}

export function engineRefs(raw:unknown):string[]{
  const w=obj(raw),s=obj(w.source),a=obj(w.advanced),c=obj(w.calculation)
  const refs:unknown[]=[s.entity,c.entity,...(Array.isArray(a.modules)?a.modules:[])]
  const calc=(node:unknown,depth=0)=>{if(!node||typeof node!=='object'||depth>6)return;const x=obj(node);refs.push(obj(x.related).entity);for(const i of Array.isArray(x.inputs)?x.inputs:[])calc(obj(i).calc,depth+1);calc(obj(x.then).calc,depth+1);calc(obj(x.else).calc,depth+1)}
  if(w.calculation&&typeof w.calculation==='object')calc(c)
  return [...new Set(refs.filter((x):x is string=>typeof x==='string'))]
}
export function modulesForOps(modules: unknown[],ops:SchemaOp[]):Module[]{const result=modules.map(x=>({...obj(x),fields:[...(Array.isArray(obj(x).fields)?obj(x).fields as unknown[]:[])]})) as unknown as Module[];for(const o of ops){if(o.op==='module.create')result.push(o.module as unknown as Module);if(o.op==='field.add')result.find(m=>m.id===o.moduleId)?.fields.push(o.field as never);if(o.op==='formula.create')result.find(m=>m.id===o.moduleId)?.fields.push({...o.field,type:'formula'} as never)}return result}
/** Only the actor's own server-verified field permissions; owner is unrestricted by the membership field map. */
export async function dashboardModules(repo:CrmRepository,ws:string,snap:Awaited<ReturnType<CrmRepository['snapshot']>>,ops:SchemaOp[]=[]):Promise<Module[]> {
  const modules=modulesForOps((snap.modules??[]).filter(m=>!m.deletedAt),ops)
  if(!snap.workspace||snap.workspace.role==='owner')return modules
  const persisted=new Set((snap.modules??[]).map(m=>m.id))
  const checks=await mapLimit(modules.filter(m=>persisted.has(m.id)),4,async m=>({id:m.id,access:await repo.myFieldAccess(ws,m.id)}))
  const byId=new Map<string,Record<string,string>>()
  for(const c of checks){if(c.status==='rejected'||!c.value.access)throw new ApiError(403,'forbidden','Cannot verify access to dashboard source fields. Nothing was changed.',{details:{}});byId.set(c.value.id,c.value.access)}
  const role=String(snap.workspace.role??'');const roleKeys=[role,`role_${role}`]
  return modules.filter(m=>!roleKeys.some(k=>m.permissions?.[k]?.view===false||m.recordScope?.[k]==='none')).map(m=>({...m,fields:m.fields.filter(f=>byId.get(m.id)?.[f.id]!=='hidden'&&!roleKeys.some(k=>f.permissions?.[k]==='hidden'))}))
}
export function normalizeDashboardWidgets(widgets:any[],modules:Module[]):any[]{
 const ids=new Set<string>()
 const validated=widgets.map((w,i)=>{
  if(ids.has(w.id))fail(`Duplicate widget ID ${w.id}.`);ids.add(w.id)
  const legacy=fromLegacy(w,i)
  if(!w.engineWidget&&!legacy)fail('New dashboard widgets need a supported typed calculation or visualization.')
  const eng=validateEngineWidget(w.engineWidget??legacy,modules)
  if(eng.id!==w.id||eng.title!==w.title)fail('Widget envelope must match the engine widget ID and title.')
  return eng
 }).sort((a,b)=>a.layout.order-b.layout.order)
 return validated.map((eng,i)=>JSON.parse(JSON.stringify(wrapEngineWidget({...eng,layout:{...eng.layout,order:i}}))))
}

/** Server pins version and exact reviewed final layout before an approval card is stored. */
export async function prepareDashboardChanges(repo:CrmRepository, ws:string, ops:SchemaOp[], request?:string):Promise<SchemaOp[]> {
  if(!ops.some(o=>o.op==='dashboard.create'||o.op==='object.update'&&o.kind==='dashboard'))return ops
  const snap=await repo.snapshot(ws,null,1);const modules=await dashboardModules(repo,ws,snap,ops)
  const seen=new Set<string>()
  const out:SchemaOp[]=[]
  for(const o of ops){
    if(o.op==='dashboard.create'){
      out.push({...o,dashboard:{...o.dashboard,widgets:normalizeDashboardWidgets(o.dashboard.widgets,modules)}});continue
    }
    if(o.op!=='object.update'||o.kind!=='dashboard'){out.push(o);continue}
    if(seen.has(o.objectId))fail('Group all changes to one dashboard into one operation.');seen.add(o.objectId)
    if(o.objectId===`dash_overview_${ws}`)throw new ApiError(422,'needs_clarification','This is the local Overview mirror, not a synced dashboard. Copy it to the workspace from Dashboards first.',{details:{}})
    const available=(snap.objects??[]).filter(x=>x.kind==='dashboard'&&!x.deletedAt&&x.id!==`dash_overview_${ws}`)
    if(request && available.length>1){
      const tokens=(s:string)=>` ${s.toLowerCase().replace(/[^\p{L}\p{N}_.:-]+/gu,' ').trim()} `
      const text=tokens(request);const exactIds=available.filter(d=>text.includes(tokens(d.id)));const hits=available.map(d=>({id:d.id,score:d.name&&text.includes(tokens(d.name))?tokens(d.name).length:0})).filter(x=>x.score>0);const top=Math.max(0,...hits.map(x=>x.score));const named=exactIds.length?exactIds:hits.filter(x=>x.score===top)
      if(named.length!==1||named[0].id!==o.objectId)throw new ApiError(422,'needs_clarification','Which synced dashboard should I change? Name exactly one from Dashboards; nothing has changed.',{details:{}})
    }
    const row=await repo.getObject(ws,'dashboard',o.objectId).catch((e:unknown)=>{if(e instanceof ApiError&&e.status===404)throw new ApiError(422,'needs_clarification','I cannot find that synced dashboard. Local-only dashboards need an explicit workspace copy first. Nothing was changed.',{details:{}});throw e})
    const old=(Array.isArray(row.doc.widgets)?row.doc.widgets:[]) as Widget[]
    const {widgetChanges,...plain}=o.patch
    if(request&&Array.isArray(widgetChanges)&&widgetChanges.some(x=>obj(x).action==='remove')&&!/\b(remove|delete|drop|replace|clear|hata|hatao)\b/i.test(request))fail('Removing widgets requires an explicit removal request.')
    if(Object.keys(plain).some(k=>k!=='name'&&k!=='widgets'))fail('Only the dashboard name and widget layout can be edited here.')
    if(plain.name!==undefined && (typeof plain.name!=='string'||!plain.name.trim()||plain.name.length>200))fail('Invalid dashboard name.')
    if(widgetChanges!==undefined && plain.widgets!==undefined)fail('Use widgetChanges or widgets, not both.')
    if(Array.isArray(plain.widgets)&&old.some(w=>!(plain.widgets as any[]).some(x=>x?.id===w.id))&&request&&!/\b(remove|delete|drop|replace|clear)\b/i.test(request))fail('The proposed complete list would remove existing widgets. Ask Genius to edit by widget ID instead.')
    const widgets=widgetChanges!==undefined?applyWidgetChanges(old,widgetChanges,modules):Array.isArray(plain.widgets)?normalizeDashboardWidgets(plain.widgets.map((w:any)=>({...old.find(x=>x.id===w?.id),...w})),modules):undefined
    out.push({...o, dashboardVersion:row.version, patch:{...plain,...(widgets?{widgets}:{})}, reviewedDashboard:widgets??old})
  }
  return out
}
export function validateReviewedWidgets(current:unknown[],next:unknown[],modules:Module[]){
 const sameContent=(a:unknown,b:unknown)=>{const strip=(x:unknown)=>{const w=obj(x),e=obj(w.engineWidget);const {w:_w,h:_h,order:_o,...rest}=w;const {layout:_l,...eng}=e;return {...rest,...(w.engineWidget?{engineWidget:eng}:{})}};return sameJson(strip(a),strip(b))}
 const ids=new Set<string>()
 for(const raw of next){const w=obj(raw),id=String(w.id??'');if(!id||ids.has(id))fail('Widget IDs must be unique.');ids.add(id);if(typeof w.w!=='number'||w.w<1||w.w>4||typeof w.h!=='number'||w.h<1||w.h>3)fail('Invalid widget layout.');const before=current.find(x=>obj(x).id===id);if(!before||!sameContent(before,w))normalizeDashboardWidgets([w],modules)}
}
export function dashboardReviewMatches(actual:unknown,reviewed:unknown):boolean{return Array.isArray(actual)&&Array.isArray(reviewed)&&sameJson(actual,reviewed)}
