import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {CrmCtx} from '#/server/crm/context'
import {ROLE_PERMISSIONS} from '#/lib/crm/permissions'
import {connections,ownerId} from '#/server/genius/composio'
import {clearMcpCache,handleMcp,mcpForAsk,previewMcp} from '#/server/genius/mcp'
import {directTool,safeRead} from '#/server/genius/externalPolicy'
import {QUALITY_TOOLKITS,qualityInputErrors} from '#/server/genius/qualityToolPolicy'
import {LEGAL_TOOLKITS,legalInputErrors,identityCheckStatusResult} from '#/server/genius/legalToolPolicy'
import {ConfirmationAuthority} from '#/genius/turn/confirmation'
import {MemoryIdempotency} from '#/genius/turn/idempotency'
const cases=[
 {app:'zerobounce',tool:'ZEROBOUNCE_VALIDATE_EMAIL',args:{email:'fixture@example.org'},approved:true,blocked:'ZEROBOUNCE_BATCH_VALIDATE_EMAILS'},
 {app:'kickbox',tool:'KICKBOX_SINGLE_VERIFICATION_API',args:{email:'fixture@example.org'},approved:true,blocked:'KICKBOX_UNKNOWN_TOOL'},
 {app:'dropcontact',tool:'DROPCONTACT_ENRICH_CONTACTS',args:{data:[{first_name:'Fixture',last_name:'Tester',company:'Synthetic Company'}]},approved:true,blocked:'DROPCONTACT_CREATE_WEBHOOK_SUBSCRIPTION'},
 {app:'google_address_validation',tool:'GOOGLE_ADDRESS_VALIDATION_VALIDATE_ADDRESS',args:{address:{addressLines:['1 Synthetic Street'],regionCode:'US',locality:'Test',postalCode:'12345',administrativeArea:'NY'}},approved:true,blocked:'GOOGLE_ADDRESS_VALIDATION_PROVIDE_VALIDATION_FEEDBACK'},
 {app:'realphonevalidation',tool:'REALPHONEVALIDATION_VALIDATE_PHONE_TURBO_V3',args:{phone:'5555550123',output:'json'},approved:true,blocked:'REALPHONEVALIDATION_CHECK_FRAUD'},
 {app:'enigma',tool:'ENIGMA_KYB_VERIFICATION',args:{name:'Synthetic Company',address:{street_address1:'1 Synthetic Street',city:'Test',state:'NY',postal_code:'12345'}},approved:true,blocked:'ENIGMA_SEARCH_GRAPH_QL'},
 {app:'conveyor',tool:'CONVEYOR_GET_AUTHORIZATION_REQUEST',args:{authorization_request_id:'fixture-request'},approved:false,blocked:'CONVEYOR_PATCH_AUTHORIZATION'},
 {app:'_21risk',tool:'_21RISK_GET_COMPLIANCE',args:{top:10},approved:false,blocked:'_21RISK_UNKNOWN_TOOL'},
 {app:'identitycheck',tool:'IDENTITYCHECK_RETRIEVE_ONBOARDING_STATUS',args:{uid:'synthetic-uid'},approved:true,blocked:'IDENTITYCHECK_GET_DOCUMENT_CONTENT'},
] as const
const ws='qualityfixture';let seq=0,owner='',c:(typeof cases)[number]=cases[0],sent:string[]=[],role:'owner'|'member'='owner'
const ctx={userId:'qualityfixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]}} as unknown as CrmCtx
const schema=(args:object):unknown=>({type:'object',required:Object.keys(args),additionalProperties:false,properties:Object.fromEntries(Object.entries(args).map(([k,v])=>[k,Array.isArray(v)?{type:'array',items:{type:'object',additionalProperties:true}}:v&&typeof v==='object'?{type:'object',additionalProperties:true}:{type:typeof v==='number'?'integer':typeof v}]))})
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
 const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
 if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
 if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:'other',id:'ca_wrong',status:'ACTIVE',toolkit:{slug:c.app}},{user_id:owner,id:'ca_quality',status:'ACTIVE',toolkit:{slug:c.app}}]})
 if(url.endsWith('/session')){expect(body.connected_accounts[c.app]).toEqual(['ca_quality']);return Response.json({session_id:'trs_test',mcp:{url:'https://mcp.composio.dev/fixture'}})}
 if(body.method==='initialize')return rpc({})
 if(body.method==='notifications/initialized')return new Response(null,{status:202})
 if(body.method==='tools/list')return rpc({tools:[{name:c.tool,inputSchema:schema(c.args),annotations:{readOnlyHint:true}},{name:c.blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]})
 if(body.method==='tools/call'){sent.push(body.params.name);return rpc({structuredContent:{successful:true,data:{id:'fixture-result',status:'pending',...(c.app==='identitycheck'?{cis:{name:'Sensitive Person',passport:'SECRET'},analysis:'PRIVATE ANALYSIS'}:{})}},content:[]})}
 throw Error('Unexpected network')
}
beforeEach(async()=>{vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS',cases.map(x=>x.app).join(','));vi.stubGlobal('fetch',fake);clearMcpCache();ctx.userId='qualityfixture_'+(++seq);owner=await ownerId(ctx,ws);sent=[];role='owner'})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})
describe('data quality and compliance exact verified providers',()=>{
 it.each(cases)('$app: scoped provider result and approval where disclosure/billing may occur',async fixture=>{
  c=fixture;const validate=QUALITY_TOOLKITS.has(c.app)?qualityInputErrors:legalInputErrors
  expect(validate(c.tool,c.args)).toEqual([])
  expect(directTool(c.app,c.tool)).toBe(true);expect(directTool(c.app,c.blocked)).toBe(false)
  expect(safeRead(c.app,c.tool,true)).toBe(!c.approved)
  const m=await mcpForAsk(ctx,ws,{message:'@'+c.app+' check data',proposeWrites:true});expect(m).toBeTruthy()
  const server=m!.tools[0].server,found=await connections(ctx,{op:'test',workspaceId:ws,server})
  expect(found).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:c.tool,status:c.approved?'approval':'read'})])})
  expect(JSON.stringify(found)).not.toContain(c.blocked);expect(sent).toEqual([])
  const op={op:'call' as const,workspaceId:ws,server,tool:c.tool,arguments:c.args}
  if(!c.approved){expect(await m!.call(server,c.tool,c.args)).toContain('pending');expect(sent).toEqual([c.tool]);return}
  await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
  const p=await previewMcp(ctx,op);if(p.kind!=='approve')throw Error('missing signed review')
  const authority=new ConfirmationAuthority({secret:'synthetic-signature-never-real-123456',store:new MemoryIdempotency()})
  const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server,tool:c.tool,arguments:c.args}}
  const card=await authority.issue({...binding,preview:p.preview}),claims=await authority.verify(card.token,binding)
  expect(sent).toEqual([])
  expect(await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:p.preview.toolContract})).toMatchObject({ok:true,write:true});expect(sent).toEqual([c.tool])
 })
 it('identity status output is allowlisted, not raw onboarding data',()=>{
  const result=identityCheckStatusResult(JSON.stringify({successful:true,data:{status:'completed',completed_at:'2026-12-30T00:00:00Z',cis:{name:'Sensitive Person'},analysis:'secret',result:{status:'sensitive narrative'}}}))
  expect(JSON.parse(result)).toMatchObject({provider:'IdentityCheck',statusOnly:true,status:'completed',completedat:'2026-12-30T00:00:00Z'})
  expect(result).not.toMatch(/Sensitive|secret|narrative|cis/)
  expect(JSON.parse(identityCheckStatusResult('unstructured confidential')).status).toBe('unknown')
 })
 it('denies bulk, token injection, private ID scraping, human screening, arbitrary expressions and unsupported provider operations',()=>{
  expect(QUALITY_TOOLKITS.size).toBe(5);expect(LEGAL_TOOLKITS.size).toBe(4)
  const q=[
   ['ZEROBOUNCE_VALIDATE_EMAIL',{email:'a@example.org',ip_address:'192.0.2.1'}],
   ['KICKBOX_SINGLE_VERIFICATION_API',{email:'a@example.org',webhook:'https://example.org'}],
   ['DROPCONTACT_ENRICH_CONTACTS',{data:[{email:'a@example.org'},{email:'b@example.org'}]}],
   ['DROPCONTACT_ENRICH_CONTACTS',{data:[{linkedin:'https://example.org/profile'}]}],
   ['GOOGLE_ADDRESS_VALIDATION_VALIDATE_ADDRESS',{address:{addressLines:['one'],regionCode:'US',recipients:['person']}}],
   ['REALPHONEVALIDATION_VALIDATE_PHONE_TURBO_STANDARD',{phone:'5555550123',token:'secret'}],
  ] as const
  for(const [t,a] of q)expect(qualityInputErrors(t,a),t).not.toEqual([])
  const l=[
   ['ENIGMA_SCREENING_VERIFICATION',{tag:'t',searches:[{type:'ENTITY',entity_description:{person_name:['Person'],dob:['20000101']}}]}],
   ['ENIGMA_KYB_VERIFICATION',{name:'Company',address:{street_address1:'1 Street',city:'Town',state:'NY',postal_code:'12345'},match_threshold:0.1}],
   ['_21RISK_GET_COMPLIANCE',{top:100,expand:'people'}],
   ['IDENTITYCHECK_CHECK_API_HEALTH',{endpoint_path:'/other',include_raw_on_json:true}],
   ['IDENTITYCHECK_GET_DOCUMENT_CONTENT',{id:'document'}],
   ['CONVEYOR_PATCH_AUTHORIZATION',{id:'test'}],
  ] as const
  for(const [t,a] of l)expect(legalInputErrors(t,a),t).not.toEqual([])
 })
})
