import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { connections,ownerId } from '#/server/genius/composio'
import { clearMcpCache,handleMcp,mcpForAsk,previewMcp } from '#/server/genius/mcp'
import { directTool,safeRead } from '#/server/genius/externalPolicy'
import { coachingInputErrors,COACHING_TOOLKITS,documentedCoachingReads,documentedCoachingWrites } from '#/server/genius/coachingToolPolicy'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'

// Exact tool IDs and published input field names. All account IDs, meeting IDs and response content are synthetic.
const cases=[
 {app:'fathom',read:'FATHOM_GET_RECORDING_TRANSCRIPT',args:{recording_id:12},blocked:'FATHOM_CREATE_WEBHOOK'},
 {app:'fireflies',read:'FIREFLIES_GET_TRANSCRIPT_BY_ID',args:{id:'meeting_fixture'},blocked:'FIREFLIES_GRAPHQL_QUERY'},
 {app:'gong',read:'GONG_GET_CALL_TRANSCRIPT',args:{filter:{callIds:['123456789']}},blocked:'GONG_SET_USER_CALL_ACCESS'},
 {app:'avoma',read:'AVOMA_GET_MEETING_ANALYSIS',args:{meeting_uuid:'67b5da19-1bd2-4bb0-a8e2-cd17bcbb2baa'},blocked:'AVOMA_CREATE_CALL'},
 {app:'tldv',read:'TLDV_GET_MEETING_HIGHLIGHTS',args:{meetingId:'meeting_fixture'},blocked:'TLDV_IMPORT_MEETING'},
 {app:'meetgeek',read:'MEETGEEK_GET_SUMMARY',args:{meeting_id:'meeting_fixture'},blocked:'MEETGEEK_JOIN_MEETING_BOT'},
] as const
const rename='FIREFLIES_UPDATE_MEETING_TITLE',renameArgs={id:'meeting_fixture',title:'Customer discovery review'}
const ws='meetingfixture';let seq=0,owner='',fixture:(typeof cases)[number]=cases[0],sent:string[]=[],role:'owner'|'member'='owner',version='v1'
const ctx={userId:'meetingfixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]}} as unknown as CrmCtx
const valueSchema=(v:unknown):object=>Array.isArray(v)?{type:'array',items:{type:'string'}}:v!==null&&typeof v==='object'?schema(v):typeof v==='number'?{type:'integer'}:{type:typeof v}
const schema=(args:object):object=>({type:'object',required:Object.keys(args),additionalProperties:false,properties:Object.fromEntries(Object.entries(args).map(([k,v])=>[k,valueSchema(v)]))})
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
  const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
  if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
  if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:'other',id:'ca_wrong',status:'ACTIVE',toolkit:{slug:fixture.app}},{user_id:owner,id:'ca_meeting',status:'ACTIVE',toolkit:{slug:fixture.app}}]})
  if(url.endsWith('/session')){expect(body.connected_accounts[fixture.app]).toEqual(['ca_meeting']);return Response.json({session_id:'trs_test',mcp:{url:'https://mcp.composio.dev/fixture'}})}
  if(body.method==='initialize')return rpc({})
  if(body.method==='notifications/initialized')return new Response(null,{status:202})
  if(body.method==='tools/list')return rpc({tools:[{name:fixture.read,inputSchema:fixture.app==='fathom'?{type:'object',required:['recording_id'],additionalProperties:false,properties:{recording_id:{type:'integer'},destination_url:{type:'string'}}}:schema(fixture.args)},{name:fixture.blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}},{name:'COMPOSIO_MULTI_EXECUTE_TOOL',inputSchema:{type:'object'}},...(fixture.app==='fireflies'?[{name:rename,inputSchema:schema(renameArgs),version}]:[])]})
  if(body.method==='tools/call'){sent.push(body.params.name);return rpc({structuredContent:{successful:true,data:body.params.name===rename?{id:'meeting_fixture',title:renameArgs.title,receipt:'fixture-renamed'}:{id:'meeting_fixture',summary:'Synthetic meeting discussed a renewal plan',receipt:'fixture-content',meeting_url:'https://meeting.example.org/fixture',audio_url:'https://media.example.org/download?sig=synthetic-protected-secret'}},content:[]})}
  throw Error('Unexpected network')
}
beforeEach(async()=>{vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS',cases.map(x=>x.app).join(','));vi.stubGlobal('fetch',fake);clearMcpCache();ctx.userId=`meetingfixture_${++seq}`;owner=await ownerId(ctx,ws);sent=[];role='owner';version='v1'})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})
describe('six Meeting Notes and Coaching connectors',()=>{
 it.each(cases)('$app: discovers authorized account, reads meeting data, refuses blocked operations',async c=>{
  fixture=c;expect(coachingInputErrors(c.read,c.args)).toEqual([])
  const m=await mcpForAsk(ctx,ws,{message:`@${c.app} read transcript summary and meeting coaching notes`,proposeWrites:true})
  const server=m!.tools[0].server
  expect(m!.tools.find(x=>x.tool===c.read)?.description).toContain('Read only')
  const listed=await connections(ctx,{op:'test',workspaceId:ws,server})
  expect(listed).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:c.read,status:'read'})])});expect(JSON.stringify(listed)).not.toContain(c.blocked)
  expect(sent).toEqual([])
  const readBack=await m!.call(server,c.read,c.args);expect(readBack).toContain('Synthetic meeting discussed a renewal plan');expect(readBack).toContain('https://meeting.example.org/fixture');expect(readBack).not.toContain('synthetic-protected-secret')
  expect(sent).toEqual([c.read]);expect(directTool(c.app,c.blocked)).toBe(false)
  if(c.app!=='fireflies')expect(m!.tools).toHaveLength(1)
 })
 it('Fireflies: exact rename approval, no write during preview, Discuss Only, stale contract, successful receipt',async()=>{
  fixture=cases[1];const m=await mcpForAsk(ctx,ws,{message:'@fireflies rename the specific meeting title',proposeWrites:true});const server=m!.tools[0].server
  await m!.call(server,fixture.read,fixture.args)
  const op={op:'call' as const,workspaceId:ws,server,tool:rename,arguments:renameArgs}
  const p=await previewMcp(ctx,op);if(p.kind!=='approve')throw Error('missing signed preview')
  expect(sent).toEqual([fixture.read]);await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
  const authority=new ConfirmationAuthority({secret:'synthetic-secret-never-real-123456',store:new MemoryIdempotency()})
  const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server,tool:rename,arguments:renameArgs}}
  const card=await authority.issue({...binding,preview:p.preview}),claims=await authority.verify(card.token,binding)
  const result=await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:p.preview.toolContract})
  expect(result).toMatchObject({ok:true,write:true});expect(JSON.stringify(result)).toContain('Customer discovery review');expect(sent).toEqual([fixture.read,rename])
  version='v2';await expect(handleMcp(ctx,op,{approved:true,approvalId:'stale',approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'approval_stale'})
  role='member';await expect(handleMcp(ctx,op)).rejects.toMatchObject({code:'forbidden'});expect(sent).toEqual([fixture.read,rename])
 })
 it('denies all unknown actions even with read hints and never treats rename as a read',()=>{
  expect(COACHING_TOOLKITS.size).toBe(6);expect(documentedCoachingWrites).toEqual(new Set([rename]));expect(documentedCoachingReads.size).toBe(34)
  for(const c of cases){expect(safeRead(c.app,c.read)).toBe(true);expect(safeRead(c.app,c.read,false)).toBe(false);expect(directTool(c.app,c.blocked)).toBe(false);expect(directTool(c.app,`${c.app.toUpperCase()}_GET_UNDOCUMENTED`)).toBe(false)}
  expect(safeRead('fireflies',rename,true)).toBe(false)
  expect(directTool('fathom','FATHOM_DOWNLOAD_RECORDING')).toBe(false)
  expect(directTool('meetgeek','MEETGEEK_UPLOAD_RECORDING')).toBe(false)
  expect(directTool('avoma','AVOMA_LIST_WEBHOOKS')).toBe(false)
  expect(directTool('fireflies','FIREFLIES_CREATE_ASK_FRED_THREAD')).toBe(false)
 })
 it('refuses Fathom asynchronous delivery, raw credentials, bulk media, invented IDs, overbroad coaching scopes and unsafe writes',()=>{
  const invalid:[string,unknown][]=[
   ['FATHOM_GET_RECORDING_TRANSCRIPT',{recording_id:1,destination_url:'https://evil.example/collect'}],['FATHOM_GET_RECORDING_SUMMARY',{recording_id:'made-up'}],['FATHOM_LIST_MEETINGS',{include_transcript:true}],
   ['FIREFLIES_GET_TRANSCRIPTS',{user_id:'other'}],['FIREFLIES_GET_TRANSCRIPTS',{include_video_url:true}],['FIREFLIES_SEARCH_TRANSCRIPTS',{keyword:'deal',mine:false}],['FIREFLIES_GET_TRANSCRIPTS',{limit:500}],
   ['GONG_GET_CALL_TRANSCRIPT',{filter:{fromDateTime:'2025-12-01T00:00:00Z',toDateTime:'2026-12-01T00:00:00Z'}}],['GONG_GET_CALL_TRANSCRIPT',{filter:{callIds:['1'],connectedAccountId:'other'}}],['GONG_RETRIEVE_FILTERED_CALL_DETAILS',{filter__callIds:['1'],contentSelector__exposedFields__media:true}],['GONG_LIST_ALL_COACHING_METRICS_V2_COACHING',{from:'2026-01-01',to:'2026-12-30',manager__id:'1',workspace__id:'2'}],['GONG_CREATE_ACTIVITY_SCORECARDS_REPORT',{}],
   ['AVOMA_LIST_TRANSCRIPTIONS',{}],['TLDV_GET_MEETING',{meetingId:'https://other.example/meeting'}],['MEETGEEK_GET_TRANSCRIPT',{meeting_id:'x',cursor:'https://other.example/cursor'}],[rename,{id:'meeting_fixture',title:'A'}],[rename,{...renameArgs,privacy:'public'}],
  ];for(const [tool,args]of invalid)expect(coachingInputErrors(tool,args),tool).not.toEqual([])
  expect(coachingInputErrors('MEETGEEK_GET_HIGHLIGHTS',{meeting_id:'x',type:'next_steps'})).toEqual([])
  expect(coachingInputErrors('GONG_CREATE_ACTIVITY_SCORECARDS_REPORT',{filter__callFromDate:'2026-12-01',filter__callToDate:'2026-12-13'})).toEqual([])
  expect(coachingInputErrors('AVOMA_LIST_TRANSCRIPTIONS',{meeting_uuid:'abc',page_size:10})).toEqual([])
 })
 it('end-to-end read boundary refuses destination URL even if provider schema advertises it',async()=>{
  fixture=cases[0];const m=await mcpForAsk(ctx,ws,{message:'@fathom retrieve transcript',proposeWrites:true});const server=m!.tools[0].server
  await expect(handleMcp(ctx,{op:'call',workspaceId:ws,server,tool:fixture.read,arguments:{recording_id:12,destination_url:'https://unit.example.org/forbidden'}})).rejects.toMatchObject({code:'needs_clarification'});expect(sent).toEqual([])
 })
})
