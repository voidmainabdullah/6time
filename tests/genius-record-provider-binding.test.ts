import {describe,expect,it,vi} from 'vitest'
import {recordProviderAccepted,validateRecordProviderBinding} from '#/server/genius/recordProviderBinding'
import type {CrmCtx} from '#/server/crm/context'
const recipient='+12025550101',recordBinding={moduleId:'contacts',recordId:'record1',recipient}
const args={to_number:recipient,from_number:'+12025550102',account_sid:'AC'+'a'.repeat(32),body:'Test'}
describe('record provider exact scope',()=>{
 it('rechecks ACL, rejects forged destination or tool, stale record and unscoped server',async()=>{
  const check=vi.fn().mockResolvedValue(true),ctx={repo:{call:check}} as unknown as CrmCtx
  await validateRecordProviderBinding(ctx,'ws','twilio','TWILIO_SEND_SMS',args,recordBinding,true)
  expect(check).toHaveBeenCalledWith('crm_provider_record_binding',{p_workspace:'ws',p_module:'contacts',p_record:'record1',p_recipient:recipient,p_toolkit:'twilio'})
  await expect(validateRecordProviderBinding(ctx,'ws','twilio','TWILIO_SEND_SMS',{...args,to_number:'other'},recordBinding,true)).rejects.toMatchObject({code:'record_binding_mismatch'})
  await expect(validateRecordProviderBinding(ctx,'ws',undefined,'TWILIO_SEND_SMS',args,recordBinding,true)).rejects.toMatchObject({code:'record_binding_mismatch'})
  check.mockResolvedValue(false)
  await expect(validateRecordProviderBinding(ctx,'ws','twilio','TWILIO_SEND_SMS',args,recordBinding,true)).rejects.toMatchObject({code:'record_binding_stale'})
 })
 it('counts concrete Twilio acceptance only; rejects empty, attempted, failed and recipient mismatch results',()=>{
  const id='SM'+'a'.repeat(32),result=(data:unknown)=>JSON.stringify({successful:true,data})
  expect(recordProviderAccepted('TWILIO_SEND_SMS',result({sid:id,to:recipient,status:'queued'}),args)).toBe(true)
  for(const data of [{},{status:'success'},{sid:id,to:'wrong'},{sid:id,status:'failed'},{error:'provider rejected',sid:id}])expect(recordProviderAccepted('TWILIO_SEND_SMS',result(data),args)).toBe(false)
  expect(recordProviderAccepted('TWILIO_SEND_SMS','success',args)).toBe(false)
 })
})
import {beforeEach,afterEach} from 'vitest'
import {clearMcpCache,handleMcp,mcpForAsk,previewMcp} from '#/server/genius/mcp'
import {ownerId} from '#/server/genius/composio'
import {ROLE_PERMISSIONS} from '#/lib/crm/permissions'
import {ConfirmationAuthority} from '#/genius/turn/confirmation'
import {MemoryIdempotency} from '#/genius/turn/idempotency'
const ws='receipt_mock', tool='TWILIO_SEND_SMS'
let owner='',state='',digest='',sent=0,mode:'accepted'|'failed'|'unknown'='accepted',stored:Record<string,unknown>={}
const ctx={userId:'fixture-user',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS.owner}],call:async()=>true}} as unknown as CrmCtx
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
 const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
 if(url.includes('genius_mcp_receipts')){
   if(init?.method==='POST'){if(digest)return Response.json({code:'23505',message:'duplicate'},{status:409});stored=body;digest=body.approval_digest;state=body.state;return new Response(null,{status:201})}
   state=body.state;return Response.json({approval_digest:digest,state})
 }
 if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:owner,id:'ca_record',status:'ACTIVE',toolkit:{slug:'twilio'}}]})
 if(url.endsWith('/session'))return Response.json({session_id:'trs_record',mcp:{url:'https://mcp.composio.dev/fixture'}})
 if(body.method==='initialize')return rpc({})
 if(body.method==='notifications/initialized')return new Response(null,{status:202})
 if(body.method==='tools/list')return rpc({tools:[{name:tool,inputSchema:{type:'object',required:Object.keys(args),additionalProperties:false,properties:Object.fromEntries(Object.keys(args).map(k=>[k,{type:'string'}]))}}]})
 if(body.method==='tools/call'){sent++;return rpc({structuredContent:mode==='failed'?{successful:false,error:'rejected'}:{successful:true,data:mode==='accepted'?{sid:'SM'+'a'.repeat(32),to:recipient,status:'queued'}:{status:'submitted'}},content:[]})}
 throw Error('Unexpected network: '+url)
}
beforeEach(async()=>{vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS','twilio');vi.stubGlobal('fetch',fake);clearMcpCache();owner=await ownerId(ctx,ws);state='';digest='';sent=0;stored={}})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})
it.each(['accepted','failed','unknown'] as const)('record-bound signed provider action: %s',async result=>{
 mode=result
 const m=await mcpForAsk(ctx,ws,{message:'@twilio send SMS',proposeWrites:true})
 const server=m!.tools[0].server
 const request={server,tool,arguments:args,recordBinding}
 const op={op:'call' as const,workspaceId:ws,...request}
 const p=await previewMcp(ctx,op);if(p.kind!=='approve')throw Error('no approval')
 const authority=new ConfirmationAuthority({secret:'synthetic-signature-never-real-123456',store:new MemoryIdempotency()})
 const signed={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:request}
 const approval=await authority.issue({...signed,preview:p.preview})
 await expect(authority.verify(approval.token,{...signed,args:{...request,recordBinding:{...recordBinding,recordId:'forged'}}})).rejects.toThrow()
 const c=await authority.verify(approval.token,signed)
 expect(sent).toBe(0)
 const out=await handleMcp(ctx,op,{approved:true,approvalId:c.jti,approvedContract:p.preview.toolContract})
 expect(sent).toBe(1);expect(state).toBe(result)
 expect(out.ok).toBe(result==='accepted')
 expect(stored).toMatchObject({workspace_id:ws,user_id:ctx.userId,module_id:recordBinding.moduleId,record_id:recordBinding.recordId,toolkit:'twilio',tool})
 expect(stored).not.toHaveProperty('recipient')
 await expect(handleMcp(ctx,op,{approved:true,approvalId:c.jti,approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'already_claimed'})
 expect(sent).toBe(1)
})
