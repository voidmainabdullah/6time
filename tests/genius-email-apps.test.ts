import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { connections, ownerId } from '#/server/genius/composio'
import { clearMcpCache, handleMcp, mcpForAsk, previewMcp } from '#/server/genius/mcp'
import { directTool, safeRead } from '#/server/genius/externalPolicy'
import { mailToolErrors,mailModelSchema } from '#/server/genius/mailToolSchema'
import { integrationNames, stickyApps } from '#/genius/integrations'
import { parseApproval } from '#/genius/service/approvals'
import { ConfirmationAuthority, previewHash } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'

const cases = [
  ['gmail','GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID','GMAIL_SEND_EMAIL','GMAIL_DELETE_MESSAGE'],
  ['outlook','OUTLOOK_QUERY_EMAILS','OUTLOOK_SEND_EMAIL','OUTLOOK_PERMANENT_DELETE_MESSAGE'],
  ['googlecontacts','GOOGLECONTACTS_GET_BATCH_PEOPLE','GOOGLECONTACTS_CREATE_CONTACT','GOOGLECONTACTS_BATCH_CREATE_CONTACTS'],
  ['zoho_mail','ZOHO_MAIL_MESSAGES_LIST_EMAILS','ZOHO_MAIL_MESSAGES_SEND_EMAIL','ZOHO_MAIL_MESSAGES_DELETE_EMAIL'],
  ['front','FRONT_LIST_CONVERSATION_MESSAGES','FRONT_REPLY_TO_CONVERSATION','FRONT_DELETE_CONVERSATION'],
] as const
const ws='mailtest'
let owner='', slug='', readName='', writeName='', blocked='', role:'owner'|'member'='owner', version='v1', dispatched:string[]=[]
let fail=false
const writeSchema={
  type:'object', required:['message'], additionalProperties:false,
  properties:{message:{$ref:'#/$defs/Message'}},
  $defs:{Message:{type:'object',required:['body','recipients'],additionalProperties:false,properties:{
    body:{type:'string',minLength:1}, recipients:{type:'array',minItems:1,items:{type:'object',required:['email'],additionalProperties:false,properties:{email:{type:'string',format:'email'}}}},
  }}},
}
const valid={message:{body:'Fixture only',recipients:[{email:'fixture@example.com'}]}}
const ctx={
  userId:'mailtest-user', config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'test-only'},
  repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]},
} as unknown as CrmCtx
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
  const url=String(input)
  const body=init?.body?JSON.parse(String(init.body)):{}
  if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
  if(url.includes('connected_accounts?'))return Response.json({items:[
    {user_id:'another',id:'ca_wrong',status:'ACTIVE',toolkit:{slug}},
    {user_id:owner,id:'ca_own',status:'ACTIVE',toolkit:{slug}},
  ]})
  if(url.endsWith('/session')){
    expect(body.connected_accounts[slug]).toEqual(['ca_own'])
    expect(body.instant).toBe(false)
    return Response.json({session_id:'trs_test',mcp:{url:'https://mcp.composio.dev/test'}})
  }
  if(body.method==='initialize')return rpc({})
  if(body.method==='notifications/initialized')return new Response(null,{status:202})
  if(body.method==='tools/list')return rpc({tools:[
    {name:readName,inputSchema:{type:'object',properties:{query:{type:'string'}}}},
    {name:writeName,version,inputSchema:writeSchema},
    {name:blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}},
    {name:'COMPOSIO_MULTI_EXECUTE_TOOL',inputSchema:{type:'object'}},
  ]})
  if(body.method==='tools/call'){
    dispatched.push(body.params.name)
    return rpc({structuredContent:fail?{data:{successful:false,error:'403 insufficient scope raw-secret'}}:{successful:true,data:{receipt:'fixture-id'}},content:[]})
  }
  throw new Error('Unexpected network call')
}
beforeEach(async()=>{
  vi.stubEnv('COMPOSIO_API_KEY','unit-only');vi.stubEnv('COMPOSIO_TOOLKITS','gmail,outlook,googlecontacts,zoho_mail,front')
  vi.stubGlobal('fetch',fake); clearMcpCache()
  role='owner';version='v1';dispatched=[];fail=false
  owner=await ownerId(ctx,ws)
})
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();clearMcpCache()})

describe('five private email/contact app capabilities in requested order',()=>{
  it.each(cases)('%s: discovery, read, validated approved write and receipt',async(app,read,write,denied)=>{
    slug=app;readName=read;writeName=write;blocked=denied
    const m=await mcpForAsk(ctx,ws,{message:`@${app} use messages or contacts`,proposeWrites:true})
    const s=m!.tools[0].server
    const tested=await connections(ctx,{op:'test',workspaceId:ws,slug:app,server:s})
    expect(tested).toMatchObject({tools:expect.arrayContaining([{name:read,read:true,status:'read'},{name:write,read:false,status:'approval'}])})
    expect(JSON.stringify(tested)).not.toContain(denied)
    expect(dispatched).toEqual([])
    expect(await m!.call(s,read,{})).toContain('fixture-id')
    expect(dispatched).toEqual([read])
    const op={op:'call' as const,workspaceId:ws,server:s,tool:write,arguments:valid}
    await expect(handleMcp(ctx,{...op,arguments:{message:{recipients:[{email:'bad'}]}}})).rejects.toMatchObject({code:'needs_clarification'})
    const approval=await previewMcp(ctx,op)
    expect(approval.kind).toBe('approve')
    if(approval.kind!=='approve')throw Error('approval missing')
    expect(approval.preview.toolContract).toMatch(/^[a-f0-9]{64}$/)
    const authority=new ConfirmationAuthority({secret:'unit-test-signing-secret-long-enough',store:new MemoryIdempotency()})
    const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server:s,tool:write,arguments:valid}}
    const card=await authority.issue({...binding,preview:approval.preview})
    expect(parseApproval(card)?.preview.toolContract).toBe(approval.preview.toolContract)
    const claims=await authority.verify(card.token,binding)
    expect(claims.preview).toBe(previewHash(approval.preview))
    expect(dispatched).toEqual([read])
    expect(await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:approval.preview.toolContract})).toMatchObject({ok:true,write:true})
    expect(dispatched).toEqual([read,write])
  })
  it('does not downgrade permission gates, or reuse approval when a provider schema version changes',async()=>{
    [slug,readName,writeName,blocked]=cases[0]
    const m=await mcpForAsk(ctx,ws,{message:'@gmail send a message',proposeWrites:true})
    const s=m!.tools[0].server,op={op:'call' as const,workspaceId:ws,server:s,tool:writeName,arguments:valid}
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error()
    await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
    version='v2'
    await expect(handleMcp(ctx,op,{approved:true,approvalId:'once',approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'approval_stale'})
    role='member'
    expect(await connections(ctx,{op:'test',workspaceId:ws,server:s})).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:writeName,status:'restricted'})])})
    expect((await mcpForAsk(ctx,ws,{message:'@gmail send a message',proposeWrites:true}))!.tools.every(t=>!t.write)).toBe(true)
    await expect(handleMcp(ctx,op)).rejects.toMatchObject({code:'forbidden'})
    expect(dispatched).toEqual([])
  })
  it('reports nested provider failure without exposing provider body',async()=>{
    [slug,readName,writeName,blocked]=cases[1]
    const m=await mcpForAsk(ctx,ws,{message:'@outlook send',proposeWrites:true})
    const s=m!.tools[0].server,op={op:'call' as const,workspaceId:ws,server:s,tool:writeName,arguments:valid}
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error()
    fail=true
    const r=await handleMcp(ctx,op,{approved:true,approvalId:'unit-failure',approvedContract:p.preview.toolContract})
    expect(r).toMatchObject({ok:false,isError:true})
    expect(JSON.stringify(r)).not.toContain('raw-secret')
    expect(dispatched).toEqual([writeName])
  })
  it('accepts only documented benign batch reads; denies destructive/credential actions or contradictory hints',()=>{
    expect(directTool('googlecontacts','GOOGLECONTACTS_BATCH_GET_CONTACT_GROUPS')).toBe(true)
    expect(safeRead('googlecontacts','GOOGLECONTACTS_GET_BATCH_PEOPLE')).toBe(true)
    expect(safeRead('gmail','GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',false)).toBe(false)
    expect(safeRead('outlook','OUTLOOK_SEND_EMAIL',true)).toBe(false)
    expect(directTool('gmail','GMAIL_BATCH_DELETE_MESSAGES')).toBe(false)
    expect(directTool('front','FRONT_GET_API_KEY')).toBe(false)
  })
  it('checks nested required, enum, types, local references, extras and bounded arrays',()=>{
    expect(mailToolErrors(writeSchema,valid)).toEqual([])
    expect(mailModelSchema(writeSchema)).toMatchObject({properties:{message:{type:'object',required:['body','recipients']}}})
    expect(mailModelSchema({$ref:'https://outside.example/schema'})).toBeUndefined()
    expect(mailToolErrors(writeSchema,{message:{body:'',recipients:[{email:'bad',extra:true}]}}).join(' ')).toMatch(/too short.*invalid email.*unknown field/)
    expect(mailToolErrors({type:'object',properties:{x:{enum:['a','b']}}},{x:'c'})).toContain('arguments.x: choose an allowed value')
    expect(mailToolErrors({$ref:'https://outside.example/schema'},{})).toContain('arguments: unsupported schema reference')
    expect(mailToolErrors({type:'array',items:{type:'number'}},Array.from({length:501},()=>0))).toContain('arguments: too many items for one tool call')
  })
  it('routes a new named email account rather than sticking to old @gmail',()=>{
    expect(integrationNames('show me Front inbox messages')).toEqual(['front'])
    expect(integrationNames('read Zoho Mail')).toEqual(['zoho_mail'])
    expect(integrationNames('show Google Contacts')).toEqual(['googlecontacts'])
    expect(stickyApps('read Outlook messages',['user: @gmail read emails'])).toBe('read Outlook messages')
  })
})
