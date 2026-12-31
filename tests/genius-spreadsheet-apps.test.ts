import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { connections,ownerId } from '#/server/genius/composio'
import { clearMcpCache,handleMcp,mcpForAsk,previewMcp } from '#/server/genius/mcp'
import { directTool,safeRead } from '#/server/genius/externalPolicy'
import {boundedCellRange,spreadsheetInputErrors} from '#/server/genius/spreadsheetToolPolicy'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'

// Actual tool names from the respective Composio toolkit docs. Input and response shapes are synthetic
// provider-schema fixtures; production tool schemas are discovered dynamically, not hard-coded here.
const cases=[
  ['googlesheets','GOOGLESHEETS_VALUES_GET','GOOGLESHEETS_VALUES_UPDATE','GOOGLESHEETS_CLEAR_VALUES'],
  ['excel','EXCEL_GET_RANGE','EXCEL_UPDATE_RANGE','EXCEL_RUN_GRAPH_MUTATION_BATCH'],
  ['airtable','AIRTABLE_LIST_RECORDS','AIRTABLE_UPDATE_RECORD','AIRTABLE_UPDATE_MULTIPLE_RECORDS'],
  ['zoho_sheet','ZOHO_SHEET_GET_CONTENT_OF_CELL','ZOHO_SHEET_SET_CONTENT_TO_CELL','ZOHO_SHEET_SHARE_WORKBOOK'],
] as const
const ws='sheetfixture'
let owner='',slug='',read='',write='',blocked='',version='v1',sent:string[]=[],role:'owner'|'member'='owner',failure=false
const readArgs:Record<string,Record<string,string>>={googlesheets:{range:'Sales!A1:B1'},excel:{range:'Sales!A1:B1'},airtable:{table:'fixture-table'},zoho_sheet:{cell:'A1'}}
const rangeSchema={type:'object',required:['range','values'],additionalProperties:false,properties:{range:{type:'string'},values:{type:'array',items:{type:'array',items:{type:'string'}}}}}
const fixtures:Record<string,{valid:Record<string,unknown>;schema:object;receipt:object}>={
 googlesheets:{valid:{range:'Sales!A1:B1',values:[['Net','=SUM(1,2)']]},schema:rangeSchema,receipt:{updatedCells:2}},
 excel:{valid:{range:'Sales!A1:B1',values:[['Net','=SUM(1,2)']]},schema:rangeSchema,receipt:{address:'Sales!A1:B1'}},
 airtable:{valid:{recordId:'fixture-id',fields:{name:'Synthetic customer'}},schema:{type:'object',required:['recordId','fields'],additionalProperties:false,properties:{recordId:{type:'string'},fields:{type:'object',additionalProperties:{type:'string'}}}},receipt:{id:'fixture-id'}},
 zoho_sheet:{valid:{cell:'A1',content:'Synthetic cell'},schema:{type:'object',required:['cell','content'],additionalProperties:false,properties:{cell:{type:'string'},content:{type:'string'}}},receipt:{updated:1}},
}
const ctx={userId:'sheetfixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]}} as unknown as CrmCtx
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
  const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
  if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
  if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:'other',id:'ca_wrong',status:'ACTIVE',toolkit:{slug}},{user_id:owner,id:'ca_sheet',status:'ACTIVE',toolkit:{slug}}]})
  if(url.endsWith('/session')){
    expect(body.connected_accounts[slug]).toEqual(['ca_sheet'])
    return Response.json({session_id:'trs_test',mcp:{url:'https://mcp.composio.dev/fixture'}})
  }
  if(body.method==='initialize')return rpc({})
  if(body.method==='notifications/initialized')return new Response(null,{status:202})
  if(body.method==='tools/list')return rpc({tools:[
    {name:read,inputSchema:{type:'object',required:Object.keys(readArgs[slug]),properties:Object.fromEntries(Object.keys(readArgs[slug]).map(k=>[k,{type:'string'}]))}},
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

describe('spreadsheet provider contracts in requested order',()=>{
  it.each(cases)('%s: discovers, reads actual fixture, approves exact valid action and receives provider acceptance',async(app,r,w,b)=>{
    slug=app;read=r;write=w;blocked=b
    const {valid}=fixtures[app]
    const m=await mcpForAsk(ctx,ws,{message:`@${app} read spreadsheet and update record`,proposeWrites:true})
    const server=m!.tools[0].server
    expect(m!.tools.find(t=>t.tool===write)?.description).toContain('explicit approval')
    const found=await connections(ctx,{op:'test',workspaceId:ws,server})
    expect(found).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:r,status:'read'}),expect.objectContaining({name:w,status:'approval'})])})
    expect(JSON.stringify(found)).not.toContain(b)
    expect(sent).toEqual([])
    expect(await m!.call(server,r,readArgs[app])).toContain('fixture-accepted')
    const op={op:'call' as const,workspaceId:ws,server,tool:w,arguments:valid}
    // no write from discovery, read, preview or invalid spreadsheet inputs
    await expect(handleMcp(ctx,{...op,arguments:{...valid,unexpected:'no'}})).rejects.toMatchObject({code:'needs_clarification'})
    if(app==='googlesheets'||app==='excel'){
      await expect(handleMcp(ctx,{...op,arguments:{...valid,range:'A:A'}})).rejects.toMatchObject({code:'needs_clarification'})
      await expect(handleMcp(ctx,{...op,arguments:{...valid,values:[['=IMPORTXML("https://unit.example.org","/")']]}})).rejects.toMatchObject({code:'needs_clarification'})
    }
    const p=await previewMcp(ctx,op)
    if(p.kind!=='approve')throw Error('missing signed preview')
    const authority=new ConfirmationAuthority({secret:'synthetic-signature-never-real-123456',store:new MemoryIdempotency()})
    const binding={principalId:ctx.userId,workspaceId:ws,capability:'mcp.call',args:{server,tool:w,arguments:valid}}
    const card=await authority.issue({...binding,preview:p.preview}),claims=await authority.verify(card.token,binding)
    expect(p.preview.toolContract).toMatch(/^[a-f0-9]{64}$/)
    expect(sent).toEqual([r])
    const result=await handleMcp(ctx,op,{approved:true,approvalId:claims.jti,approvedContract:p.preview.toolContract})
    expect(result).toMatchObject({ok:true,write:true})

    expect(sent).toEqual([r,w])
  })
  it('bounds ranges and refuses external-data formula payloads while allowing local formulas',()=>{
   expect(boundedCellRange("'Sales 2027'!$A$1:$D$24")).toBe(true)
   for(const bad of ['A:A','A1:XFD1048576','Z5:A1','A1,B3','[other.xlsx]Sheet!A1'])expect(boundedCellRange(bad)).toBe(false)
   expect(spreadsheetInputErrors('EXCEL_UPDATE_RANGE',{range:'A1',formulas:[['=SUM(1,2)']]})).toEqual([])
   expect(spreadsheetInputErrors('EXCEL_UPDATE_RANGE',{range:'A1',values:[[1,2]]})).not.toEqual([])
   expect(spreadsheetInputErrors('EXCEL_UPDATE_RANGE',{range:'A1',formulas:[['=WEBSERVICE("https://unit.example.org")']]})).not.toEqual([])
  })
  it('preserves provider scopes, signed approval, and fail-closed capability classifications',async()=>{
    [slug,read,write,blocked]=cases[1]
    const {valid}=fixtures[slug]
    const m=await mcpForAsk(ctx,ws,{message:'@excel edit a cell',proposeWrites:true})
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
    expect(safeRead('excel','EXCEL_GET_RANGE',false)).toBe(false)
    expect(directTool('excel','EXCEL_GET_SESSION')).toBe(false)
    expect(directTool('zoho_sheet','ZOHO_SHEET_PUBLISH')).toBe(false)
    expect(directTool('googlesheets','GOOGLESHEETS_EXECUTE_SQL')).toBe(false)
  })
})
