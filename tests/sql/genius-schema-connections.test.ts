import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore, type GrantDeps } from '#/server/execution/grants'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { handleGeniusExecute, type GeniusExecuteBody } from '#/server/genius/execute'
import { checkOps } from '#/server/genius/propose'
import { touchedVersions, staleReason } from '#/server/genius/approval'
import { compileSchemaOps, runSchemaPlan, verifySchemaAction, previewSchemaOps, type SchemaOp } from '#/server/genius/schemaOps'
import { stageSchemaConnections, schemaConnectionIssues } from '#/server/genius/schemaConnections'
import { catalogFor } from '#/server/genius/flowPlan'
import { makeCtx, valueOf } from '#/utils/records'
import type {Module,CrmRecord} from '#/types'
import { createTestDb, rpcClient, type TestDb } from './harness'

const ws='ws_connections'
const f=(id:string,type:string,extra:Record<string,unknown>={})=>({id,label:id,type,...extra})
const ops:SchemaOp[]=[
  {id:'deals',op:'module.create',module:{id:'deals',name:'Deals',fields:[f('name','shortText'),f('amount','number'),f('account','relationship',{relation:{moduleId:'Accounts',cardinality:'many-to-one',lookupFieldId:'name'}})]}},
  {id:'accounts',op:'module.create',module:{id:'accounts',name:'Accounts',fields:[f('name','shortText'),f('deals','relationship',{relation:{moduleId:'deals',cardinality:'one-to-many',lookupFieldId:'name'}})]}},
  {id:'total',op:'formula.create',moduleId:'accounts',field:{id:'total',label:'Total deal amount',expression:'SUM_REL(deals, account, amount)',resultType:'number'}},
  {id:'deal_form',op:'form.create',form:{id:'deal_form',moduleId:'deals',name:'New deal',fieldIds:['name','account','amount']}},
]
describe('Genius connected schema through review, execution and real database',()=>{
  let db:TestDb,repo:CrmRepository,grants:GrantDeps,owner:string
  beforeAll(async()=>{
    db=await createTestDb();owner=await db.addUser('connections@example.com');repo=new CrmRepository(rpcClient(db,{user:owner}),owner)
    await repo.ensurePersonalWorkspace(ws,'Connections')
    grants={store:new RunStore(rpcClient(db,'service_role')),repoFor:u=>new CrmRepository(rpcClient(db,{user:u}),u)}
  },120_000)
  afterAll(()=>db?.close())
  const run=(body:Partial<GeniusExecuteBody>&{request:string})=>handleGeniusExecute({repo,userId:owner,grants,secret:'test-signing-secret-0123456789abcdef-xyz',hasModules:true,knownNames:['Accounts','Deals'],answer:async()=> 'read',propose:async()=>ops,runtime:{wanted:'inline'},checkpointer:new RpcCheckpointSaver(rpcClient(db,'service_role'))},{workspaceId:ws,...body})
  it('resolves exact names, stages both cyclic links, and derives formula/form dependencies',()=>{
    const staged=stageSchemaConnections(ops,[])
    expect(checkOps(staged,{modules:[]})).toEqual([])
    expect(staged.filter(o=>o.op==='field.add')).toHaveLength(2)
    const actions=compileSchemaOps(staged,ws)
    const dealLink=staged.find(o=>o.op==='field.add'&&o.moduleId==='deals')!
    const acctLink=staged.find(o=>o.op==='field.add'&&o.moduleId==='accounts')!
    expect(actions.find(a=>a.id===dealLink.id)?.dependsOn).toEqual(expect.arrayContaining(['accounts','deals']))
    expect(actions.find(a=>a.id===acctLink.id)?.dependsOn).toEqual(expect.arrayContaining(['accounts','deals']))
    expect(actions.find(a=>a.id==='total')?.dependsOn).toContain(dealLink.id)
    expect(actions.find(a=>a.id==='deal_form')?.dependsOn).toContain(dealLink.id)
  })
  it('rejects missing lookup fields, malformed relations and circular formulas before review',()=>{
    const invalid:SchemaOp[]=[
      {id:'m',op:'module.create',module:{id:'objects',name:'Objects',fields:[f('broken','relationship',{relation:{moduleId:'objects',cardinality:'many-to-one',lookupFieldId:'ghost'}}),f('missing','relationship')]}},
      {id:'a',op:'formula.create',moduleId:'objects',field:{id:'a',label:'A',expression:'{b}+1',resultType:'number'}},
      {id:'b',op:'formula.create',moduleId:'objects',field:{id:'b',label:'B',expression:'{a}+1',resultType:'number'}},
    ]
    const messages=schemaConnectionIssues(invalid,[]).map(x=>x.message).join(' ')
    expect(messages).toContain('missing lookup field')
    expect(messages).toContain('valid relationship cardinality')
    expect(messages).toContain('Circular calculation dependency')
  })
  it('catalog finds fields even when field operations appear before their objects',()=>{
    const reversed:SchemaOp[]=[{id:'add',op:'field.add',moduleId:'m',field:f('late','number')},{id:'m',op:'module.create',module:{id:'m',name:'M',fields:[f('name','shortText')]}}]
    expect(catalogFor([],reversed).field({objectId:'m',fieldId:'late'})).toBeTruthy()
  })
  it('previews a data flow against the objects and links in the same unapproved plan',async()=>{
    const flow:SchemaOp={id:'flow',op:'dataflow.create',flow:{id:'copy_name',name:'Copy deal name',source:{objectId:'deals',fieldId:'name'},target:{objectId:'accounts',fieldId:'name'},path:[{objectId:'accounts',fieldId:'account',direction:'forward'}],value:{kind:'copy'}}} as SchemaOp
    const staged=stageSchemaConnections([...ops,flow],[])
    expect((await previewSchemaOps(repo,ws,staged)).join(' ')).toContain('Data flow copy_name: valid')
  })
  it('reviews both links and formula before writing, then applies and verifies the exact approved graph',async()=>{
    const plan=await run({request:'Create linked Accounts and Deals objects, total calculation and form',ops})
    expect(plan.lifecycle).toBe('awaiting_approval')
    expect((await repo.snapshot(ws)).modules).toHaveLength(0)
    const applied=await run({request:'Create linked Accounts and Deals objects, total calculation and form',threadId:plan.threadId,planHash:plan.planHash,approved:true})
    expect(applied.lifecycle).toBe('applied')
    const a=await repo.getModule(ws,'accounts'),d=await repo.getModule(ws,'deals')
    expect(d.fields.find((x:any)=>x.id==='account')).toMatchObject({relation:{moduleId:'accounts',cardinality:'many-to-one',lookupFieldId:'name'}})
    expect(a.fields.find((x:any)=>x.id==='deals')).toMatchObject({relation:{moduleId:'deals',cardinality:'one-to-many',lookupFieldId:'name'}})
    expect(a.fields.find((x:any)=>x.id==='total')).toMatchObject({type:'formula',formula:'SUM_REL(deals, account, amount)',formulaSpec:{resultType:'decimal'}})
    await repo.writeRecord(ws,{op:'create',id:'acct1',moduleId:'accounts',data:{name:'ACME'}})
    await repo.writeRecord(ws,{op:'create',id:'deal1',moduleId:'deals',data:{name:'Deal one',amount:100.25,account:'acct1'}})
    await repo.writeRecord(ws,{op:'create',id:'deal2',moduleId:'deals',data:{name:'Deal two',amount:50.75,account:'acct1'}})
    const records=await Promise.all(['acct1','deal1','deal2'].map(id=>repo.getRecord(ws,id)))
    const ma=a as unknown as Module,md=d as unknown as Module
    const ctx=makeCtx([ma,md],records as unknown as CrmRecord[],[])
    expect(valueOf(ma,records[0] as unknown as CrmRecord,ma.fields.find(x=>x.id==='total')!,ctx)).toBe(151)
    const second=records[2]
    await repo.writeRecord(ws,{op:'update',id:'deal2',data:{amount:75.75},expectedVersion:second.version})
    const updated=await Promise.all(['acct1','deal1','deal2'].map(id=>repo.getRecord(ws,id)))
    expect(valueOf(ma,updated[0] as unknown as CrmRecord,ma.fields.find(x=>x.id==='total')!,makeCtx([ma,md],updated as unknown as CrmRecord[],[]))).toBe(176)
    const oldField={...ma.fields.find(x=>x.id==='total')!,formulaSpec:undefined,formula:undefined,expression:'SUM_REL(deals, account, amount)',resultType:'number' as const}
    expect(valueOf(ma,updated[0] as unknown as CrmRecord,oldField,makeCtx([ma,md],updated as unknown as CrmRecord[],[]))).toBe(176)

  },90000)
  it('does not silently repoint a populated relationship or report the wrong configuration verified',async()=>{
    const change:SchemaOp={id:'retarget',op:'field.update',moduleId:'deals',fieldId:'account',patch:{relation:{moduleId:'deals'}}}
    const output=await runSchemaPlan(repo,ws,compileSchemaOps([change],ws))
    expect(output.results[0].status).toBe('failed')
    expect((await repo.getModule(ws,'deals')).fields.find((x:any)=>x.id==='account')).toMatchObject({relation:{moduleId:'accounts'}})
    const wrong:SchemaOp={id:'wrong',op:'field.add',moduleId:'deals',field:f('account','relationship',{relation:{moduleId:'accounts',cardinality:'one-to-many'}})}
    expect(await verifySchemaAction(repo,ws,compileSchemaOps([wrong],ws)[0])).toBe(false)
  })
  it('database rejects inverse cardinality violations and direct API retargeting transactionally',async()=>{
    await repo.writeRecord(ws,{op:'update',id:'acct1',data:{deals:['deal1']},expectedVersion:(await repo.getRecord(ws,'acct1')).version})
    await expect(repo.writeRecord(ws,{op:'create',moduleId:'accounts',id:'acct2',data:{name:'Other',deals:['deal1']}})).rejects.toThrow()
    await expect(repo.getRecord(ws,'acct2')).rejects.toThrow()
    const m=await repo.getModule(ws,'deals')
    const changed={...m,fields:m.fields.map((f:any)=>f.id==='account'?{...f,relation:{...f.relation,moduleId:'deals'}}:f)}
    await expect(repo.upsertModule(ws,changed,m.version)).rejects.toThrow()
    expect((await repo.getModule(ws,'deals')).fields.find((x:any)=>x.id==='account')).toMatchObject({relation:{moduleId:'accounts'}})
  })

  it('pins absent object IDs and related calculation modules to a reviewed schema version',async()=>{
    const extra:SchemaOp={id:'new',op:'module.create',module:{id:'later',name:'Later',fields:[f('name','shortText')]}}
    const formula:SchemaOp={id:'again',op:'formula.create',moduleId:'accounts',field:{id:'other_total',label:'Other total',expression:'SUM_REL(deals, account, amount)',resultType:'number'}}
    const staged=stageSchemaConnections([extra,formula],(await repo.snapshot(ws)).modules!.map(m=>({id:m.id,name:m.name,fields:m.fields as never})))
    const touched=await touchedVersions(repo,ws,staged)
    expect(touched.later).toBeNull()
    expect(touched.deals).toBeGreaterThan(0)
    await repo.upsertModule(ws,{id:'later',name:'Another object',fields:[f('name','shortText')]},null)
    const reason=await staleReason(repo,ws,{ops:staged,touched,version:1,hash:'fixture',userId:owner,createdAt:'2026-01-01',expiresAt:'2027-01-01'})
    expect(reason).toContain('later changed')
  })

  it('turns the reported Candidates relationship request into a durable review with no preapproval writes and validates form edits',async()=>{
    await repo.upsertModule(ws,{id:'companies',name:'Companies',fields:[f('name','shortText')]},null)
    await repo.upsertModule(ws,{id:'candidates',name:'Candidates',fields:[f('name','shortText',{required:true}),f('email','email')]},null)
    const requested:SchemaOp[]=[
      {id:'candidates_link',op:'field.add',moduleId:'companies',field:{id:'candidates',label:'Candidates',type:'relationship',relation:{moduleId:'candidates',cardinality:'one-to-many'}}},
      {id:'candidate_form',op:'form.create',form:{id:'intake',moduleId:'candidates',name:'Candidate Intake',fieldIds:['name','email'],sections:[{id:'details',title:'Details',columns:2,items:[{fieldId:'name'},{fieldId:'email'}]}]}}
    ]
    let proposed=0
    const execute=(body:Partial<GeniusExecuteBody>&{request:string},planned:SchemaOp[]=requested)=>handleGeniusExecute({repo,userId:owner,grants,secret:'test-signing-secret-0123456789abcdef-xyz',hasModules:true,knownNames:['Companies','Candidates'],answer:async()=> "I've proposed it. It's waiting for approval.",propose:async()=>{proposed++;return planned},runtime:{wanted:'inline'},checkpointer:new RpcCheckpointSaver(rpcClient(db,'service_role'))},{workspaceId:ws,...body})
    const request='Add a Candidates relationship field to the Companies module and create a Candidate Intake form'
    const plan=await execute({request,fullAccess:true})
    expect(proposed).toBe(1)
    expect(plan).toMatchObject({route:'write',lifecycle:'awaiting_approval',threadId:expect.any(String),planHash:expect.stringMatching(/^[a-f0-9]{64}$/)})
    expect((await repo.getModule(ws,'companies')).fields.some((x:any)=>x.id==='candidates')).toBe(false)
    await expect(repo.getObject(ws,'form','intake')).rejects.toThrow()
    const applied=await execute({request,threadId:plan.threadId,planHash:plan.planHash,decision:'approve'})
    expect(applied.lifecycle).toBe('applied')
    expect((await repo.getModule(ws,'companies')).fields.find((x:any)=>x.id==='candidates')).toMatchObject({relation:{moduleId:'candidates',cardinality:'one-to-many'}})
    expect((await repo.getObject(ws,'form','intake')).doc).toMatchObject({fieldIds:['name','email'],sections:[{id:'details',columns:2}],published:false})
    const edits:SchemaOp[]=[{id:'edit_form',op:'object.update',kind:'form',objectId:'intake',patch:{name:'Candidate application',fieldIds:['name'],submitLabel:'Apply'}}]
    const edit=await execute({request:'Edit the Candidate Intake form',fullAccess:true},edits)
    expect(edit.lifecycle).toBe('awaiting_approval')
    expect(edit.ops?.[0]).toMatchObject({formModuleId:'candidates',formVersion:expect.any(Number)})
    const edited=await execute({request:'Edit the Candidate Intake form',threadId:edit.threadId,planHash:edit.planHash,decision:'approve'},edits)
    expect(edited.lifecycle).toBe('applied')
    expect((await repo.getObject(ws,'form','intake')).doc).toMatchObject({name:'Candidate application',submitLabel:'Apply',sections:[{items:[{fieldId:'name'}]}],public:{enabled:false}})
    const stale=await execute({request:'Edit the Candidate application form',fullAccess:true},[{...edits[0],patch:{name:'Next review'}} as SchemaOp])
    expect(stale.lifecycle).toBe('awaiting_approval')
    const current=await repo.getObject(ws,'form','intake')
    await repo.upsertObject(ws,{id:'intake',kind:'form',moduleId:'candidates',name:'Manual rename',doc:{...current.doc,name:'Manual rename'},expectedVersion:current.version})
    expect(await execute({request:'Edit the Candidate application form',threadId:stale.threadId,planHash:stale.planHash,decision:'approve'},edits)).toMatchObject({lifecycle:'blocked',response:expect.stringContaining('changed after this plan was made')})
    expect((await repo.getObject(ws,'form','intake')).name).toBe('Manual rename')

  },90000)

})
