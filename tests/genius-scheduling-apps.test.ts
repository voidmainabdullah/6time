import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { connections,ownerId } from '#/server/genius/composio'
import { clearMcpCache,handleMcp,mcpForAsk,previewMcp } from '#/server/genius/mcp'
import { directTool,safeRead } from '#/server/genius/externalPolicy'
import { mailToolErrors } from '#/server/genius/mailToolSchema'
import { schedulingInputErrors,validCalendarDate,validCalendarTimestamp,validCalendarTime } from '#/server/genius/schedulingToolSchema'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'

// Actual tool names from the respective Composio toolkit docs. Input and response shapes are synthetic
// provider-schema fixtures; production tool schemas are discovered dynamically, not hard-coded here.
const cases=[
  ['googlecalendar','GOOGLECALENDAR_FREE_BUSY_QUERY','GOOGLECALENDAR_CREATE_EVENT','GOOGLECALENDAR_CLEAR_CALENDAR'],
  ['calendly','CALENDLY_LIST_EVENT_TYPE_AVAILABLE_TIMES','CALENDLY_POST_INVITEE','CALENDLY_DELETE_SCHEDULED_EVENT_DATA'],
  ['cal','CAL_GET_AVAILABLE_SLOTS_INFO','CAL_POST_NEW_BOOKING_REQUEST','CAL_FETCH_PROVIDER_ACCESS_TOKEN'],
  ['microsoft_bookings','MICROSOFT_BOOKINGS_LIST_APPOINTMENTS','MICROSOFT_BOOKINGS_CREATE_APPOINTMENT','MICROSOFT_BOOKINGS_DELETE_APPOINTMENT'],
  ['savvycal','SAVVYCAL_LIST_AVAILABLE_TIME_SLOTS','SAVVYCAL_BOOK_EVENT','SAVVYCAL_DELETE_SCHEDULING_LINK'],
  ['acuity_scheduling','ACUITY_SCHEDULING_CHECK_AVAILABILITY','ACUITY_SCHEDULING_CREATE_APPOINTMENT','ACUITY_SCHEDULING_DELETE_CLIENT'],
] as const
const ws='schedfixture'
let owner='',slug='',read='',write='',blocked='',version='v1',sent:string[]=[],role:'owner'|'member'='owner',failure=false
const instant={type:'string',format:'date-time'}
const start='2027-01-20T10:00:00+05:00',end='2027-01-20T10:30:00+05:00'
const valid={start,end,timezone:'Asia/Karachi',customer:{email:'fixture@example.com'}}
const schema={type:'object',required:['start','end','timezone','customer'],additionalProperties:false,properties:{
  start:instant,end:instant,timezone:{type:'string'},customer:{$ref:'#/$defs/customer'}
},$defs:{customer:{type:'object',required:['email'],properties:{email:{type:'string',format:'email'}},additionalProperties:false}}}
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
    {name:write,inputSchema:schema,version},
    {name:blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}},
    {name:'COMPOSIO_MULTI_EXECUTE_TOOL',inputSchema:{type:'object'}},
  ]})
  if(body.method==='tools/call'){
    sent.push(body.params.name)
    return rpc({structuredContent:failure?{data:{success:false,error:'403 refused raw-secret'}}:{successful:true,data:{receipt:'fixture-accepted'}},content:[]})
  }
  throw Error('Unexpected network')
}
beforeEach(async()=>{
  vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS',cases.map(c=>c[0]).join(','))
  vi.stubGlobal('fetch',fake);clearMcpCache()
  owner=await ownerId(ctx,ws);version='v1';sent=[];role='owner';failure=false
})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})

describe('calendar and scheduling provider contracts in requested order',()=>{
  it.each(cases)('%s: discovers, reads actual fixture, approves exact valid schedule and receives provider acceptance',async(app,r,w,b)=>{
    slug=app;read=r;write=w;blocked=b
    const m=await mcpForAsk(ctx,ws,{message:`@${app} find available times and plan a booking`,proposeWrites:true})
    const server=m!.tools[0].server
    expect(m!.tools.find(t=>t.tool===write)?.description).toContain('explicit approval')
    const found=await connections(ctx,{op:'test',workspaceId:ws,server})
    expect(found).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:r,status:'read'}),expect.objectContaining({name:w,status:'approval'})])})
    expect(JSON.stringify(found)).not.toContain(b)
    expect(sent).toEqual([])
    expect(await m!.call(server,r,{start,end})).toContain('fixture-accepted')
    const op={op:'call' as const,workspaceId:ws,server,tool:w,arguments:valid}
    // no write from discovery, read, preview or invalid scheduling inputs
    await expect(handleMcp(ctx,{...op,arguments:{...valid,end:'2027-01-20T09:00:00+05:00'}})).rejects.toMatchObject({code:'needs_clarification'})
    await expect(handleMcp(ctx,{...op,arguments:{...valid,start:'2027-02-30T10:00:00Z'}})).rejects.toMatchObject({code:'needs_clarification'})
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error('missing signed preview')
    const authority=new ConfirmationAuthority({secret:'synthetic-signature-never-real-123456',store:new MemoryIdempotency()})
    const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server,tool:w,arguments:valid}}
    const card=await authority.issue({...binding,preview:p.preview}),claims=await authority.verify(card.token,binding)
    expect(p.preview.toolContract).toMatch(/^[a-f0-9]{64}$/)
    expect(sent).toEqual([r])
    expect(await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:p.preview.toolContract})).toMatchObject({ok:true,write:true})
    expect(sent).toEqual([r,w])
  })
  it('refuses stale provider versions, Discuss Only, restricted roles and unapproved scheduling',async()=>{
    [slug,read,write,blocked]=cases[0]
    const m=await mcpForAsk(ctx,ws,{message:'@googlecalendar book a meeting',proposeWrites:true})
    const server=m!.tools[0].server,op={op:'call' as const,workspaceId:ws,server,tool:write,arguments:valid}
    await expect(m!.call(server,write,valid)).rejects.toThrow()
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error()
    await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
    version='v2'
    await expect(handleMcp(ctx,op,{approved:true,approvalId:'stale',approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'approval_stale'})
    role='member'
    expect(await connections(ctx,{op:'test',workspaceId:ws,server})).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:write,status:'restricted'})])})
    await expect(handleMcp(ctx,op)).rejects.toMatchObject({code:'forbidden'})
    expect(sent).toEqual([])
  })
  it('detects provider refusal without leaking the raw response',async()=>{
    [slug,read,write,blocked]=cases[4]
    const m=await mcpForAsk(ctx,ws,{message:'@savvycal book',proposeWrites:true})
    const server=m!.tools[0].server,op={op:'call' as const,workspaceId:ws,server,tool:write,arguments:valid}
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error()
    failure=true
    const result=await handleMcp(ctx,op,{approved:true,approvalId:'failure',approvedContract:p.preview.toolContract})
    expect(result).toMatchObject({ok:false,isError:true})
    expect(JSON.stringify(result)).not.toContain('raw-secret')
    expect(sent).toEqual([write])
  })
  it('checks real calendar dates and offsets, local zone requirements and chronology',()=>{
    expect(validCalendarDate('2028-02-29')).toBe(true)
    expect(validCalendarDate('2027-02-29')).toBe(false)
    expect(validCalendarTimestamp('2027-01-20T24:00:00Z')).toBe(false)
    expect(validCalendarTimestamp('2027-01-20T10:00:00+05:99')).toBe(false)
    expect(validCalendarTime('10:30:00')).toBe(true)
    expect(mailToolErrors({type:'string',format:'time'},'25:00:00',true)).toContain('arguments: invalid clock time')
    expect(schedulingInputErrors('cal',{start:'2027-01-20T10:00:00',timezone:'+05:00'})).toEqual([])
    expect(mailToolErrors(schema,{...valid,start:'2027-13-01T12:00:00Z'},true)).toContain('arguments.start: invalid calendar date/time')
    expect(schedulingInputErrors('googlecalendar',{start:'2027-01-20T10:00:00'})).toContain('arguments.start: supply a timezone or UTC offset for local date/time')
    expect(schedulingInputErrors('cal',{start:'2027-01-20T10:00:00',timezone:'Invalid/Region'})).toContain('arguments.timezone: choose a valid calendar timezone')
    expect(schedulingInputErrors('microsoft_bookings',{startDateTime:{dateTime:'2027-01-20T10:00:00',timeZone:'Pacific Standard Time'},endDateTime:{dateTime:'2027-01-20T10:30:00',timeZone:'Pacific Standard Time'}})).toEqual([])
    expect(schedulingInputErrors('acuity_scheduling',{datetime:'2027-01-20 10:00:00',timezone:'Asia/Karachi'})).toEqual([])
    expect(schedulingInputErrors('savvycal',{start_at:start,end_at:'2027-01-20T04:00:00Z'})).toContain('arguments.end_at: end must be after start')
  })
  it('only documented checks are reads; never treats reserve/cancel/book/security actions as read',()=>{
    for(const [app,r,w,b]of cases){expect(safeRead(app,r)).toBe(true);expect(safeRead(app,w,true)).toBe(false);expect(directTool(app,b)).toBe(false)}
    expect(safeRead('cal','CAL_RESERVE_SLOT_FOR_EVENT',true)).toBe(false)
    expect(safeRead('googlecalendar','GOOGLECALENDAR_FREE_BUSY_QUERY',false)).toBe(false)
  })
})
