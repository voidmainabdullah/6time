import type { Module, CrmRecord, Widget, Activity, Workflow, WorkflowRun, User } from '#/types'
import type { Calculation, ConditionNode, DashboardWidgetShape } from '#/engine/schema'
import { computeEngineWidget, type WidgetData } from '#/engine/widgets'
import { makeEnv, resolveModule, resolveField } from '#/engine/resolve'
import { formatValue } from '#/engine/calc'
import { unwrapEngineWidget } from '#/engine/syncedWidgets'
import { computeWidgetData, formatNumber } from '#/utils/metrics'
import { canModule, canSeeRecord, fieldAccess, recordScope, type Actor } from '#/genius/permissions/policy'
import { computeAdvanced, advancedWidget } from '#/analytics/registry'
import { formatValue as fmtAdv, type AdvData, type AnalyticsInput, RANGE_LABEL } from '#/analytics/metrics'

export type DashboardSource = { kind:'engine'; widgets:DashboardWidgetShape[] } | { kind:'legacy'; widgets:Widget[] }
export type SummaryFact = { label:string; value:string; detail?:string }
export interface SummarySnapshot { facts:SummaryFact[]; omitted:number; total:number }
interface Input { ws:string; actor:Actor; modules:Module[]; records:CrmRecord[]; calculations:Calculation[]; activities:Activity[]; workflows:Workflow[]; runs:WorkflowRun[]; users?:User[]; now:Date }
const safe = (s:string) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 140)
const num = (x:number) => Number.isFinite(x) ? new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(x) : '—'
const secret = new Set(['password','signature','file','image','document'])
const fieldReadable = (actor:Actor,f:Module['fields'][number]) => fieldAccess(actor.role,f)!=='hidden' && !secret.has(f.type)
const conditionFields = (nodes:ConditionNode[]|undefined):string[] => (nodes??[]).flatMap(n=>{
  if('conditions' in n)return conditionFields(n.conditions)
  const operands=Array.isArray(n.value)?n.value:[n.value]
  return [n.field,...operands.flatMap(v=>v&&typeof v==='object'&&'field' in v?[v.field]:[])]
})
function readableRefs(m:Module,refs:(string|undefined)[],actor:Actor,allClean:boolean){
  return refs.filter((x):x is string=>!!x).every(ref=>{
    if(ref==='__createdAt'||ref==='__updatedAt')return true
    const f=resolveField(m,ref)
    return !!f&&fieldReadable(actor,f)&&(allClean||(!f.calculated&&f.type!=='formula'&&!f.formulaSpec))
  })
}
const card = (label:string,value:string,detail?:string):SummaryFact|null => value==='—' ? null : {label:safe(label),value:safe(value),...(detail?{detail:safe(detail)}:{})}
const change = (delta:number|null|undefined) => delta!==null&&delta!==undefined&&Number.isFinite(delta) ? `Change vs prior period: ${num(delta)}%` : undefined
function advancedFact(w:DashboardWidgetShape,d:AdvData):SummaryFact|null {
  const label=w.title
  const range=w.advanced?.range?RANGE_LABEL[w.advanced.range]:'Widget period'
  const detail=(text?:string)=>[range,text].filter(Boolean).join(' · ')
  switch(d.kind){
    case 'missing': case 'empty':return null
    case 'stat':return card(label,fmtAdv(d.value,d.fmt),detail(d.deltaUnit==='pp'&&d.delta!=null?`Change: ${num(d.delta)} percentage points`:change(d.delta)))
    case 'stream': return card(label,fmtAdv(d.total,d.fmt),detail(change(d.delta)))
    case 'accent':return card(label,fmtAdv(d.value,d.fmt),detail(change(d.delta)))
    case 'ticks':return card(label,fmtAdv(d.value,d.fmt),detail(d.fill==null?undefined:`${d.fillLabel??'Progress'} ${num(d.fill*100)}%`))
    case 'gauge':return card(label,fmtAdv(d.center,d.fmt),detail())
    case 'list':return card(label,fmtAdv(d.total,d.fmt),detail(`${d.items.length} displayed entries`))
    case 'goals':return d.goals.length?card(label,`${d.goals.length} goals`,detail(`${d.goals.filter(g=>g.current>=g.target).length} at or above target`)):null
    case 'flow':return card(label,fmtAdv(d.net,d.fmt),detail('Net'))
    case 'assets':return card(label,num(d.total),detail(`${num(d.recent)} recent`))
    case 'volume':return card(label,num(d.total),detail(change(d.delta)))
    case 'bars':return d.headline?card(label,d.headline.value,detail()):d.items.length?card(label,fmtAdv(Math.max(...d.items.map(i=>i.value)),d.fmt),detail(`Largest of ${d.items.length} displayed groups`)):null
    case 'series':return d.headline?card(label,d.headline.value,detail()):d.labels.length&&d.series.some(s=>s.values.length)?card(label,fmtAdv(Math.max(...d.series.flatMap(s=>s.values)),d.fmt),detail(`Largest displayed value across ${d.labels.length} categories or periods`)):null
    case 'radar':return d.items.length?card(label,fmtAdv(Math.max(...d.items.map(i=>i.value)),d.fmt),detail(`Largest of ${d.items.length} displayed categories`)):null
    case 'ranges':return d.items.length?card(label,fmtAdv(Math.max(...d.items.map(i=>i.max)),d.fmt),detail(`Maximum across ${d.items.length} categories; ${num(d.items.reduce((n,i)=>n+i.count,0))} measurements`)):null
    default:return null
  }
}
function engineFact(w:DashboardWidgetShape,d:WidgetData):SummaryFact|null{
  const period=typeof w.source?.dateRange==='string'?w.source.dateRange: w.source?.dateRange?.preset
  const suffix=period?` · ${period.replace(/_/g,' ')}`:''
  switch(d.kind){
    case 'value': return card(w.title,formatValue(d.value,d.format),`${d.caption??`${d.count} matching records`}${suffix}`)
    case 'percentage':return d.value===null?null:card(w.title,`${num(d.value)}%`,`${d.matched} of ${d.total} records${suffix}`)
    case 'progress':return card(w.title,formatValue(d.value,d.format),`${num(d.pct)}% of ${formatValue(d.target,d.format)} target${suffix}`)
    case 'profit':return card(w.title,formatValue(d.profit,d.format),`Income ${formatValue(d.income,d.format)} · expenses ${formatValue(d.expense,d.format)}${suffix}`)
    case 'series':return d.points.length?card(w.title,formatValue(Math.max(...d.points.map(x=>x.value)),d.format),`Largest of ${d.points.length} displayed groups${suffix}`):null
    case 'rows':return card(w.title,num(d.records.length),`Displayed records${suffix}`)
    // Activity titles may include private record descriptions; exclude that content entirely.
    default:return null
  }
}
/** Recompute using only this actor's readable records. Conservative omissions for calculations or hidden-field widgets
 * are intentional: the dashboard engine can resolve implicit/related references; never export a misleading or private aggregate. */
export function collectDashboardFacts(source:DashboardSource,input:Input):SummarySnapshot {
  const {ws,actor,now}=input
  const visible=input.modules.filter(m=>m.workspaceId===ws&&!m.archived&&canModule(actor.role,m,'view'))
  const clean=visible.filter(m=>m.fields.every(f=>fieldReadable(actor,f)))
  const cleanIds=new Set(clean.map(m=>m.id))
  const visibleById=new Map(visible.map(m=>[m.id,m]))
  const scoped=input.records.filter(r=>{const m=visibleById.get(r.moduleId);return r.workspaceId===ws&&!r.deletedAt&&!r.archived&&!!m&&canSeeRecord(actor,m,r)})
  // No invisible records or fields, including indirect relation reads, ever enter the engine context.
  const modules=visible.map(m=>({...m,fields:m.fields.filter(f=>fieldReadable(actor,f))}))
  const fieldsByModule=new Map(modules.map(m=>[m.id,new Set(m.fields.map(f=>f.id))]))
  const records=scoped.map(r=>({...r,data:Object.fromEntries(Object.entries(r.data).filter(([id])=>fieldsByModule.get(r.moduleId)?.has(id)))}))
  const env=makeEnv(modules,records,now)
  const allClean=visible.length===clean.length&&input.modules.filter(m=>m.workspaceId===ws&&!m.archived).length===visible.length&&visible.every(m=>recordScope(actor.role,m)==='all')
  const advanced:AnalyticsInput={modules,records,activities:input.activities.filter(a=>a.workspaceId===ws&&(!a.moduleId||cleanIds.has(a.moduleId))),workflows:input.workflows.filter(w=>w.workspaceId===ws),runs:input.runs.filter(r=>r.workspaceId===ws),userId:actor.userId,users:input.users?.map(u=>({id:u.id,name:u.name})),now}
  const widgets=source.widgets.filter(w=>w.enabled!==false)
  const facts:SummaryFact[]=[]
  for(const raw of widgets.slice(0,32)){
    try {
      let f:SummaryFact|null=null
      const embedded=source.kind==='legacy'?unwrapEngineWidget(raw as Widget):undefined
      if(source.kind==='engine'||embedded){
        const w=embedded??raw as DashboardWidgetShape
        if(w.type==='advanced'){
          const cfg=w.advanced
          const def=advancedWidget(cfg?.key)
          const target=visible.find(m=>m.id===cfg?.modules?.[0])
          const workload=def?.section==='Workload'&&target&&readableRefs(target,[cfg?.field,cfg?.groupBy],actor,allClean)
          if(allClean||workload)f=advancedFact(w,computeAdvanced(advanced,cfg))
        }else if(w.type==='calculation'){
          if(allClean)f=engineFact(w,computeEngineWidget(w,env,{calculations:input.calculations,canView:id=>cleanIds.has(id)}))
        }else{
          const m=resolveModule(visible,w.source?.entity)
          const s=w.source
          const defaultGroup=['bar_chart','pie_chart','doughnut_chart','status_breakdown'].includes(w.type)&&!s?.groupBy?m?.fields.find(f=>(f.type==='dropdown'||f.type==='radio')&&f.options?.length)?.id:undefined
          const refs=[s?.field,s?.expenseField,s?.groupBy,s?.dateField,typeof s?.dateRange==='object'?s.dateRange.field:undefined,defaultGroup,...conditionFields(s?.filters)]
          if(m&&readableRefs(m,refs,actor,allClean))f=engineFact(w,computeEngineWidget(w,env,{canView:id=>visible.some(v=>v.id===id)}))
        }
      }else{
        let w=raw as Widget
        if(w.type==='tasks'&&!w.moduleId)w={...w,moduleId:modules.find(m=>m.system==='tasks')?.id}
        const m=visible.find(m=>m.id===w.moduleId)
        const fallback=w.type==='pipeline'&&!w.groupBy?m?.fields.find(f=>f.type==='dropdown'||f.type==='radio')?.id:w.type==='revenue'&&!w.fieldId?m?.fields.find(f=>f.type==='currency')?.id:undefined
        const refs=[w.fieldId,w.expenseFieldId,w.groupBy,w.dateField,fallback,...w.filters.map(f=>f.fieldId)]
        if(m&&readableRefs(m,refs,actor,allClean)&&w.type!=='tasks'&&w.type!=='calendar'&&!w.conditions){
          const d=computeWidgetData(w,modules,records,env.ctx,now,actor)
          const field=resolveField(m,w.fieldId)
          const currency=field?.type==='currency'?(field.currency??'USD'):undefined
          if(d.kind==='value')f=card(w.title,formatNumber(d.value,currency),`${d.count} matching records · ${w.dateRange}`)
          else if(d.kind==='revenue')f=card(w.title,formatNumber(d.total,currency),`${d.points.length} periods · ${w.dateRange}`)
          else if(d.kind==='series'&&d.points.length)f=card(w.title,formatNumber(Math.max(...d.points.map(p=>p.value)),currency),`Largest of ${d.points.length} displayed groups · ${w.dateRange}`)
          else if(d.kind==='rows')f=card(w.title,num(d.records.length),'Displayed records')
        }
      }
      if(f)facts.push(f)
    }catch{/* Unavailable/invalid source; shown as an omission, never a fabricated zero. */}
  }
  return {facts,omitted:widgets.length-facts.length,total:widgets.length}
}
