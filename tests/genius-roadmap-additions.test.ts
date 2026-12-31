import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest'
import {apps,integrationNames} from '#/genius/integrations'
import {connections,ownerId} from '#/server/genius/composio'
import {roadmapInputErrors,documentedRoadmapReads,documentedRoadmapWrites} from '#/server/genius/roadmapToolPolicy'
import {directTool,safeRead} from '#/server/genius/externalPolicy'
import {ROLE_PERMISSIONS} from '#/lib/crm/permissions'
import type {CrmCtx} from '#/server/crm/context'
const slugs=['adobe_acrobat_sign','otter_ai_mcp','gainsight_mcp']
let custom=false,owner='',calls:any[]=[]
let seq=0
const ws='roadmapws'
const ctx={userId:'roadmap',config:{supabaseUrl:'https://example.org',serviceRoleKey:'fixture-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS.owner}]}} as unknown as CrmCtx
const fake:typeof fetch=async(input,init)=>{
 const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
 calls.push({url,body})
 if(url.includes('/toolkits?'))return Response.json({items:[{slug:'adobe_acrobat_sign',auth_schemes:['OAUTH2']},{slug:'otter_ai_mcp',auth_schemes:['DCR_OAUTH']},{slug:'gainsight_mcp',auth_schemes:['OAUTH2']}]})
 if(url.includes('/auth_configs?'))return Response.json({items:custom?[{id:'ac_adobe',is_composio_managed:false,toolkit:{slug:'adobe_acrobat_sign'}},{id:'ac_gainsight',is_composio_managed:false,toolkit:{slug:'gainsight_mcp'}}]:[]})
 if(url.includes('connected_accounts?'))return Response.json({items:[]})
 if(url.endsWith('/session')){expect(body.user_id).toBe(owner);return Response.json({session_id:'trs_fixture',mcp:{url:'https://mcp.composio.dev/fixture'}})}
 if(url.endsWith('/link'))return Response.json({redirect_url:'https://connect.composio.dev/fixture'})
 throw Error('unexpected fixture request')
}
beforeEach(async()=>{vi.stubEnv('COMPOSIO_API_KEY','fixture-only');vi.stubEnv('COMPOSIO_AUTH_CONFIGS','');vi.stubEnv('COMPOSIO_TOOLKITS',slugs.join(','));vi.stubEnv('SITE_URL','https://example.org');ctx.userId='roadmap'+(++seq);owner=await ownerId(ctx,ws);custom=false;calls=[]})
afterEach(()=>vi.unstubAllEnvs())
describe('three exact official roadmap candidates',()=>{
 it('registers unique names and respects documented custom/OAuth prerequisites',async()=>{
  for(const s of slugs){expect(apps.filter(a=>a.slug===s)).toHaveLength(1);expect(integrationNames('Use @'+s)).toContain(s)}
  expect(await connections(ctx,{op:'list',workspaceId:ws},fake)).toMatchObject({availability:{adobe_acrobat_sign:'needs_setup',gainsight_mcp:'needs_setup',otter_ai_mcp:'ready'},accounts:[]})
  await expect(connections(ctx,{op:'connect',workspaceId:ws,slug:'adobe_acrobat_sign'},fake)).rejects.toMatchObject({code:'setup_required'})
  expect(calls.some(c=>c.url.endsWith('/session'))).toBe(false)
  custom=true
  expect(await connections(ctx,{op:'list',workspaceId:ws},fake)).toMatchObject({availability:{adobe_acrobat_sign:'ready',gainsight_mcp:'ready',otter_ai_mcp:'ready'},accounts:[]})
  expect(await connections(ctx,{op:'connect',workspaceId:ws,slug:'adobe_acrobat_sign'},fake)).toMatchObject({redirect:'https://connect.composio.dev/fixture'})
  expect(calls.find(c=>c.url.endsWith('/session')).body).toMatchObject({auth_configs:{adobe_acrobat_sign:'ac_adobe'}})
 })
 it('does not expose high risk sends, arbitrary query, impersonation or shared meeting searches',()=>{
  expect(documentedRoadmapReads.size).toBe(15);expect(documentedRoadmapWrites.size).toBe(1)
  expect(safeRead('adobe_acrobat_sign','ADOBE_ACROBAT_SIGN_GET_AGREEMENT')).toBe(true)
  expect(safeRead('adobe_acrobat_sign','ADOBE_ACROBAT_SIGN_COPY_AGREEMENT_TO_DRAFT',true)).toBe(false)
  expect(directTool('adobe_acrobat_sign','ADOBE_ACROBAT_SIGN_CREATE_AND_SEND_AGREEMENT')).toBe(false)
  expect(directTool('gainsight_mcp','GAINSIGHT_MCP_RUN_QUERY')).toBe(false)
  expect(roadmapInputErrors('ADOBE_ACROBAT_SIGN_COPY_AGREEMENT_TO_DRAFT',{agreement_id:'fixture'})).toEqual([])
  expect(roadmapInputErrors('ADOBE_ACROBAT_SIGN_GET_AGREEMENT',{agreement_id:'fixture',x_api_user:'other'})).not.toEqual([])
  expect(roadmapInputErrors('OTTER_AI_MCP_OTTER_SEARCH',{query:'fixture',page_size:10,include_shared_meetings:false})).toEqual([])
  expect(roadmapInputErrors('OTTER_AI_MCP_OTTER_SEARCH',{query:'fixture',page_size:10,include_shared_meetings:true})).not.toEqual([])
  expect(roadmapInputErrors('GAINSIGHT_MCP_RESOLVE_CUSTOMER',{mode:'resolve',entity_type:'company',search_name:'Fixture',originating_user_query:'Resolve company'})).toEqual([])
 })
})
