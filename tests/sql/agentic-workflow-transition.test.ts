import { afterAll,beforeAll,describe,expect,it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore,type GrantDeps } from '#/server/execution/grants'
import { handleGeniusExecute,type ExecuteDeps } from '#/server/genius/execute'
import { proposeOps } from '#/server/genius/propose'
import { compileSchemaOps,type SchemaOp } from '#/server/genius/schemaOps'
import { verifiedWorkflow } from '#/server/genius/workflowApproval'
import { touchedVersions,staleReason } from '#/server/genius/approval'
import { createTestDb,rpcClient,type TestDb } from './harness'

const request='When a candidate is created, send a welcome email via Gmail. When the candidate Stage changes to Hired, create an Event Lead with name, email and phone.'
const moduleOps:SchemaOp[]=[
 {id:'cand',op:'module.create',module:{id:'candidates',name:'Candidates',fields:[
  {id:'name',label:'Name',type:'shortText'},{id:'email',label:'Email',type:'email'},
  {id:'phone',label:'Phone',type:'phone'},{id:'stage',label:'Stage',type:'dropdown',options:[{id:'hired',label:'Hired'},{id:'open',label:'Open'}]}
 ]}},
 {id:'lead',op:'module.create',module:{id:'event_leads',name:'Event Leads',fields:[
  {id:'lead_name',label:'Lead Name',type:'shortText'},{id:'lead_email',label:'Email',type:'email'},{id:'lead_phone',label:'Phone',type:'phone'}
 ]}}
]
const workflow:SchemaOp={id:'hired_flow',op:'workflow.create',workflow:{id:'hired_flow',moduleId:'candidates',name:'Create Event Lead on Hire',trigger:{type:'status_changed',fieldId:'stage',value:'hired'},conditions:[],actions:[{id:'map',type:'create_record',moduleId:'event_leads',values:{lead_name:'{{name}}',lead_email:'{{email}}',lead_phone:'{{phone}}'}}]}}
describe('authenticated partial workflow plan, signed approval, database readback',()=>{
 let db:TestDb,repo:CrmRepository,owner:string,grants:GrantDeps
 const ws='ws_workflow_test'
 const deps=():ExecuteDeps=>({repo,userId:owner,grants,secret:'local-test-signing-secret-0123456789abcdef',hasModules:true,knownNames:['Candidates','Event Leads'],answer:async()=>{throw Error('Unexpected prose')},propose:async text=>{
   expect(text).not.toContain('welcome email')
   expect(text).toContain('Hired')
   const modules=(await repo.snapshot(ws)).modules
   if(!modules)throw Error('Fixture workspace modules were not returned')
   const shape={modules:modules.map(m=>({id:m.id,name:m.name,fields:m.fields as never}))}
   return proposeOps({request:text,shape,model:async()=>({content:JSON.stringify([workflow])})})
 },runtime:{wanted:'inline'}})
 beforeAll(async()=>{
   db=await createTestDb()
   owner=await db.addUser('workflow-owner@example.test')
   repo=new CrmRepository(rpcClient(db,{user:owner}))
   await repo.ensurePersonalWorkspace(ws,'Workflow test')
   grants={store:new RunStore(rpcClient(db,'service_role')),repoFor:u=>new CrmRepository(rpcClient(db,{user:u}))}
   const setup=await handleGeniusExecute(deps(),{workspaceId:ws,request:'Create Candidates and Event Leads modules',ops:moduleOps,fullAccess:true})
   const result=await handleGeniusExecute(deps(),{workspaceId:ws,request:'Create Candidates and Event Leads modules',ops:setup.ops,planHash:setup.planHash,approved:true,fullAccess:true})
   expect(result.lifecycle).toBe('applied')
 },120000)
 afterAll(()=>db?.close())
 it('includes both source and target versions and permissions, stays off until exact approval, persists and independently verifies',async()=>{
   expect(compileSchemaOps([...moduleOps,workflow],ws).find(x=>x.id===workflow.id)?.dependsOn.sort()).toEqual(['cand','lead'])
   const proposal=await handleGeniusExecute(deps(),{workspaceId:ws,request,fullAccess:true})
   expect(proposal.lifecycle).toBe('awaiting_approval')
   expect(proposal.plan?.limitations.join(' ')).toContain('Future email delivery')
   expect(proposal.ops).toHaveLength(1)
   expect(compileSchemaOps(proposal.ops!,ws)[0].permissions).toEqual(expect.arrayContaining(['workflows.manage','records.create']))
   const touched=await touchedVersions(repo,ws,proposal.ops!)
   expect(Object.keys(touched).sort()).toEqual(['candidates','event_leads'])
   await expect(repo.getObject(ws,'workflow','hired_flow')).rejects.toBeDefined()
   const changedVersion = Object.fromEntries(Object.entries(touched).map(([id,v])=>[id,id==='event_leads'?(v??0)-1:v]))
   const stale=await staleReason(repo,ws,{hash:proposal.planHash!,ops:proposal.ops!,version:1,userId:owner,createdAt:'2026-01-01',expiresAt:'2026-01-02',touched:changedVersion})
   expect(stale).toMatch(/event_leads changed/)
   const applied=await handleGeniusExecute(deps(),{workspaceId:ws,request,ops:proposal.ops,planHash:proposal.planHash,approved:true,fullAccess:true})
   expect(applied.lifecycle).toBe('applied')
   expect(applied.response).toContain('Future email delivery')
   const saved=await repo.getObject(ws,'workflow','hired_flow')
   if(proposal.ops?.[0]?.op!=='workflow.create')throw Error('bad fixture')
   expect(verifiedWorkflow(saved.doc,proposal.ops[0].workflow)).toBe(true)
   expect(saved.doc.enabled).toBe(true)
   expect(saved.doc.actions).toMatchObject([{type:'create_record',moduleId:'event_leads',values:{lead_name:'{{name}}',lead_email:'{{email}}',lead_phone:'{{phone}}'}}])
 })
})
