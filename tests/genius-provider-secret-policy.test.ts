import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkArguments, directTool, protectedCredentialField, providerToolId, safeRead } from '#/server/genius/externalPolicy'
import { callServerTool, clearMcpCache, listServerTools } from '#/server/genius/mcp'

/** Real public catalog IDs caught by the exhaustive manifest audit, with token/key/secret plural or compound spellings. */
const sensitive=[
 ['instantly','INSTANTLY_API_KEYS_GET'], ['instantly','INSTANTLY_LIST_API_KEYS'],
 ['google_analytics','GOOGLE_ANALYTICS_LIST_MEASUREMENT_PROTOCOL_SECRETS'], ['resend','RESEND_LIST_API_KEYS'],
 ['shopify','SHOPIFY_GET_STOREFRONT_ACCESS_TOKENS'], ['shopify','SHOPIFY_RETRIEVES_LIST_STOREFRONT_ACCESS_TOKENS_THAT_HAVE'],
 ['microsoft_power_bi','MICROSOFT_POWER_BI_ADD_A_TENANT_ENCRYPTION_KEY'], ['microsoft_power_bi','MICROSOFT_POWER_BI_LIST_TENANT_ENCRYPTION_KEYS'], ['microsoft_power_bi','MICROSOFT_POWER_BI_ROTATE_A_TENANT_ENCRYPTION_KEY'],
 ['tableau','TABLEAU_LIST_PERSONAL_ACCESS_TOKENS'], ['pipedrive','PIPEDRIVE_REFRESH_TOKENS'],
 ['clickmeeting','CLICKMEETING_CREATE_ACCESS_TOKENS'], ['clickmeeting','CLICKMEETING_LIST_ACCESS_TOKENS'],
 ['livechat','LIVECHAT_RESET_BOT_TEMPLATE_AND_INSTALLED_BOT_SECRETS'], ['klaviyo','KLAVIYO_GET_PUSH_TOKENS'],
 ['sendgrid','SENDGRID_CREATE_API_KEYS'], ['sendgrid','SENDGRID_LIST_API_KEYS'], ['sign_now','SIGN_NOW_EXPIRE_USER_TOKENS'],
 ['trello','TRELLO_GET_MEMBERS_TOKENS_BY_ID_MEMBER'], ['snowflake','SNOWFLAKE_LIST_SECRETS'],
 ['databricks','DATABRICKS_LIST_SECRETS'], ['databricks','DATABRICKS_LIST_TOKENS'], ['databricks','DATABRICKS_SETTINGS_TOKENS_CREATE'],
 ['databricks','DATABRICKS_WORKSPACE_SECRETS_CREATE_SCOPE'], ['databricks','DATABRICKS_WORKSPACE_SECRETS_GET_ACL'], ['databricks','DATABRICKS_WORKSPACE_SECRETS_PUT_ACL'],
] as const

afterEach(()=>{vi.unstubAllEnvs();clearMcpCache()})

describe('provider credential management is inventory only',()=>{
 it.each(sensitive)('%s: %s stays blocked regardless of provider read hint',(slug,id)=>{
  expect(providerToolId(slug,id)).toBe(true)
  expect(directTool(slug,id)).toBe(false)
  expect(safeRead(slug,id,true)).toBe(false)
 })
 it('preserves ordinary CRM/data lookups and noncredential pagination fields',()=>{
  expect(directTool('hubspot','HUBSPOT_GET_DEAL')).toBe(true)
  expect(safeRead('hubspot','HUBSPOT_GET_DEAL')).toBe(true)
  expect(directTool('snowflake','SNOWFLAKE_LIST_PRIMARY_KEYS')).toBe(true)
  expect(protectedCredentialField('next_page_token')).toBe(false)
  expect(()=>checkArguments({next_page_token:'opaque-cursor'})).not.toThrow()
 })
 it('rejects credential-shaped nested arguments including plural fields',()=>{
  for(const key of ['api_keys','private_keys','client_secrets','access_tokens','refreshTokens','credentials','signing_keys','encryption_keys','personal_access_tokens']){
   expect(()=>checkArguments({record:{[key]:['synthetic-secret']}})).toThrow()
  }
 })
 it('inventory keeps catalog IDs but executable tools never expose credentials; nested provider response strips secrets without removing page cursor',async()=>{
  clearMcpCache();vi.stubEnv('COMPOSIO_API_KEY','synthetic-only')
  let dispatch=0
  const fake:typeof fetch=vi.fn(async(_input,init)=>{
   const body=JSON.parse(String(init?.body??'{}')),rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:body.id??1,result})
   if(body.method==='initialize')return rpc({})
   if(body.method==='notifications/initialized')return new Response(null,{status:202})
   if(body.method==='tools/list')return rpc({tools:[{name:'SENDGRID_LIST_API_KEYS',annotations:{readOnlyHint:true},inputSchema:{type:'object'}},{name:'SENDGRID_GET_CONTACT',annotations:{readOnlyHint:true},inputSchema:{type:'object'}}]})
   if(body.method==='tools/call'){dispatch++;return rpc({structuredContent:{contact:'fixture',api_keys:['do-not-leak'],nested:{access_tokens:['do-not-leak'],client_secret:'do-not-leak'},next_page_token:'page-cursor'}})}
   throw Error('Unexpected fixture RPC')
  })
  const cfg={id:'secret-fixture',url:'https://mcp.composio.dev/secret-fixture',toolkit:'sendgrid'}
  const inventory=await listServerTools(cfg,fake,Date.now(),true,true)
  expect(inventory.map(t=>t.name)).toContain('SENDGRID_LIST_API_KEYS')
  const callable=await listServerTools(cfg,fake,Date.now(),true)
  expect(callable.map(t=>t.name)).toEqual(['SENDGRID_GET_CONTACT'])
  await expect(callServerTool(cfg,'SENDGRID_LIST_API_KEYS',{},fake)).rejects.toThrow()
  expect(dispatch).toBe(0)
  const result=await callServerTool(cfg,'SENDGRID_GET_CONTACT',{},fake)
  expect(result.text).not.toContain('do-not-leak')
  expect(result.text).toContain('page-cursor')
  expect(result.text).toContain('[redacted protected credential]')
  expect(dispatch).toBe(1)
  clearMcpCache()
 })
})
