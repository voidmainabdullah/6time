import {beforeEach,afterEach,it,expect,vi} from 'vitest'
import {integrationNames} from '#/genius/integrations'
import {initialCrossApp,signCrossApp,checkCrossApp,acceptedCrossApp} from '#/server/genius/crossAppContinuation'
import {ownerId} from '#/server/genius/composio'
import {clearMcpCache} from '#/server/genius/mcp'
import {ConfirmationAuthority} from '#/genius/turn/confirmation'
import {MemoryIdempotency} from '#/genius/turn/idempotency'
import {buildRegistry} from '#/server/genius/turn'
import {runTurn} from '#/genius/turn/runTurn'
import type {CrmCtx} from '#/server/crm/context'
import {ROLE_PERMISSIONS} from '#/lib/crm/permissions'
import type {PendingApproval,TurnEvent} from '#/genius/turn/contracts'
const fakeModel=vi.hoisted(()=>vi.fn())
// Real assistant and real connected-app discovery; only substitute model replies and
// omit memory side-effects, as every test uses a synthetic provider.
vi.mock('#/server/genius/http',async original=>{
 const real=await original<typeof import('#/server/genius/http')>()
 const {ask}=await import('#/server/genius/assistant')
 const {mcpForAsk}=await import('#/server/genius/mcp')
 return {...real,handleGeniusData:async(ctx:CrmCtx,body:Parameters<typeof real.handleGeniusData>[1],opts:Parameters<typeof real.handleGeniusData>[2])=>{
  if(body.op!=='ask')return real.handleGeniusData(ctx,body,opts)
  return {ok:true,...await ask({repo:ctx.repo,userId:ctx.userId,ai:{} as never,mcp:await mcpForAsk(ctx,body.workspaceId,{message:body.message,proposeWrites:!!opts?.proposeExternal}),...opts,model:fakeModel},body)}
 }}
})
const ws='crossws',ctx={userId:'fixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS.owner}]}} as unknown as CrmCtx
const original='Read deal D1 in @hubspot then update its stage in HubSpot and update contact C1 in Salesforce.'
const hread='HUBSPOT_GET_DEAL',hwrite='HUBSPOT_UPDATE_DEAL',swrite='SALESFORCE_UPDATE_RECORD'
let owner='',connected=true,mode:'accepted'|'failed'|'unknown'='accepted',sent:string[]=[],round=0,repeat=false,receiptDigest=''
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const receipt:typeof fetch=async(input,init)=>{
 const url=String(input),b=init?.body?JSON.parse(String(init.body)):{}
 if(url.includes('genius_mcp_receipts')){if(init?.method==='POST'){receiptDigest=b.approval_digest;return new Response(null,{status:201})}return Response.json({approval_digest:receiptDigest,state:b.state})}
 if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:owner,id:'ca_hubspot',status:'ACTIVE',toolkit:{slug:'hubspot'}},...(connected?[{user_id:owner,id:'ca_salesforce',status:'ACTIVE',toolkit:{slug:'salesforce'}}]:[])]})
 if(url.endsWith('/session')){const name=Object.keys(b.connected_accounts)[0];return Response.json({session_id:'trs_'+name,mcp:{url:'https://mcp.composio.dev/'+name}})}
 if(b.method==='initialize')return rpc({})
 if(b.method==='notifications/initialized')return new Response(null,{status:202})
 if(b.method==='tools/list'){
  const names=url.endsWith('hubspot')?[hread,hwrite]:[swrite,'SALESFORCE_GET_OPPORTUNITY']
  return rpc({tools:names.map(name=>({name,inputSchema:{type:'object',properties:{id:{type:'string'},value:{type:'string'}}}}))})
 }
 if(b.method==='tools/call'){
  sent.push(b.params.name)
  return rpc({structuredContent:b.params.name===hread?{successful:true,data:{id:'D1',stage:'new'}}:mode==='failed'?{successful:false,error:'denied'}:{successful:true,data:mode==='unknown'?{status:'submitted'}:{id:b.params.arguments?.id??(b.params.name===hwrite?'D1':'C1')}},content:[]})
 }
 throw Error('Unexpected network '+url)
}
beforeEach(async()=>{
 vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS','hubspot,salesforce');vi.stubGlobal('fetch',receipt);clearMcpCache()
 owner=await ownerId(ctx,ws);sent=[];round=0;connected=true;mode='accepted';repeat=false;receiptDigest=''
 fakeModel.mockReset();fakeModel.mockImplementation(async(_messages:unknown,functions:{name:string}[])=>{
  const has=(s:string)=>functions.find(f=>f.name.endsWith(s))?.name
  const call=(s:string,args:Record<string,unknown>)=>({name:has(s)??s,arguments:JSON.stringify(args)})
  // first round deliberately combines read and write; read must finish first.
  if(round++===0)return {content:'',toolCalls:[call(hread,{id:'D1'}),call(hwrite,{id:'D1',value:'won'})]}
  if(round===2||repeat)return {content:'',toolCalls:[call(hwrite,{id:'D1',value:'won'})]}
  if(round===3)return {content:'',toolCalls:[call(swrite,{id:'C1',value:'won'})]}
  return {content:'Both requested actions were accepted.',toolCalls:[]}
 })
})
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();clearMcpCache()})
function fixture(){
 const store=new MemoryIdempotency(),confirm=new ConfirmationAuthority({secret:'synthetic-signing-key-never-real-01234567890',store})
 const registry=buildRegistry({ctx,workspaceId:ws,snapshot:{modules:[]},confirm})
 const principal={kind:'user' as const,id:ctx.userId,permissions:[...ROLE_PERMISSIONS.owner]}
 const events:TurnEvent[]=[]
 const run=(capability:string,args:Record<string,unknown>)=>runTurn({surface:capability==='mcp.call'?'integration':'crm',workspaceId:ws,input:{type:'capability',capability,args}},{registry,principal,confirm,idempotency:store,onEvent:e=>events.push(e)})
 const apply=(card:PendingApproval)=>run('mcp.call',{...card.args,confirmation:card.token})
 return {run,apply,events}
}
it('mixed explicit and natural providers, no unrelated question mention or non-app text',()=>{
 expect(integrationNames(original)).toEqual(['hubspot','salesforce'])
 expect(integrationNames('what is slack? @hubspot list deals')).toEqual(['hubspot'])
 expect(initialCrossApp(original)).toBeTruthy()
 expect(initialCrossApp('Every day report and update HubSpot then Slack')).toBeUndefined()
})
it('real registry: scoped read then first approval then separate next approval, no unapproved write',async()=>{
 const {run,apply,events}=fixture()
 const first=await run('crm.ask',{message:original})
 const cards=(first.output as {approvals:PendingApproval[]}).approvals
 if(!cards.length)console.log('first fixture output',JSON.stringify(first.output),sent,round)
 expect(cards).toHaveLength(1);expect(sent).toEqual([hread])
 expect(events.find(e=>e.t==='intent.understood')).toMatchObject({mode:'once',goals:['read','record','record']})
 expect(events.filter(e=>e.t==='task.progress').every(e=>e.status==='planned')).toBe(true)
 const result=await apply(cards[0])
 expect(events.some(e=>e.t==='task.progress'&&e.status==='running'&&e.label==='integration')).toBe(true)
 expect(events.some(e=>e.t==='task.progress'&&e.status==='done'&&e.label==='integration')).toBe(true)
 const next=(result.output as {next:{approvals:PendingApproval[]}}).next
 expect(next.approvals).toHaveLength(1);expect(sent).toEqual([hread,hwrite])
 expect((await apply(next.approvals[0])).output).toMatchObject({ok:true})
 expect(sent).toEqual([hread,hwrite,swrite])
})
it.each(['failed','unknown'] as const)('stops subsequent action after %s',async status=>{
 const {run,apply}=fixture(),first=await run('crm.ask',{message:original})
 mode=status
 const r=await apply((first.output as {approvals:PendingApproval[]}).approvals[0])
 expect(r.output).not.toHaveProperty('next');expect(sent).toEqual([hread,hwrite])
})
it('disconnected named app fails closed before any call',async()=>{
 connected=false;const {run}=fixture()
 await expect(run('crm.ask',{message:original})).rejects.toThrow(/connect or reconnect/i);expect(sent).toEqual([])
})
it('duplicate operation not proposed: independently signed prior state and replay protection',async()=>{
 const {run,apply}=fixture(),first=await run('crm.ask',{message:original})
 repeat=true
 const r=await apply((first.output as {approvals:PendingApproval[]}).approvals[0])
 expect((r.output as {next:{approvals:PendingApproval[]}}).next.approvals).toHaveLength(0)
 expect(sent).toEqual([hread,hwrite])
})
it('real registry refuses to prepare a write while an explicitly preceding app read has not run',async()=>{
 const {run}=fixture()
 fakeModel.mockImplementation(async(_messages:unknown,functions:{name:string}[])=>({content:'',toolCalls:[{name:functions.find(f=>f.name.endsWith(hwrite))?.name??hwrite,arguments:JSON.stringify({id:'D1',value:'won'})}]}))
 const result=await run('crm.ask',{message:original})
 expect((result.output as {approvals:PendingApproval[]}).approvals).toEqual([]);expect(sent).toEqual([])
})
it('real registry executes two explicitly ordered writes using the same exact connected tool with separate approvals',async()=>{
 const {run,apply}=fixture()
 let n=0
 fakeModel.mockImplementation(async(_messages:unknown,functions:{name:string}[])=>{
   const fn=functions.find(f=>f.name.endsWith(hwrite))?.name??hwrite
   const id=++n===1?'D1':'D2'
   return {content:'',toolCalls:[{name:fn,arguments:JSON.stringify({id,value:'won'})}]}
 })
 const first=await run('crm.ask',{message:'Update deal D1 in @hubspot then update deal D2 in HubSpot'})
 const cards=(first.output as {approvals:PendingApproval[]}).approvals
 expect(cards).toHaveLength(1);expect(sent).toEqual([])
 const accepted=await apply(cards[0]);const next=(accepted.output as {next:{approvals:PendingApproval[]}}).next
 expect(sent).toEqual([hwrite]);expect(next.approvals).toHaveLength(1)
 expect((await apply(next.approvals[0])).output).toMatchObject({ok:true});expect(sent).toEqual([hwrite,hwrite])
})
it('completes an explicitly trailing read after the last approved write, with no new write tools',async()=>{
 const {run,apply}=fixture();let n=0
 fakeModel.mockImplementation(async(_messages:unknown,functions:{name:string}[])=>{
   if(++n===1)return {content:'',toolCalls:[{name:functions.find(f=>f.name.endsWith(hwrite))?.name??hwrite,arguments:JSON.stringify({id:'D1',value:'won'})}]}
   expect(functions.some(f=>f.name.endsWith(hwrite))).toBe(false)
   if(n===2)return {content:'',toolCalls:[{name:functions.find(f=>f.name.endsWith(hread))?.name??hread,arguments:JSON.stringify({id:'D1'})}]}
   return {content:'Deal status retrieved.',toolCalls:[]}
 })
 const first=await run('crm.ask',{message:'Update deal D1 in @hubspot then read deal D1 in HubSpot'})
 const card=(first.output as {approvals:PendingApproval[]}).approvals[0];expect(sent).toEqual([])
 const after=await apply(card);expect(sent).toEqual([hwrite,hread]);expect((after.output as {next:{approvals:PendingApproval[]}}).next.approvals).toEqual([])
})
it('fails closed when the connected account changes or the provider confirms another record',async()=>{
 const scope={principalId:'person',workspaceId:'w',confirm:new ConfirmationAuthority({secret:'synthetic-test-secret-012345678901234567890',store:new MemoryIdempotency()})}
 const a={server:'cp_a',tool:hwrite,arguments:{id:'D1'}}
 const done=acceptedCrossApp(a,{ok:true,write:true,result:JSON.stringify({success:true,id:'D1'})})!
 const original='Update deal D1 in HubSpot then update deal D2 in HubSpot'
 await expect(signCrossApp(scope,{original,completed:[done]},{...a,server:'cp_b',arguments:{id:'D2'}})).rejects.toThrow(/account changed/i)
 expect(acceptedCrossApp(a,{ok:true,write:true,result:JSON.stringify({success:true,id:'D2'})})).toBeUndefined()
})
it('Discuss Only cannot produce write approvals',async()=>{
 const {run}=fixture()
 const r=await run('crm.ask',{message:original,discussOnly:true})
 expect((r.output as {approvals:PendingApproval[]}).approvals).toHaveLength(0)
 expect(sent).not.toContain(hwrite);expect(sent).not.toContain(swrite)
})
it('signed continuation cannot be forged, changed across tenant or consumed twice',async()=>{
 const scope={principalId:'person',workspaceId:'w',confirm:new ConfirmationAuthority({secret:'synthetic-test-secret-012345678901234567890',store:new MemoryIdempotency()})}
 const a={server:'cp_test',tool:hwrite,arguments:{id:'D1'}}
 const chain=await signCrossApp(scope,{original,completed:[]},a)
 await expect(checkCrossApp(scope,{...chain,original:'forged'},a)).rejects.toThrow()
 await expect(checkCrossApp({...scope,workspaceId:'other'},chain,a)).rejects.toThrow()
 await checkCrossApp(scope,chain,a,'approved-once')
 await expect(checkCrossApp(scope,chain,a,'approved-twice')).rejects.toThrow()
 expect(acceptedCrossApp(a,{ok:true,write:true,result:'<<<DATA mcp x>>>\n{"success":true}\n<<<END DATA>>>'})).toBeUndefined()
})
