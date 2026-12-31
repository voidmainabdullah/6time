import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { connections,ownerId } from '#/server/genius/composio'
import { clearMcpCache,handleMcp,mcpForAsk,previewMcp } from '#/server/genius/mcp'
import { directTool,safeRead } from '#/server/genius/externalPolicy'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'

// Actual tool names from the respective Composio toolkit docs. Input and response shapes are synthetic
// provider-schema fixtures; production tool schemas are discovered dynamically, not hard-coded here.
const cases=[
  ['googlemeet','GOOGLEMEET_LIST_CONFERENCE_RECORDS','GOOGLEMEET_CREATE_MEET','GOOGLEMEET_END_ACTIVE_CONFERENCE'],
  ['zoom','ZOOM_LIST_MEETINGS','ZOOM_CREATE_A_MEETING','ZOOM_DELETE_A_MEETING'],
  ['webex','WEBEX_MESSAGING_LIST_ROOMS','WEBEX_MESSAGING_CREATE_MESSAGE','WEBEX_CREATE_MEETING'],
] as const
const ws='schedfixture'
let owner='',slug='',read='',write='',blocked='',version='v1',sent:string[]=[],role:'owner'|'member'='owner',failure=false
const instant={type:'string',format:'date-time'}
const start='2027-01-20T10:00:00+05:00',end='2027-01-20T10:30:00+05:00'
const fixtures:Record<string,{valid:Record<string,unknown>;schema:object;receipt:object}>={
 googlemeet:{valid:{},schema:{type:'object',additionalProperties:false},receipt:{meetingUri:'https://meet.example.org/synthetic'}},
 zoom:{valid:{topic:'Synthetic review',start_time:start,timezone:'Asia/Karachi',duration:30},schema:{type:'object',required:['topic','start_time','duration'],additionalProperties:false,properties:{topic:{type:'string'},start_time:instant,timezone:{type:'string'},duration:{type:'integer',minimum:1}}},receipt:{id:'fixture',join_url:'https://zoom.example.org/j/synthetic',start_url:'https://zoom.example.org/synthetic-host-secret'}},
 webex:{valid:{roomId:'synthetic-room',text:'Synthetic message'},schema:{type:'object',required:['roomId','text'],additionalProperties:false,properties:{roomId:{type:'string'},text:{type:'string'}}},receipt:{id:'message-fixture'}},
}
const ctx={userId:'schedulefixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]}} as unknown as CrmCtx
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
  const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
  if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
  if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:'other',id:'ca_wrong',status:'ACTIVE',toolkit:{slug}},{user_id:owner,id:'ca_schedule',status:'ACTIVE',toolkit:{slug}}]})
  if(url.endsWith('/session')){
    expect(body.connected_accounts[slug]).toEqual(['ca_schedule'])
    return Response.json({session_id:'trs_test',mcp:{url:'https://mcp.composio.dev/fixture'}})
  }
  if(body.method==='initialize')return rpc({})
  if(body.method==='notifications/initialized')return new Response(null,{status:202})
  if(body.method==='tools/list')return rpc({tools:[
    {name:read,inputSchema:{type:'object',properties:{start:instant,end:instant}}},
    {name:write,inputSchema:fixtures[slug].schema,version},
    {name:blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}},
    {name:'COMPOSIO_MULTI_EXECUTE_TOOL',inputSchema:{type:'object'}},
  ]})
  if(body.method==='tools/call'){
    sent.push(body.params.name)
    return rpc({structuredContent:failure?{data:{success:false,error:'403 refused raw-secret'}}:{successful:true,data:{receipt:'fixture-accepted',...(body.params.name===write?fixtures[slug].receipt:{})}},content:[]})
  }
  throw Error('Unexpected network')
}
beforeEach(async()=>{
  vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS',cases.map(c=>c[0]).join(','))
  vi.stubGlobal('fetch',fake);clearMcpCache()
  owner=await ownerId(ctx,ws);version='v1';sent=[];role='owner';failure=false
})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})

describe('video provider contracts in requested order',()=>{
  it.each(cases)('%s: discovers, reads actual fixture, approves exact valid action and receives provider acceptance',async(app,r,w,b)=>{
    slug=app;read=r;write=w;blocked=b
    const {valid}=fixtures[app]
    const m=await mcpForAsk(ctx,ws,{message:`@${app} list meetings and create meeting or room message`,proposeWrites:true})
    const server=m!.tools[0].server
    expect(m!.tools.find(t=>t.tool===write)?.description).toContain('explicit approval')
    const found=await connections(ctx,{op:'test',workspaceId:ws,server})
    expect(found).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:r,status:'read'}),expect.objectContaining({name:w,status:'approval'})])})
    expect(JSON.stringify(found)).not.toContain(b)
    expect(sent).toEqual([])
    expect(await m!.call(server,r,{start,end})).toContain('fixture-accepted')
    const op={op:'call' as const,workspaceId:ws,server,tool:w,arguments:valid}
    // no write from discovery, read, preview or invalid scheduling inputs
    await expect(handleMcp(ctx,{...op,arguments:{...valid,auto_recording:'cloud'}})).rejects.toMatchObject({code:'needs_clarification'})
    if(app==='zoom')await expect(handleMcp(ctx,{...op,arguments:{...valid,start_time:'2027-02-30T10:00:00Z'}})).rejects.toMatchObject({code:'needs_clarification'})
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error('missing signed preview')
    const authority=new ConfirmationAuthority({secret:'synthetic-signature-never-real-123456',store:new MemoryIdempotency()})
    const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server,tool:w,arguments:valid}}
    const card=await authority.issue({...binding,preview:p.preview}),claims=await authority.verify(card.token,binding)
    expect(p.preview.toolContract).toMatch(/^[a-f0-9]{64}$/)
    expect(sent).toEqual([r])
    const result=await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:p.preview.toolContract})
    expect(result).toMatchObject({ok:true,write:true})
    if(app==='zoom'){expect(JSON.stringify(result)).toContain('https://zoom.example.org/j/synthetic');expect(JSON.stringify(result)).not.toContain('synthetic-host-secret')}
    expect(sent).toEqual([r,w])
  })
  it('preserves provider scopes, signed approval, and fail-closed capability classifications',async()=>{
    [slug,read,write,blocked]=cases[1]
    const {valid}=fixtures[slug]
    const m=await mcpForAsk(ctx,ws,{message:'@zoom book a meeting',proposeWrites:true})
    const server=m!.tools[0].server,op={op:'call' as const,workspaceId:ws,server,tool:write,arguments:valid}
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error()
    await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
    version='v2'
    await expect(handleMcp(ctx,op,{approved:true,approvalId:'stale',approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'approval_stale'})
    role='member'
    await expect(handleMcp(ctx,op)).rejects.toMatchObject({code:'forbidden'})
    expect(sent).toEqual([])
    for(const [app,r,w,b]of cases){expect(safeRead(app,r)).toBe(true);expect(safeRead(app,w,true)).toBe(false);expect(directTool(app,b)).toBe(false)}
    expect(safeRead('zoom','ZOOM_LIST_MEETINGS',false)).toBe(false)
    expect(directTool('webex','WEBEX_CREATE_MEETING')).toBe(false)
    expect(directTool('googlemeet','GOOGLEMEET_CREATE_MEMBER')).toBe(false)
    expect(directTool('zoom','ZOOM_DELETE_MEETING_RECORDINGS')).toBe(false)
  })
})
