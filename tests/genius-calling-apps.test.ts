import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {CrmCtx} from '#/server/crm/context'
import {ROLE_PERMISSIONS} from '#/lib/crm/permissions'
import {connections,ownerId} from '#/server/genius/composio'
import {clearMcpCache,handleMcp,mcpForAsk,previewMcp} from '#/server/genius/mcp'
import {directTool,safeRead} from '#/server/genius/externalPolicy'
import {callingInputErrors} from '#/server/genius/callingToolPolicy'
import {ConfirmationAuthority} from '#/genius/turn/confirmation'
import {MemoryIdempotency} from '#/genius/turn/idempotency'
const customer='+12025550101',business='+12025550102',caller='+12025550103'
const cases=[
 ['aircall','AIRCALL_LIST_CALLS','AIRCALL_START_OUTBOUND_CALL','AIRCALL_SET_CALL_RECORDING_STATE',{}, {user_id:42,number_id:12,to:customer}],
 ['dialpad','DIALPAD_RETRIEVE_CALL_INFORMATION','DIALPAD_INITIATE_OUTBOUND_CALL_VIA_API','DIALPAD_SEND_BULK_MESSAGES',{call_id:'callfixture'},{user_id:42,phone_number:customer}],
 ['ring_central','RING_CENTRAL_RINGEX_GET_USER_CALL_LOG','RING_CENTRAL_RINGEX_CREATE_RING_OUT_CALL','RING_CENTRAL_RINGEX_START_CALL_RECORDING',{extension_id:'~'},{from:{phoneNumber:business},to:{phoneNumber:customer}}],
 ['zoom_phone','ZOOM_PHONE_GET_USER_S_CALL_HISTORY','ZOOM_PHONE_ADD_CLIENT_CODE_TO_CALL_HISTORY','ZOOM_PHONE_UPDATE_VOICE_CALL_RTMS_STATUS',{user_id:'userfixture'},{callLogId:'synthetic-call',client_code:'fixture'}],
 ['callrail','CALLRAIL_LIST_CALLS','CALLRAIL_CREATE_OUTBOUND_CALL','CALLRAIL_DOWNLOAD_CALL_RECORDING',{account_id:'fixture'},{account_id:'acctfixture',caller_id:caller,business_phone_number:business,customer_phone_number:customer}],
] as const
const schemaFor=(v:unknown):object=>typeof v==='string'?{type:'string'}:typeof v==='number'?{type:'number'}:v&&typeof v==='object'?{type:'object',required:Object.keys(v),additionalProperties:false,properties:Object.fromEntries(Object.entries(v).map(([k,x])=>[k,schemaFor(x)]))}:{}
const ws='callfixture'
let owner='',slug='',read='',write='',blocked='',version='v1',readInput:Record<string,unknown>={},writeInput:Record<string,unknown>={},sent:string[]=[],role:'owner'|'member'='owner'
const ctx={userId:'callfixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]}} as unknown as CrmCtx
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
 const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
 if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
 if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:'other',id:'ca_wrong',status:'ACTIVE',toolkit:{slug}},{user_id:owner,id:'ca_call',status:'ACTIVE',toolkit:{slug}}]})
 if(url.endsWith('/session')){expect(body.connected_accounts[slug]).toEqual(['ca_call']);return Response.json({session_id:'trs_test',mcp:{url:'https://mcp.composio.dev/fixture'}})}
 if(body.method==='initialize')return rpc({})
 if(body.method==='notifications/initialized')return new Response(null,{status:202})
 if(body.method==='tools/list')return rpc({tools:[{name:read,inputSchema:schemaFor(readInput)},{name:write,inputSchema:schemaFor(writeInput),version},{name:blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}},{name:'COMPOSIO_MULTI_EXECUTE_TOOL',inputSchema:{type:'object'}}]})
 if(body.method==='tools/call'){sent.push(body.params.name);return rpc({structuredContent:{successful:true,data:{receipt:'fixture-accepted',recording_url:'https://unit.example.org/protected-artifact',status:'queued'}},content:[]})}
 throw Error('Unexpected network')
}
beforeEach(async()=>{vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS',cases.map(c=>c[0]).join(','));vi.stubGlobal('fetch',fake);clearMcpCache();owner=await ownerId(ctx,ws);version='v1';sent=[];role='owner'})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})
describe('calling provider contracts in requested order',()=>{
 it.each(cases)('%s: reads provider, approves exact action, receives acceptance',async(app,r,w,b,ri,wi)=>{
  slug=app;read=r;write=w;blocked=b;readInput=ri;writeInput=wi
  const m=await mcpForAsk(ctx,ws,{message:'@'+app+' read calls and prepare requested call',proposeWrites:true})
  const server=m!.tools[0].server
  expect(m!.tools.find(t=>t.tool===write)?.description).toMatch(/explicit approval/i)
  expect(await connections(ctx,{op:'test',workspaceId:ws,server})).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:r,status:'read'}),expect.objectContaining({name:w,status:'approval'})])})
  expect(m!.tools.some(t=>t.tool===b)).toBe(false)
  expect(sent).toEqual([])
  expect(await m!.call(server,r,ri)).toContain('fixture-accepted')
  const op={op:'call' as const,workspaceId:ws,server,tool:w,arguments:wi}
  await expect(handleMcp(ctx,{...op,arguments:{...wi,unexpected:'no'}})).rejects.toMatchObject({code:'needs_clarification'})
  if(app==='aircall')await expect(handleMcp(ctx,{...op,arguments:{...wi,to:'911'}})).rejects.toMatchObject({code:'needs_clarification'})
  const p=await previewMcp(ctx,op)
  if(p.kind!=='approve')throw Error('missing signed preview')
  const authority=new ConfirmationAuthority({secret:'synthetic-signature-never-real-123456',store:new MemoryIdempotency()})
  const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server,tool:w,arguments:wi}}
  const card=await authority.issue({...binding,preview:p.preview}),claims=await authority.verify(card.token,binding)
  expect(p.preview.toolContract).toMatch(/^[a-f0-9]{64}$/)
  expect(sent).toEqual([r])
  const result=await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:p.preview.toolContract})
  expect(result).toMatchObject({ok:true,write:true})
  expect(JSON.stringify(result)).not.toContain('protected-artifact')
  expect(sent).toEqual([r,w])
 })
 it('requires one explicit valid destination, source and text; blocks recording and bulk',()=>{
  expect(callingInputErrors('AIRCALL_START_OUTBOUND_CALL',{user_id:1,number_id:2,to:customer})).toEqual([])
  expect(callingInputErrors('AIRCALL_START_OUTBOUND_CALL',{user_id:1,number_id:2,to:'911'})).not.toEqual([])
  expect(callingInputErrors('AIRCALL_START_OUTBOUND_CALL',{user_id:1,number_id:2,to:customer,recording:true})).not.toEqual([])
  expect(callingInputErrors('CALLRAIL_CREATE_OUTBOUND_CALL',{customer_phone_number:customer})).not.toEqual([])
  expect(callingInputErrors('DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER',{user_id:1,to_numbers:[customer],text:'Test'})).toEqual([])
  expect(callingInputErrors('DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER',{user_id:1,to_numbers:[customer,business],text:'Test'})).not.toEqual([])
  expect(callingInputErrors('DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER',{user_id:1,to_numbers:[customer],text:' '})).not.toEqual([])
 })
 it('preserves provider scopes, signed approval, and fail-closed capability classifications',async()=>{
  [slug,read,write,blocked,readInput,writeInput]=cases[1]
  const m=await mcpForAsk(ctx,ws,{message:'@dialpad make a call',proposeWrites:true})
  const server=m!.tools[0].server,op={op:'call' as const,workspaceId:ws,server,tool:write,arguments:writeInput}
  const p=await previewMcp(ctx,op);if(p.kind!=='approve')throw Error()
  await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
  version='v2'
  await expect(handleMcp(ctx,op,{approved:true,approvalId:'stale',approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'approval_stale'})
  role='member';await expect(handleMcp(ctx,op)).rejects.toMatchObject({code:'forbidden'})
  expect(sent).toEqual([])
  for(const [app,r,w,b]of cases){expect(safeRead(app,r)).toBe(true);expect(safeRead(app,w,true)).toBe(false);expect(directTool(app,b)).toBe(false)}
  expect(safeRead('dialpad','DIALPAD_RETRIEVE_CALL_INFORMATION',false)).toBe(false)
  expect(directTool('zoom_phone','ZOOM_PHONE_SEND_WHATS_APP_MESSAGE')).toBe(false)
  expect(directTool('ring_central','RING_CENTRAL_RINGEX_DELETE_RING_OUT_CALL')).toBe(false)
  expect(directTool('aircall','AIRCALL_TRANSFER_CALL')).toBe(false)
 })
})
