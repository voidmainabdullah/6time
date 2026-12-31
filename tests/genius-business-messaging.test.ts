import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { connections,ownerId } from '#/server/genius/composio'
import { clearMcpCache,handleMcp,mcpForAsk,previewMcp } from '#/server/genius/mcp'
import { directTool,safeRead } from '#/server/genius/externalPolicy'
import { messagingInputErrors,MESSAGING_TOOLKITS,documentedMessagingReads,documentedMessagingWrites } from '#/server/genius/messagingToolPolicy'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'

// Official action names and documented input field names. Provider replies, IDs and schemas below are synthetic.
const cases=[
 {app:'whatsapp',read:'WHATSAPP_GET_PHONE_NUMBER',readArgs:{phone_number_id:'123456789'},write:'WHATSAPP_SEND_MESSAGE',writeArgs:{phone_number_id:'123456789',to_number:'15005550006',text:'Synthetic reply'},blocked:'WHATSAPP_SEND_MARKETING_MESSAGE'},
 {app:'twilio',read:'TWILIO_FETCH_MESSAGE',readArgs:{account_sid:'AC00000000000000000000000000000000',sid:'SMfixture'},write:'TWILIO_SEND_SMS',writeArgs:{account_sid:'AC00000000000000000000000000000000',from_number:'+15005550006',to_number:'+15005550009',body:'Synthetic reply'},blocked:'TWILIO_CREATE_MESSAGE'},
 {app:'facebook',read:'FACEBOOK_GET_CONVERSATION_MESSAGES',readArgs:{page_id:'123456789',conversation_id:'t_123456789',limit:10},write:'FACEBOOK_SEND_MESSAGE',writeArgs:{page_id:'123456789',recipient_id:'987654321',message_text:'Synthetic reply',messaging_type:'RESPONSE'},blocked:'FACEBOOK_SEND_MEDIA_MESSAGE'},
 {app:'instagram',read:'INSTAGRAM_GET_CONVERSATION',readArgs:{conversation_id:'fixtureconversation'},write:'INSTAGRAM_SEND_TEXT_MESSAGE',writeArgs:{recipient_id:'987654321',text:'Synthetic reply'},blocked:'INSTAGRAM_SEND_PRIVATE_REPLY'},
 {app:'telegram',read:'TELEGRAM_GET_CHAT',readArgs:{chat_id:123456789},write:'TELEGRAM_SEND_MESSAGE',writeArgs:{chat_id:123456789,text:'Synthetic reply',disable_web_page_preview:true},blocked:'TELEGRAM_FORWARD_MESSAGE'},
 {app:'clicksend',read:'CLICKSEND_SMS_RECEIPTS_BY_MESSAGE_ID_GET',readArgs:{message_id:'00000000-0000-4000-8000-000000000000'},write:'CLICKSEND_CREATE_SMS_SEND',writeArgs:{messages:[{to:'+15005550009',body:'Synthetic reply'}]},blocked:'CLICKSEND_CREATE_SMS_CAMPAIGNS_SEND'},
] as const
const ws='messagefixture'
let fixtureSeq=0
let owner='',c:(typeof cases)[number]=cases[0],version='v1',sent:string[]=[],role:'owner'|'member'='owner',failure=false
const ctx={userId:'messagefixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]}} as unknown as CrmCtx
const schema=(args:object)=>({type:'object',required:Object.keys(args),additionalProperties:false,properties:Object.fromEntries(Object.entries(args).map(([k,v])=>[k,Array.isArray(v)?{type:'array',items:{type:'object',additionalProperties:true}}:{type:typeof v}]))})
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
  const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
  if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
  if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:'other',id:'ca_wrong',status:'ACTIVE',toolkit:{slug:c.app}},{user_id:owner,id:'ca_message',status:'ACTIVE',toolkit:{slug:c.app}}]})
  if(url.endsWith('/session')){expect(body.connected_accounts[c.app]).toEqual(['ca_message']);return Response.json({session_id:'trs_test',mcp:{url:'https://mcp.composio.dev/fixture'}})}
  if(body.method==='initialize')return rpc({})
  if(body.method==='notifications/initialized')return new Response(null,{status:202})
  if(body.method==='tools/list')return rpc({tools:[{name:c.read,inputSchema:schema(c.readArgs)},{name:c.write,inputSchema:schema(c.writeArgs),version},{name:c.blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}},{name:'COMPOSIO_MULTI_EXECUTE_TOOL',inputSchema:{type:'object'}}]})
  if(body.method==='tools/call'){sent.push(body.params.name);return rpc({structuredContent:failure?{data:{successful:false,error:'403 refused'}}:{successful:true,data:{id:'fixture-message',receipt:'fixture-accepted'}},content:[]})}
  throw Error('Unexpected network')
}
beforeEach(async()=>{vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS',cases.map(x=>x.app).join(','));vi.stubGlobal('fetch',fake);clearMcpCache();ctx.userId=`messagefixture_${++fixtureSeq}`;owner=await ownerId(ctx,ws);version='v1';sent=[];role='owner';failure=false})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})
describe('six business messaging toolkits',()=>{
  it.each(cases)('$app: scoped read, explicit exact approved send and blocked broad operation',async fixture=>{
    c=fixture
    expect(messagingInputErrors(c.read,c.readArgs)).toEqual([]);expect(messagingInputErrors(c.write,c.writeArgs)).toEqual([])
    const m=await mcpForAsk(ctx,ws,{message:`@${c.app} check one message and send a customer reply`,proposeWrites:true})
    const server=m!.tools[0].server
    const found=await connections(ctx,{op:'test',workspaceId:ws,server})
    expect(found).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:c.read,status:'read'}),expect.objectContaining({name:c.write,status:'approval'})])})
    expect(JSON.stringify(found)).not.toContain(c.blocked);expect(sent).toEqual([])
    expect(await m!.call(server,c.read,c.readArgs)).toContain('fixture-accepted')
    const op={op:'call' as const,workspaceId:ws,server,tool:c.write,arguments:c.writeArgs}
    await expect(handleMcp(ctx,{...op,arguments:{...c.writeArgs,unexpected:'no'}})).rejects.toMatchObject({code:'needs_clarification'})
    const p=await previewMcp(ctx,op);if(p.kind!=='approve')throw Error('missing signed preview')
    const authority=new ConfirmationAuthority({secret:'synthetic-signature-never-real-123456',store:new MemoryIdempotency()})
    const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server,tool:c.write,arguments:c.writeArgs}}
    const card=await authority.issue({...binding,preview:p.preview}),claims=await authority.verify(card.token,binding)
    expect(p.preview.toolContract).toMatch(/^[a-f0-9]{64}$/);expect(sent).toEqual([c.read])
    const result=await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:p.preview.toolContract})
    expect(result).toMatchObject({ok:true,write:true});expect(sent).toEqual([c.read,c.write])
  })
  it('only exact direct reads and single-recipient approved writes, denies bulk and unsupported operations',()=>{
    expect(MESSAGING_TOOLKITS.size).toBe(6)
    expect(documentedMessagingReads.size).toBe(17)
    expect(documentedMessagingWrites.size).toBe(6)
    for(const c of cases){expect(safeRead(c.app,c.read)).toBe(true);expect(safeRead(c.app,c.read,false)).toBe(false);expect(safeRead(c.app,c.write,true)).toBe(false);expect(directTool(c.app,c.blocked)).toBe(false)}
    expect(directTool('whatsapp','WHATSAPP_SEND_TEMPLATE_MESSAGE')).toBe(false)
    expect(directTool('telegram','TELEGRAM_GET_CHAT_HISTORY')).toBe(false)
    expect(directTool('clicksend','CLICKSEND_SMS_HISTORY_EXPORT_GET')).toBe(false)
  })
  it('rejects bulk, arbitrary recipients, risky meta tags, unscoped histories, callbacks and credential overrides',()=>{
    for(const [tool,args] of [
      ['WHATSAPP_SEND_MESSAGE',{...cases[0].writeArgs,preview_url:true}],
      ['TWILIO_SEND_SMS',{...cases[1].writeArgs,to_number:'whatsapp:+15005550009'}],
      ['TWILIO_SEND_SMS',{...cases[1].writeArgs,risk_check:'disable'}],
      ['FACEBOOK_SEND_MESSAGE',{...cases[2].writeArgs,messaging_type:'MESSAGE_TAG',tag:'HUMAN_AGENT'}],
      ['INSTAGRAM_SEND_TEXT_MESSAGE',{...cases[3].writeArgs,use_human_agent_tag:true}],
      ['INSTAGRAM_SEND_TEXT_MESSAGE',{...cases[3].writeArgs,recipient_id:'@username'}],
      ['TELEGRAM_SEND_MESSAGE',{...cases[4].writeArgs,chat_id:-1001234567}],
      ['TELEGRAM_SEND_MESSAGE',{...cases[4].writeArgs,reply_markup:'{}'}],
      ['CLICKSEND_CREATE_SMS_SEND',{messages:[{to:'+15005550009',body:'one'},{to:'+15005550008',body:'two'}]}],
      ['CLICKSEND_CREATE_SMS_SEND',{messages:[{to:'+15005550009',body:'one',schedule:123}]}],
      ['CLICKSEND_GET_SMS_HISTORY',{limit:20}],
      ['TWILIO_LIST_MESSAGE',{account_sid:'AC00000000000000000000000000000000'}],
      ['WHATSAPP_GET_PHONE_NUMBER',{phone_number_id:'123456789',access_token:'foo'}],
    ] as const)expect(messagingInputErrors(tool,args),tool).not.toEqual([])
  })
  it('requires write approval, honors Discuss Only and stale provider contract before execution',async()=>{
    c=cases[5];const m=await mcpForAsk(ctx,ws,{message:'@clicksend send a customer reply',proposeWrites:true});const op={op:'call' as const,workspaceId:ws,server:m!.tools[0].server,tool:c.write,arguments:c.writeArgs}
    const p=await previewMcp(ctx,op);if(p.kind!=='approve')throw Error('missing preview')
    await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
    version='v2';await expect(handleMcp(ctx,op,{approved:true,approvalId:'stale',approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'approval_stale'})
    role='member';await expect(handleMcp(ctx,op)).rejects.toMatchObject({code:'forbidden'});expect(sent).toEqual([])
  })
})
