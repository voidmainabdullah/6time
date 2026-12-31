import { describe, expect, it, vi } from 'vitest'
import { ADVANCED_WIDGETS } from '#/analytics/registry'
import { WIDGET_KINDS, type DashboardWidgetShape } from '#/engine/schema'
import { applyWidgetChanges, dashboardModules, prepareDashboardChanges, validateEngineWidget } from '#/server/genius/dashboardWidgets'
import { CrmRepository } from '#/server/crm/repository'
import { compileSchemaOps, runSchemaAction, runSchemaPlan, SchemaOp, verifySchemaAction } from '#/server/genius/schemaOps'
import { wrapEngineWidget, unwrapEngineWidget } from '#/engine/syncedWidgets'
import type { Widget, Module } from '#/types'
import { ApiError } from '#/server/http'

const modules = [{id:'deals',name:'Deals',workspaceId:'ws',fields:[{id:'amount',name:'amount',label:'Amount',type:'number'},{id:'stage',name:'stage',label:'Stage',type:'dropdown',options:[{id:'done',label:'Done'},{id:'open',label:'Open'}]},{id:'owner',name:'owner',label:'Owner',type:'user'},{id:'date',name:'date',label:'Date',type:'date'}]}] as unknown as Module[]
function widget(over:Partial<DashboardWidgetShape>={}):DashboardWidgetShape{return {id:'w1',title:'Deal value',type:'kpi',source:{entity:'deals',field:'amount',aggregation:'sum'},layout:{w:1,h:1,order:0},...over}}
function mockRepo(existing:Widget[]=[wrapEngineWidget(widget())]){
  let row={name:'Sales board',version:1,doc:{widgets:existing,name:'Sales board'}}
  const api={snapshot:vi.fn(async()=>({modules,objects:[]})),listWorkspaces:vi.fn(async()=>[{id:'ws',permissions:['dashboards.manage']}]),getObject:vi.fn(async(ws:string,_k:string,id:string)=>{if(ws!=='ws'||id!=='sales')throw new ApiError(404,'not_found','Target dashboard does not exist');return structuredClone(row)}),upsertObject:vi.fn(async(ws:string,input:any)=>{if(ws!=='ws'||input.expectedVersion!==row.version)throw new ApiError(409,'version_conflict','conflict');row={name:input.name,version:row.version+1,doc:structuredClone(input.doc)};return {value:structuredClone(row),verified:true}})}
  return {repo:api as unknown as CrmRepository, api, row:()=>row, otherEdit:()=>{row.version++;row.doc.name='Other edit'}}
}
const add=(w:DashboardWidgetShape)=>SchemaOp.parse({id:'a',op:'object.update',kind:'dashboard',objectId:'sales',patch:{widgetChanges:[{action:'add',widget:w}]}})

describe('Genius synced dashboard capability',()=>{
  it('allows every existing advanced catalog key with appropriate typed options',()=>{
    for(const d of ADVANCED_WIDGETS){
      const o=d.options;const cfg:any={key:d.key,...(o.modules?{modules:['deals']}:{}),...(o.field?{field:o.fieldType==='status'?'stage':'amount'}:{}),...(o.groupBy?{groupBy:o.groupByType==='assignee'?'owner':'stage'}:{}),...(o.range?{range:'30d'}:{}),...(o.scope?{scope:'team'}:{}),...(o.chart?{chart:o.chart[0]}:{})}
      expect(()=>validateEngineWidget(widget({type:'advanced',source:undefined,advanced:cfg}),modules),d.key).not.toThrow()
    }
  })
  it('allows all standard renderer types with appropriate typed values',()=>{
    for(const type of WIDGET_KINDS.filter(x=>x!=='advanced')){
      const w=widget({type,source:{entity:'deals',field:'amount',expenseField:'amount',aggregation:'sum',groupBy:'stage',dateField:'date',filters:[{field:'stage',operator:'equal',value:'done'}]},target:10,...(type==='calculation'?{calculation:{type:'calculation',name:'Total',entity:'deals',scope:'aggregate',operation:'sum',inputs:[{field:'amount'}]}}:{})})
      expect(()=>validateEngineWidget(w,modules),type).not.toThrow()
    }
  })
  it('refuses unknown catalog keys, incompatible aggregations, invented fields and arbitrary payloads',()=>{
    expect(()=>validateEngineWidget(widget({type:'advanced',source:undefined,advanced:{key:'fake'}}),modules)).toThrow()
    expect(()=>validateEngineWidget(widget({source:{entity:'deals',field:'stage',aggregation:'sum'}}),modules)).toThrow()
    expect(()=>validateEngineWidget(widget({source:{entity:'other',field:'amount',aggregation:'sum'}}),modules)).toThrow()
    expect(()=>validateEngineWidget({...widget(),script:'x'},modules)).toThrow()
  })
  it('validates non-owner field access from the signed-in repository and fails closed',async()=>{
    const repo={myFieldAccess:vi.fn(async()=>({amount:'hidden'}))} as unknown as CrmRepository
    const snap={workspace:{role:'manager'},modules} as never
    const allowed=await dashboardModules(repo,'ws',snap)
    expect(allowed[0].fields.map(f=>f.id)).not.toContain('amount')
    expect(()=>validateEngineWidget(widget(),allowed)).toThrow()
    await expect(dashboardModules({myFieldAccess:async()=>null} as unknown as CrmRepository,'ws',snap)).rejects.toMatchObject({code:'forbidden'})
  })
  it('changes source calculation and chart without losing other widgets or settings',()=>{
    const base=wrapEngineWidget(widget({style:{color:'#123456'},format:{kind:'number'}}));const other=wrapEngineWidget(widget({id:'w2',title:'Other'}))
    const result=applyWidgetChanges([base,other],[{action:'update',widgetId:'w1',patch:{type:'bar_chart',source:{aggregation:'average',groupBy:'stage'}}}],modules)
    expect(unwrapEngineWidget(result[0])).toMatchObject({type:'bar_chart',style:{color:'#123456'},source:{entity:'deals',field:'amount',aggregation:'average',groupBy:'stage'}})
    expect(result[1]).toEqual(other)
  })
  it('builds a review snapshot without writing, applies through authorized action runner and reads it back',async()=>{
    const f=mockRepo();const proposed=await prepareDashboardChanges(f.repo,'ws',[add(widget({id:'w2',title:'By stage',type:'doughnut_chart',source:{entity:'deals',groupBy:'stage',aggregation:'count'}}))]);expect(f.api.upsertObject).not.toHaveBeenCalled()
    const actions=compileSchemaOps(proposed,'ws');expect(actions[0].permissions).toEqual(['dashboards.manage']);expect(actions[0].input.dashboardVersion).toBe(1)
    const r=await runSchemaPlan(f.repo,'ws',actions);expect(r.lifecycle).toBe('applied');expect(f.row().doc.widgets).toHaveLength(2);expect(await verifySchemaAction(f.repo,'ws',actions[0])).toBe(true)
    await runSchemaAction(f.repo,'ws',actions[0]);expect(f.api.upsertObject).toHaveBeenCalledTimes(1)
  })
  it('refuses a local-only/missing dashboard, unreviewed action and stale concurrent edit',async()=>{
    const f=mockRepo();await expect(prepareDashboardChanges(f.repo,'ws',[{...add(widget({id:'w2'})),objectId:'local_only'} as SchemaOp])).rejects.toThrow()
    const [unapproved]=compileSchemaOps([add(widget({id:'w2'}))],'ws');await expect(runSchemaAction(f.repo,'ws',unapproved)).rejects.toMatchObject({code:'approval_required'})
    const [reviewed]=compileSchemaOps(await prepareDashboardChanges(f.repo,'ws',[add(widget({id:'w2'}))]),'ws');f.otherEdit();await expect(runSchemaAction(f.repo,'ws',reviewed)).rejects.toMatchObject({code:'plan_changed'});expect(f.api.upsertObject).not.toHaveBeenCalled()
  })
  it('permission gate blocks write even with a compiled review',async()=>{
    const f=mockRepo();const proposed=await prepareDashboardChanges(f.repo,'ws',[add(widget({id:'w2'}))]);f.api.listWorkspaces.mockResolvedValue([{id:'ws',permissions:[]}]);const r=await runSchemaPlan(f.repo,'ws',compileSchemaOps(proposed,'ws'));expect(r.lifecycle).not.toBe('applied');expect(f.api.upsertObject).not.toHaveBeenCalled()
  })
})

import { handleGeniusExecute, type ExecuteDeps } from '#/server/genius/execute'
import { withOps } from '#/genius/core/core'
import { scopeShape } from '#/genius/core/scope'
import type { WorkspaceShape } from '#/server/genius/propose'

describe('Genius chat integration and catalog retention',()=>{
  it('runtime proposal creates review data without any write; Discuss Only prevents even proposal',async()=>{
    const f=mockRepo(), proposed=add(widget({id:'new',title:'New chart'}))
    const deps={repo:f.repo,userId:'u',grants:{},secret:'x'.repeat(40),hasModules:true,knownNames:['Deals'],answer:async()=>({text:'I can do that after you approve.',steps:[]}),propose:vi.fn(async()=>[proposed]),runtime:{wanted:'inline'}} as unknown as ExecuteDeps
    const p=await handleGeniusExecute(deps,{workspaceId:'ws',request:'Add a widget to Sales board dashboard.'})
    expect(p.lifecycle).toBe('awaiting_approval');expect(p.ops?.[0]).toMatchObject({dashboardVersion:1,reviewedDashboard:[{},{}]});expect(f.api.upsertObject).not.toHaveBeenCalled()
    const r=await handleGeniusExecute(deps,{workspaceId:'ws',request:'Add a widget to Sales board dashboard.',discussOnly:true,ops:[proposed],approved:true})
    expect(r.route).toBe('conversation');expect(r.actions).toEqual([]);expect(f.api.upsertObject).not.toHaveBeenCalled()
  })
  it('dashboard and widget real IDs survive multi-agent virtual schema and large prompt scoping',()=>{
    const shape:WorkspaceShape={modules:[{id:'deals',name:'Deals',fields:Array.from({length:1000},(_,i)=>({id:`f${i}`,label:'Long field description',type:'number'}))}],objects:[{kind:'dashboard',id:'sales',name:'Sales board',widgets:[{id:'w1',title:'Deal value',type:'kpi',engineWidget:widget()}]}]}
    expect(withOps(shape,[]).objects).toEqual(shape.objects)
    const scoped=scopeShape(shape,'edit Sales board dashboard',500).shape
    expect(scoped.objects).toMatchObject([{kind:'dashboard',id:'sales',name:'Sales board',widgets:[{id:'w1',title:'Deal value',type:'kpi',engineWidget:{type:'kpi',source:{entity:'deals',field:'amount',aggregation:'sum'}}}]}])
  })
  it('does not guess between multiple dashboard names',async()=>{
    const f=mockRepo();f.api.snapshot.mockResolvedValue({modules,objects:[{kind:'dashboard',id:'sales',name:'Sales board',deletedAt:null},{kind:'dashboard',id:'marketing',name:'Marketing board',deletedAt:null}] as never});const op=add(widget({id:'new'}))
    await expect(prepareDashboardChanges(f.repo,'ws',[op],'Add widget here')).rejects.toMatchObject({code:'needs_clarification'})
    await expect(prepareDashboardChanges(f.repo,'ws',[op],'Add widget to Marketing board')).rejects.toMatchObject({code:'needs_clarification'})
    expect(await prepareDashboardChanges(f.repo,'ws',[op],'Add widget to Sales board')).toHaveLength(1)
  })
})

import { computeEngineWidget } from '#/engine/widgets'
import { makeEnv } from '#/engine/resolve'
import { normalizeDashboardWidgets } from '#/server/genius/dashboardWidgets'
import type { CrmRecord } from '#/types'
describe('deterministic layout and executable analytics',()=>{
 const base=()=>[
  wrapEngineWidget(widget({id:'a',title:'Sales',layout:{w:1,h:1,order:0}})),
  wrapEngineWidget(widget({id:'b',title:'Stages',type:'bar_chart',source:{entity:'deals',groupBy:'stage',aggregation:'count'},layout:{w:2,h:2,order:1}})),
  wrapEngineWidget(widget({id:'c',title:'Records',type:'table',source:{entity:'deals'},layout:{w:2,h:2,order:2}})),
 ]
 it('moves, duplicates, resizes, removes, reorders and organizes without losing source data',()=>{
  const result=applyWidgetChanges(base(),[
   {action:'move',widgetId:'c',order:0},
   {action:'duplicate',widgetId:'a',newId:'d',title:'Sales copy',order:1},
   {action:'resize',widgetId:'d',w:3,h:2},
   {action:'remove',widgetId:'b'},
   {action:'reorder',widgetIds:['d','c','a']},
   {action:'organize'}
  ],modules)
  expect(result.map(x=>x.id)).toEqual(['d','a','c'])
  expect(result.map(x=>unwrapEngineWidget(x)?.layout.order)).toEqual([0,1,2])
  expect(unwrapEngineWidget(result[0])).toMatchObject({source:{entity:'deals',field:'amount',aggregation:'sum'},layout:{w:3,h:2,order:0}})
  expect(()=>applyWidgetChanges(base(),[{action:'reorder',widgetIds:['a','b','b']}],modules)).toThrow()
 })
 it('shows numeric and chart output from real records; inline calculation is executed, not a prose title',()=>{
  const rows=[{id:'1',workspaceId:'ws',moduleId:'deals',data:{amount:120,stage:'done',date:'2026-01-01'}},{id:'2',workspaceId:'ws',moduleId:'deals',data:{amount:40,stage:'open',date:'2026-01-01'}}].map(x=>({...x,createdAt:'2026-01-01',updatedAt:'2026-01-01'})) as CrmRecord[]
  const env=makeEnv(modules,rows,new Date('2026-01-02'))
  const w=validateEngineWidget(widget(),modules)
  expect(computeEngineWidget(w,env)).toMatchObject({kind:'value',value:160})
  const calc=validateEngineWidget(widget({type:'calculation',source:undefined,calculation:{type:'calculation',name:'Average deal',entity:'deals',scope:'aggregate',operation:'average',inputs:[{field:'amount'}]}}),modules)
  expect(computeEngineWidget(calc,env)).toMatchObject({kind:'value',value:80})
  const ratio=validateEngineWidget(widget({type:'percentage',source:{entity:'deals',filters:[{field:'stage',operator:'equal',value:'done'}]}}),modules)
  expect(computeEngineWidget(ratio,env)).toMatchObject({kind:'percentage',value:50,matched:1,total:2})
  expect(()=>normalizeDashboardWidgets([{id:'bad',type:'calculation',title:'Profit',moduleId:'deals',definition:'Magic profit'}],modules)).toThrow()
 })
 it('explicit layout order is actually used on create and edits are reviewed before writes',async()=>{
  const created=normalizeDashboardWidgets([wrapEngineWidget(widget({id:'second',layout:{w:1,h:1,order:2}})),wrapEngineWidget(widget({id:'first',layout:{w:2,h:2,order:0}}))],modules)
  expect(created.map(w=>w.id)).toEqual(['first','second'])
  const f=mockRepo(base());const op=SchemaOp.parse({id:'edit',op:'object.update',kind:'dashboard',objectId:'sales',patch:{widgetChanges:[{action:'move',widgetId:'c',order:0},{action:'resize',widgetId:'a',w:2,h:1}]}})
  const reviewed=await prepareDashboardChanges(f.repo,'ws',[op],'Organize Sales board dashboard')
  expect(f.api.upsertObject).not.toHaveBeenCalled()
  expect((reviewed[0] as any).reviewedDashboard.map((x:Widget)=>x.id)).toEqual(['c','a','b'])
  expect((await runSchemaPlan(f.repo,'ws',compileSchemaOps(reviewed,'ws'))).lifecycle).toBe('applied')
  expect(f.row().doc.widgets.map(x=>x.id)).toEqual(['c','a','b'])
 })
})
