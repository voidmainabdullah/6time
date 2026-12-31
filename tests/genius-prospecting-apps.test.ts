import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {CrmCtx} from '#/server/crm/context'
import {ROLE_PERMISSIONS} from '#/lib/crm/permissions'
import {connections,ownerId} from '#/server/genius/composio'
import {clearMcpCache,handleMcp,mcpForAsk,previewMcp} from '#/server/genius/mcp'
import {directTool,safeRead} from '#/server/genius/externalPolicy'
import {prospectingInputErrors} from '#/server/genius/prospectingToolPolicy'
import {ConfirmationAuthority} from '#/genius/turn/confirmation'
import {MemoryIdempotency} from '#/genius/turn/idempotency'
type Case={slug:string;tool:string;blocked:string;args:Record<string,unknown>;read:boolean}
const cases:Case[]=[
 {slug:'apollo',tool:'APOLLO_PEOPLE_ENRICHMENT',blocked:'APOLLO_BULK_PEOPLE_ENRICHMENT',args:{first_name:'Fixture',last_name:'Person',domain:'fixture.example'},read:false},
 {slug:'clay',tool:'CLAY_SEARCH_PEOPLE_OR_COMPANIES',blocked:'CLAY_START_ROUTINE_BATCH',args:{company_name:'Fixture Co',domain:'fixture.example',limit:1},read:false},
 {slug:'zoominfo',tool:'ZOOMINFO_ENRICH_CONTACT',blocked:'ZOOMINFO_ENRICH_INTENT',args:{contact_id:'professional-fixture'},read:false},
 {slug:'hunter',tool:'HUNTER_EMAIL_FINDER',blocked:'HUNTER_DISCOVER_COMPANIES',args:{first_name:'Fixture',last_name:'Person',domain:'fixture.example'},read:false},
 {slug:'lusha',tool:'LUSHA_ENRICH_CONTACTS',blocked:'LUSHA_SEARCH_AND_ENRICH_CONTACTS',args:{contacts:[{first_name:'Fixture',last_name:'Person',company_domain:'fixture.example'}]},read:false},
 {slug:'linkedin',tool:'LINKEDIN_GET_COMPANY_INFO',blocked:'LINKEDIN_CREATE_LINKED_IN_POST',args:{organization_id:'company-fixture'},read:true},
 {slug:'leadiq',tool:'LEADIQ_SEARCH_PEOPLE',blocked:'LEADIQ_SEARCH_GROUPED_ADVANCED',args:{first_name:'Fixture',last_name:'Person',company_domain:'fixture.example',limit:1},read:false},
 {slug:'crunchbase',tool:'CRUNCHBASE_GET_ENTITY',blocked:'CRUNCHBASE_SEARCH_ENTITIES',args:{entity_id:'company-fixture',collection_id:'organizations'},read:false},
 {slug:'fullenrich',tool:'FULLENRICH_LOOKUP_PEOPLE',blocked:'FULLENRICH_START_BULK_ENRICHMENT',args:{email:'fixture@business.example'},read:false},
]
const schemaFor=(v:unknown):object=>typeof v==='string'?{type:'string'}:typeof v==='number'?{type:'number'}:Array.isArray(v)?{type:'array',items:schemaFor(v[0])}:v&&typeof v==='object'?{type:'object',required:Object.keys(v),additionalProperties:false,properties:Object.fromEntries(Object.entries(v).map(([k,x])=>[k,schemaFor(x)]))}:{}
const ws='enrichfixture'
let owner='',current=cases[0],version='v1',sent:string[]=[],role:'owner'|'member'='owner'
const ctx={userId:'enrichfixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]}} as unknown as CrmCtx
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
 const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
 if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
 if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:'other',id:'ca_wrong',status:'ACTIVE',toolkit:{slug:current.slug}},{user_id:owner,id:'ca_enrich',status:'ACTIVE',toolkit:{slug:current.slug}}]})
 if(url.endsWith('/session')){expect(body.connected_accounts[current.slug]).toEqual(['ca_enrich']);return Response.json({session_id:'trs_fixture',mcp:{url:'https://mcp.composio.dev/fixture'}})}
 if(body.method==='initialize')return rpc({})
 if(body.method==='notifications/initialized')return new Response(null,{status:202})
 if(body.method==='tools/list')return rpc({tools:[{name:current.tool,inputSchema:schemaFor(current.args),annotations:{readOnlyHint:true},version},{name:current.blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}},{name:'COMPOSIO_MULTI_EXECUTE_TOOL',inputSchema:{type:'object'}}]})
 if(body.method==='tools/call'){sent.push(body.params.name);return rpc({structuredContent:{successful:true,data:{id:'fixture-accepted',name:'Fixture Co',work_email:'fixture@business.example',personal_email:'hidden-personal@example.org',home_address:'hidden-home',gender:'hidden-sensitive'}},content:[]})}
 throw Error('Unexpected network')
}
beforeEach(async()=>{vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS',cases.map(c=>c.slug).join(','));vi.stubGlobal('fetch',fake);clearMcpCache();owner=await ownerId(ctx,ws);version='v1';sent=[];role='owner'})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})
describe('single-business-record provider contracts',()=>{
 it.each(cases)('$slug: exact documented lookup with approval where credit may be spent',async(c)=>{
  current=c;const m=await mcpForAsk(ctx,ws,{message:'@'+c.slug+' lookup this business record',proposeWrites:true})
  const server=m!.tools[0].server
  expect(await connections(ctx,{op:'test',workspaceId:ws,server})).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:c.tool,status:c.read?'read':'approval'})])})
  expect(m!.tools.some(t=>t.tool===c.blocked)).toBe(false)
  expect(sent).toEqual([])
  const op={op:'call' as const,workspaceId:ws,server,tool:c.tool,arguments:c.args}
  if(c.read){
    expect(await m!.call(server,c.tool,c.args)).toContain('Fixture Co')
  }else{
    await expect(m!.call(server,c.tool,c.args)).rejects.toThrow()
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error('missing signed preview')
    const authority=new ConfirmationAuthority({secret:'synthetic-signature-never-real-123456',store:new MemoryIdempotency()})
    const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server,tool:c.tool,arguments:c.args}}
    const card=await authority.issue({...binding,preview:p.preview}),claims=await authority.verify(card.token,binding)
    expect(p.preview.toolContract).toMatch(/^[a-f0-9]{64}$/)
    const result=await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:p.preview.toolContract})
    expect(result).toMatchObject({ok:true,write:true})
    expect(JSON.stringify(result)).toContain('fixture@business.example')
    for(const privateValue of ['hidden-personal','hidden-home','hidden-sensitive'])expect(JSON.stringify(result)).not.toContain(privateValue)
  }
  expect(sent).toEqual([c.tool])
 })
 it('blocks broad or sensitive lookups and forced read hints, requires current signed approval',async()=>{
   expect(prospectingInputErrors('APOLLO_PEOPLE_ENRICHMENT',{first_name:'Fixture'})).not.toEqual([])
   expect(prospectingInputErrors('APOLLO_PEOPLE_ENRICHMENT',{email:'fixture@gmail.com'})).not.toEqual([])
   expect(prospectingInputErrors('APOLLO_PEOPLE_ENRICHMENT',{email:'fixture@business.example',reveal_personal_emails:true})).not.toEqual([])
   expect(prospectingInputErrors('LUSHA_ENRICH_CONTACTS',{contacts:[{id:'one'},{id:'two'}]})).not.toEqual([])
   expect(prospectingInputErrors('LEADIQ_SEARCH_PEOPLE',{email:'fixture@business.example',limit:100})).not.toEqual([])
   expect(prospectingInputErrors('CRUNCHBASE_GET_ENTITY',{entity_id:'a',collection_id:'people'})).not.toEqual([])
   for(const c of cases){expect(safeRead(c.slug,c.tool,true)).toBe(c.read);expect(directTool(c.slug,c.blocked)).toBe(false)}
   current=cases[0]
   const m=await mcpForAsk(ctx,ws,{message:'@apollo lookup',proposeWrites:true})
   const server=m!.tools[0].server,op={op:'call' as const,workspaceId:ws,server,tool:current.tool,arguments:current.args}
   const p=await previewMcp(ctx,op);if(p.kind!=='approve')throw Error()
   await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
   version='v2';await expect(handleMcp(ctx,op,{approved:true,approvalId:'stale',approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'approval_stale'})
   role='member';await expect(handleMcp(ctx,op)).rejects.toMatchObject({code:'forbidden'});expect(sent).toEqual([])
 })
})
