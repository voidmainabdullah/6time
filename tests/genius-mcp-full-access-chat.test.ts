import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest'
import {buildRegistry} from '#/server/genius/turn'
import {runTurn} from '#/genius/turn/runTurn'
import {ConfirmationAuthority} from '#/genius/turn/confirmation'
import {MemoryIdempotency} from '#/genius/turn/idempotency'
import {ROLE_PERMISSIONS,type WorkspacePermission} from '#/lib/crm/permissions'
import {clearMcpCache,mcpForAsk} from '#/server/genius/mcp'
import {ownerId} from '#/server/genius/composio'
import {turnWriteAuthority} from '#/genius/intelligence/authority'
import {scopedActionText} from '#/genius/intelligence/chatAction'
import {isDirectEmailSend} from '#/server/genius/recipientEnrichment'
import type {PendingApproval} from '#/genius/turn/contracts'
import type {CrmCtx} from '#/server/crm/context'

/** Actual text router, crm.ask, Composio session discovery, model declarations, signed
 * preview and dispatch. Only model inference, provider HTTP and memory are synthetic. */
const model=vi.hoisted(()=>vi.fn())
vi.mock('#/server/ai/gemini',async orig=>({...await orig<typeof import('#/server/ai/gemini')>(),callModel:(_a:unknown,m:unknown,_f:unknown,o:{functions:{name:string;description:string}[]})=>model(m,o.functions)}))
vi.mock('#/server/ai/pipeline',async orig=>({...await orig<typeof import('#/server/ai/pipeline')>(),planTurn:async()=>({off:true,cached:null,memoryBlock:''}),afterTurn:()=>{}}))
const C={
 notion:{read:'NOTION_RETRIEVE_PAGE',write:'NOTION_APPEND_BLOCK_CHILDREN',args:{id:'p1',text:'Launch check'}},
 slack:{read:'SLACK_LIST_CHANNELS',write:'SLACK_SEND_MESSAGE',args:{id:'c1',text:'Launch check'}},
 hubspot:{read:'HUBSPOT_GET_DEAL',write:'HUBSPOT_UPDATE_DEAL',args:{id:'d1',text:'won'}},
 salesforce:{read:'SALESFORCE_GET_OPPORTUNITY',write:'SALESFORCE_UPDATE_RECORD',args:{id:'o1',text:'won'}},
 resend:{read:'RESEND_GET_EMAIL',write:'RESEND_UPDATE_CONTACT',args:{id:'d1',text:'Welcome'}},
 gmail:{read:'GMAIL_GET_MESSAGE',write:'GMAIL_CREATE_EMAIL_DRAFT',args:{id:'d1',text:'Welcome'}},
}
type App=keyof typeof C
let permissions:readonly WorkspacePermission[],active:App,account:string,syntheticOwner:string,dispatches:{name:string;args:unknown;account:string}[],claimed:Set<string>,u=0
let ctx:CrmCtx
let batchMode:'complete'|'partial'|'mismatch'|'error'='complete'
const ws='mcp_qa'
const catalog=()=>[{name:C[active].read,description:'Read the selected object',annotations:{readOnlyHint:true},inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id']}},{name:C[active].write,description:'Prepare the requested change',annotations:{readOnlyHint:false},inputSchema:{type:'object',properties:{id:{type:'string'},text:{type:'string'}},required:['id','text'],additionalProperties:false}},...(active==='hubspot'?[{name:'HUBSPOT_CREATE_PROPERTY_FOR_SPECIFIED_OBJECT_TYPE',description:'Create a new custom contact property for an object type',annotations:{readOnlyHint:false},inputSchema:{type:'object',properties:{object_type:{type:'string'},name:{type:'string'},label:{type:'string'},type:{type:'string'}},required:['object_type','name','label','type']}},{name:'HUBSPOT_CREATE_CONTACTS',description:'Batch create contacts',annotations:{readOnlyHint:false},inputSchema:{type:'object',properties:{inputs:{type:'array',items:{type:'object',properties:{email:{type:'string'},firstname:{type:'string'}},required:['email','firstname']}}},required:['inputs']}}]:[]),...(active==='resend'?[{name:'RESEND_SEND_EMAIL',description:'Send an email to recipients',annotations:{readOnlyHint:false},inputSchema:{type:'object',properties:{to:{type:'array',items:{type:'string'}},subject:{type:'string'},text:{type:'string'},from:{type:'string'}},required:['to','subject','text','from']}}]:[]),...(active==='gmail'?[{name:'GMAIL_SEND_EMAIL',description:'Send email directly',annotations:{readOnlyHint:false},inputSchema:{type:'object',properties:{to:{type:'string'},subject:{type:'string'},body:{type:'string'}},required:['to','subject','body'],additionalProperties:false}},{name:'GMAIL_MOVE_TO_TRASH',description:'Move a named email to trash',annotations:{readOnlyHint:false},inputSchema:{type:'object',properties:{message_id:{type:'string'}},required:['message_id']}}]:[])]
const rpc=(id:unknown,result:unknown)=>Response.json({jsonrpc:'2.0',id,result})
const fake:typeof fetch=async(input,init)=>{
 const url=String(input),b=init?.body?JSON.parse(String(init.body)):{}
 if(url.includes('genius_mcp_receipts')){
  if(init?.method==='POST'){
   if(claimed.has(b.approval_digest))return Response.json({code:'23505',message:'Duplicate receipt'},{status:409})
   claimed.add(b.approval_digest);return new Response(null,{status:201})
  }
  return Response.json({approval_digest:[...claimed].at(-1),state:b.state})
 }
 if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:syntheticOwner,id:account,status:'ACTIVE',toolkit:{slug:active}},{user_id:'another_user',id:'ca_wrong',status:'ACTIVE',toolkit:{slug:active}}]})
 if(url.endsWith('/session')){expect(b.connected_accounts).toEqual({[active]:[account]});expect(b.preload).toEqual({tools:'all'});return Response.json({session_id:'trs_fixture',mcp:{url:'https://mcp.composio.dev/'+account}})}
 if(b.method==='initialize')return rpc(b.id,{})
 if(b.method==='notifications/initialized')return new Response(null,{status:202})
 if(b.method==='tools/list')return rpc(b.id,{tools:catalog()})
 if(b.method==='tools/call'){
  dispatches.push({name:b.params.name,args:b.params.arguments,account:url.split('/').at(-1)!})
  if(b.params.name==='HUBSPOT_CREATE_CONTACTS'){
    const rows=b.params.arguments.inputs as {email:string}[]
    const results=(batchMode==='partial'?rows.slice(0,1):rows).map((row,i)=>({id:'contact_'+i,properties:{email:batchMode==='mismatch'&&i===0?'wrong@company.com':row.email}}))
    return rpc(b.id,{content:[{type:'text',text:'Provider response for contact batch'}],structuredContent:{successful:true,data:{status:'COMPLETE',results,...(batchMode==='error'?{numErrors:1}: {})}}})
  }
  return rpc(b.id,{structuredContent:{successful:true,data:{id:'result_42'}},content:[]})
 }
 throw Error('Unexpected synthetic request '+url)
}
beforeEach(async()=>{
 permissions=ROLE_PERMISSIONS.owner;active='notion';account='ca_own';dispatches=[];claimed=new Set();batchMode='complete'
 ctx={userId:'qa_'+(++u),config:{supabaseUrl:'https://fixture.example.org',serviceRoleKey:'synthetic-only',ai:{apiKey:'fixture',model:'fixture'}},repo:{listWorkspaces:async()=>[{id:ws,permissions}],snapshot:async()=>({modules:[]})}} as unknown as CrmCtx
 syntheticOwner=await ownerId(ctx,ws)
 vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS','*');vi.stubGlobal('fetch',fake);clearMcpCache();model.mockReset()
})
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();clearMcpCache()})
function fixture(){
 const store=new MemoryIdempotency(),confirm=new ConfirmationAuthority({secret:'synthetic-confirmation-key-01234567890',store})
 const registry=buildRegistry({ctx,workspaceId:ws,snapshot:{modules:[]},confirm})
 const deps={registry,principal:{kind:'user' as const,id:ctx.userId,permissions:[...permissions]},confirm,idempotency:store}
 const chat=(text:string,discussOnly=false,history:string[]=[])=>runTurn({surface:'chat',workspaceId:ws,input:{type:'text',text,history,discussOnly,fullAccess:!discussOnly}},deps)
 const apply=(card:PendingApproval,args=card.args)=>runTurn({surface:'chat',workspaceId:ws,input:{type:'capability',capability:'mcp.call',args:{...args,confirmation:card.token}}},deps)
 return {chat,apply}
}
function callTool(tool:string,args:Record<string,unknown>,functions:{name:string}[]){
 const fn=functions.find(f=>f.name.endsWith(tool))
 expect(fn,tool).toBeDefined()
 return {name:fn!.name,arguments:JSON.stringify(args)}
}
const cards=(r:Awaited<ReturnType<ReturnType<typeof fixture>['chat']>>)=>(r.output as {approvals:PendingApproval[]}).approvals
describe('connected-app commands in real chat',()=>{
 it.each([
  ['notion','@notion append a paragraph to page p1'],
  ['notion','append a paragraph to page p1 in Notion'],
  ['hubspot','@hubspot update deal d1 to won'],
  ['salesforce','@salesforce update opportunity o1 to won'],
  ['slack','@slack post a message to channel c1'],
  ['gmail','@gmail create a draft email, subject Welcome'],
 ] as const)('prepares and dispatches an exact approved %s write for %s',async(app,text)=>{
  active=app
  const {chat,apply}=fixture()
  model.mockImplementation(async(_m,functions)=>({content:'',toolCalls:[callTool(C[app].write,C[app].args,functions)]}))
  const first=await chat(text)
  expect(first.capability).toBe('crm.ask')
  const approvals=cards(first)
  expect(approvals).toHaveLength(1)
  expect(approvals[0]).toMatchObject({capability:'mcp.call',args:{tool:C[app].write,arguments:C[app].args}})
  expect(dispatches).toEqual([])
  expect((await apply(approvals[0])).output).toMatchObject({ok:true,write:true})
  expect(dispatches).toEqual([{name:C[app].write,args:C[app].args,account:'ca_own'}])
  await expect(apply(approvals[0])).rejects.toBeDefined()
  expect(dispatches).toHaveLength(1)
 })
 it('allows a new direct Gmail send without weakening exact recipient binding',async()=>{
  active='gmail';const {chat,apply}=fixture()
  const args={to:'person@company.com',subject:'Welcome',body:'Hello.'}
  model.mockImplementation(async(_m,functions)=>({content:'',toolCalls:[callTool('GMAIL_SEND_EMAIL',args,functions)]}))
  const a=cards(await chat('@gmail send an email to person@company.com'))
  expect(a).toHaveLength(1);expect(dispatches).toHaveLength(0)
  expect((await apply(a[0])).output).toMatchObject({ok:true})
  expect(dispatches[0]).toMatchObject({name:'GMAIL_SEND_EMAIL',args})
 })
 it('recovers from false read-only denial using exact discovery, then prepares signed Gmail send',async()=>{
  active='gmail';const {chat,apply}=fixture()
  let rounds=0
  const args={to:'person@company.com',subject:'Welcome',body:'Hello.'}
  model.mockImplementation(async(_m,functions)=>rounds++===0?{content:'I do not have a tool to send emails; I can only fetch messages.',toolCalls:[]}:{content:'',toolCalls:[callTool('GMAIL_SEND_EMAIL',args,functions)]})
  const a=cards(await chat('Send a welcome email to person@company.com via Gmail'))
  expect(rounds).toBe(2)
  expect(a).toHaveLength(1);expect(dispatches).toHaveLength(0)
  expect((await apply(a[0])).output).toMatchObject({ok:true})
  expect(dispatches[0]).toMatchObject({name:'GMAIL_SEND_EMAIL',args})
 })
 it('uses the earlier user-supplied addresses after a direct-send choice and standalone Gmail reply',async()=>{
  active='gmail';const {chat,apply}=fixture()
  const history=[
    'user: Add records to HubSpot contacts: a@company.com name A, b@company.com name B, c@company.com name C',
    'assistant: HubSpot did not confirm the batch.',
    'user: Get emails of A B C from HubSpot and send them welcome email via Gmail',
    'assistant: Could not find records. Would you like to send the email directly to a@company.com, b@company.com, c@company.com? Nothing was changed.',
    'user: send email directly',
    'assistant: I could not find a connected-app tool that can do that. Nothing was changed.'
  ]
  const args={to:'a@company.com, b@company.com, c@company.com',subject:'Welcome',body:'Welcome to our team.'}
  model.mockImplementation(async(m,functions)=>{
    expect(JSON.stringify(m)).toContain('a@company.com, b@company.com, c@company.com')
    return {content:'',toolCalls:[callTool('GMAIL_SEND_EMAIL',args,functions)]}
  })
  const a=cards(await chat('Gmail',false,history))
  expect(a).toHaveLength(1)
  expect(a[0].args).toMatchObject({tool:'GMAIL_SEND_EMAIL',arguments:args})
  expect(dispatches).toHaveLength(0)
  expect((await apply(a[0])).output).toMatchObject({ok:true})
  expect(dispatches).toEqual([{name:'GMAIL_SEND_EMAIL',args,account:'ca_own'}])
 })
 it('allows a reviewed direct send to the exact explicit multi-address set via Resend or Gmail',async()=>{
  active='resend';const {chat,apply}=fixture()
  const args={to:['a@company.com','b@company.com','c@company.com'],subject:'Welcome',text:'Hello.',from:'sales@sender.com'}
  model.mockImplementation(async(_m,functions)=>({content:'',toolCalls:[callTool('RESEND_SEND_EMAIL',args,functions)]}))
  const a=cards(await chat('@resend send a welcome email to a@company.com, b@company.com, c@company.com'))
  expect(a).toHaveLength(1);expect(dispatches).toHaveLength(0)
  expect((await apply(a[0])).output).toMatchObject({ok:true})
  expect(dispatches[0]).toMatchObject({name:'RESEND_SEND_EMAIL',args})
 })
 it('shows the actually missing direct email recipient instead of pretending Gmail is read-only',async()=>{
  active='gmail';const {chat}=fixture()
  const r=await chat('@gmail send email directly')
  expect(r.output).toMatchObject({approvals:[],clarification:{question:expect.stringMatching(/Who should receive/),recipientRequest:'@gmail send email directly'}})
  expect(dispatches).toHaveLength(0)
 })
 it('preserves the effective request when the model asks for missing email content',async()=>{
  active='gmail';const {chat}=fixture()
  model.mockResolvedValue({content:'What subject and body should I use for this email?',toolCalls:[]})
  const r=await chat('@gmail send an email to person@company.com')
  expect(r.output).toMatchObject({approvals:[],clarification:{question:expect.stringMatching(/subject and body/),recipientRequest:'@gmail send an email to person@company.com'}})
 })
 it('resolves a named HubSpot field operation to the actual provider property tool, never native builder',async()=>{
  active='hubspot';const {chat}=fixture()
  const args={object_type:'contacts',name:'custom_email',label:'Custom email',type:'string'}
  model.mockImplementation(async(_m,functions)=>({content:'',toolCalls:[callTool('HUBSPOT_CREATE_PROPERTY_FOR_SPECIFIED_OBJECT_TYPE',args,functions)]}))
  const result=await chat('Create a custom email field in HubSpot contacts')
  expect(result.capability).toBe('crm.ask')
  expect(cards(result)).toMatchObject([{capability:'mcp.call',args:{tool:'HUBSPOT_CREATE_PROPERTY_FOR_SPECIFIED_OBJECT_TYPE',arguments:args}}])
  expect(dispatches).toHaveLength(0)
 })
 it('searching a previously exposed action returns the same callable ID, not a false empty inventory',async()=>{
  active='gmail'
  const m=await mcpForAsk(ctx,ws,{message:'Send a welcome email via Gmail',proposeWrites:true})
  const first=m!.tools.find(t=>t.tool==='GMAIL_SEND_EMAIL')
  expect(first?.write).toBe(true)
  expect((await m!.search!('send email')).some(t=>t.fn===first?.fn)).toBe(true)
  expect(m!.tools.filter(t=>t.tool==='GMAIL_SEND_EMAIL')).toHaveLength(1)
  expect(dispatches).toHaveLength(0)
 })
 it.each(['complete','partial','mismatch','error'] as const)('verifies all HubSpot batch contact results before reporting completion (%s)',async(mode)=>{
  active='hubspot';batchMode=mode;const {chat,apply}=fixture()
  const args={inputs:[{email:'a@company.com',firstname:'A'},{email:'b@company.com',firstname:'B'},{email:'c@company.com',firstname:'C'}]}
  model.mockImplementation(async(_m,functions)=>({content:'',toolCalls:[callTool('HUBSPOT_CREATE_CONTACTS',args,functions)]}))
  const a=cards(await chat('Add records to HubSpot contacts:\na@company.com name A\nb@company.com name B\nc@company.com name C'))
  expect(a).toHaveLength(1);expect(dispatches).toHaveLength(0)
  const r=await apply(a[0])
  expect(dispatches).toHaveLength(1)
  if(mode==='complete')expect(r.output).toMatchObject({ok:true,write:true})
  else expect(r.output).toMatchObject({ok:false,steps:[{status:'failed',unsure:true}],message:expect.stringContaining('Check Contacts before retrying')})
  await expect(apply(a[0])).rejects.toBeDefined()
  expect(dispatches).toHaveLength(1)
 })
 it('supports reviewed mailbox trash separately from direct recipient delivery',async()=>{
  active='gmail';const {chat,apply}=fixture()
  const args={message_id:'msg_1'}
  model.mockImplementation(async(_m,functions)=>({content:'',toolCalls:[callTool('GMAIL_MOVE_TO_TRASH',args,functions)]}))
  const a=cards(await chat('@gmail move email msg_1 to trash'))
  expect(a).toHaveLength(1);expect(a[0].preview.items[0].destructive).toBe(true);expect(dispatches).toHaveLength(0)
  expect((await apply(a[0])).output).toMatchObject({ok:true})
  expect(dispatches[0]).toMatchObject({name:'GMAIL_MOVE_TO_TRASH',args})
 })
 it('runs the provider read first when the model emits both read and proposed write in one response',async()=>{
  const {chat,apply}=fixture()
  let rounds=0
  model.mockImplementation(async(_m,functions)=>({content:'',toolCalls:rounds++===0?[callTool(C.notion.read,{id:'p1'},functions),callTool(C.notion.write,C.notion.args,functions)]:[callTool(C.notion.write,C.notion.args,functions)]}))
  const a=cards(await chat('@notion append a paragraph to page p1'))
  expect(a).toHaveLength(1);expect(dispatches.map(d=>d.name)).toEqual([C.notion.read])
  expect((await apply(a[0])).output).toMatchObject({ok:true})
  expect(dispatches.map(d=>d.name)).toEqual([C.notion.read,C.notion.write])
 })
 it.each([true,false])('withholds external write declarations for Read Only (%s) or denied role',async(readOnly)=>{
  if(!readOnly)permissions=ROLE_PERMISSIONS.member
  const {chat}=fixture()
  model.mockImplementation(async(_m,functions)=>{
   expect(functions.some((f:{name:string})=>f.name.endsWith(C.notion.write))).toBe(false)
   return {content:'No write prepared.',toolCalls:[]}
  })
  expect(cards(await chat('@notion append a paragraph to page p1',readOnly))).toEqual([])
  expect(dispatches).toEqual([])
 })
 it('rejects a modified approval, a changed account or a permission revoked since the preview',async()=>{
  const {chat,apply}=fixture()
  model.mockImplementation(async(_m,functions)=>({content:'',toolCalls:[callTool(C.notion.write,C.notion.args,functions)]}))
  const a=cards(await chat('@notion append a paragraph to page p1'))[0]
  expect(a).toBeDefined()
  await expect(apply(a,{...a.args,arguments:{id:'other',text:'changed'}})).rejects.toBeDefined()
  account='ca_reconnected'
  await expect(apply(a)).rejects.toBeDefined();expect(dispatches).toEqual([])
  account='ca_own';const b=cards(await chat('@notion append a paragraph to page p1'))[0]
  permissions=ROLE_PERMISSIONS.member
  await expect(apply(b)).rejects.toBeDefined();expect(dispatches).toEqual([])
 })
 it.each(['@slack do not post a message to channel c1','@notion how can I append a paragraph?','@notion if I append a block, what happens?','@slack my colleague said "post on Slack"'])('does not grant write authority for %s',text=>{
  expect(turnWriteAuthority(scopedActionText(text,['notion','slack']),{externalApp:true}).allowed).toBe(false)
 })
 it('mailbox operations use their own schemas, not direct-email recipient resolution',()=>{
  for(const x of ['@gmail create a draft email','@gmail reply to the email thread','@gmail move email msg_1 to trash','@gmail forward email msg_1','@gmail mark email msg_1 read'])expect(isDirectEmailSend(x),x).toBe(false)
  expect(isDirectEmailSend('@gmail send an email to Ali')).toBe(true)
 })
})
