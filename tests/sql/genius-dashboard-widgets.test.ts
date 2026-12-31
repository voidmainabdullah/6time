import { afterAll,beforeAll,describe,expect,it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore } from '#/server/execution/grants'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { handleGeniusExecute,type ExecuteDeps } from '#/server/genius/execute'
import { proposeOps } from '#/server/genius/propose'
import { wrapEngineWidget,unwrapEngineWidget } from '#/engine/syncedWidgets'
import type { Widget } from '#/types'
import { createTestDb,rpcClient,type TestDb } from './harness'
const ws='ws_dashboard_widgets',secret='test-signing-secret-0123456789abcdef-xyz', request='Add a workload by status widget to Sales dashboard.'
describe('synced dashboard widget from real Genius approval endpoint (fixture model, real embedded Postgres)',()=>{
  let db:TestDb, repo:CrmRepository, owner:string
  beforeAll(async()=>{db=await createTestDb();owner=await db.addUser('dashboard-owner@example.com');repo=new CrmRepository(rpcClient(db,{user:owner}));await repo.ensurePersonalWorkspace(ws,'Test');await repo.upsertModule(ws,{id:'deals',name:'Deals',fields:[{id:'stage',name:'stage',label:'Stage',type:'dropdown',options:[{id:'done',label:'Done'},{id:'open',label:'Open'}]}]},null);await repo.upsertObject(ws,{kind:'dashboard',id:'sales',name:'Sales',doc:{id:'sales',name:'Sales',widgets:[wrapEngineWidget({id:'old',type:'record_count',title:'Total deals',layout:{w:1,h:1,order:0},source:{entity:'deals',aggregation:'count'}})]}})},120000)
  afterAll(async()=>db?.close())
  const ops=[{id:'add_status',op:'object.update',kind:'dashboard',objectId:'sales',patch:{widgetChanges:[{action:'add',widget:{id:'status',type:'advanced',title:'Workload by status',layout:{w:2,h:2,order:1},advanced:{key:'status_workload',modules:['deals'],groupBy:'stage'}}}]}}]
  const deps=():ExecuteDeps=>({repo,userId:owner,secret,grants:{store:new RunStore(rpcClient(db,'service_role')),repoFor:u=>new CrmRepository(rpcClient(db,{user:u}))},hasModules:true,knownNames:['Deals'],answer:async()=> 'Read only',propose:async()=>ops as never,proposeScoped:a=>proposeOps({...a,model:async()=>({content:JSON.stringify(ops)})}),runtime:{wanted:'inline'},checkpointer:new RpcCheckpointSaver(rpcClient(db,'service_role'))})
  it('waits for actual approval and reads exact widget data back after grant; old widget preserved',async()=>{
    const p=await handleGeniusExecute(deps(),{workspaceId:ws,request});expect(p.lifecycle).toBe('awaiting_approval');expect((await repo.getObject(ws,'dashboard','sales')).doc.widgets).toHaveLength(1)
    const a=await handleGeniusExecute(deps(),{workspaceId:ws,request,threadId:p.threadId,planHash:p.planHash,decision:'approve'});expect(a.lifecycle).toBe('applied')
    const row=await repo.getObject(ws,'dashboard','sales');expect(row.doc.widgets).toHaveLength(2);const widgets=row.doc.widgets as Widget[];expect(unwrapEngineWidget(widgets[0])?.id).toBe('old');expect(unwrapEngineWidget(widgets[1])?.advanced).toMatchObject({key:'status_workload',modules:['deals'],groupBy:'stage'})
    await expect(handleGeniusExecute(deps(),{workspaceId:ws,request,threadId:p.threadId,planHash:p.planHash,decision:'approve'})).rejects.toMatchObject({code:'approval_already_used'})
  },120000)
})
