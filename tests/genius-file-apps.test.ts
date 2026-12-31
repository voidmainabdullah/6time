import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { connections,ownerId } from '#/server/genius/composio'
import { clearMcpCache,handleMcp,mcpForAsk,previewMcp } from '#/server/genius/mcp'
import { directTool,safeRead } from '#/server/genius/externalPolicy'
import { fileInputErrors,FILE_TOOLKITS,documentedFileReads,documentedFileWrites } from '#/server/genius/fileToolPolicy'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'

// Official action names and documented input field names. Provider replies, IDs and schemas below are synthetic.
const cases=[
 {app:'googledrive',read:'GOOGLEDRIVE_GET_FILE_METADATA',readArgs:{fileId:'file_fixture'},write:'GOOGLEDRIVE_CREATE_FOLDER',writeArgs:{name:'Synthetic folder',parent_id:'folder_fixture'},blocked:'GOOGLEDRIVE_CREATE_PERMISSION'},
 {app:'one_drive',read:'ONE_DRIVE_GET_ITEM',readArgs:{item_id:'item_fixture'},write:'ONE_DRIVE_ONEDRIVE_CREATE_TEXT_FILE',writeArgs:{name:'fixture.txt',content:'Synthetic content',conflict_behavior:'fail'},blocked:'ONE_DRIVE_CREATE_LINK'},
 {app:'googledocs',read:'GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT',readArgs:{document_id:'doc_fixture'},write:'GOOGLEDOCS_INSERT_TEXT_ACTION',writeArgs:{document_id:'doc_fixture',append_to_end:true,text_to_insert:'Synthetic text'},blocked:'GOOGLEDOCS_DELETE_CONTENT_RANGE'},
 {app:'sharepoint_graph',read:'SHAREPOINT_GRAPH_GET_DRIVE_ITEM',readArgs:{drive_id:'drive_fixture',item_id:'item_fixture'},write:'SHAREPOINT_GRAPH_CREATE_FOLDER',writeArgs:{drive_id:'drive_fixture',parent_item_id:'parent_fixture',name:'Synthetic folder',conflict_behavior:'fail'},blocked:'SHAREPOINT_GRAPH_INVITE_DRIVE_ITEM'},
 {app:'dropbox',read:'DROPBOX_GET_METADATA',readArgs:{path:'/Reports/fixture.txt'},write:'DROPBOX_CREATE_FOLDER',writeArgs:{path:'/Reports/New'},blocked:'DROPBOX_SHARE_FOLDER'},
 {app:'box',read:'BOX_GET_FILE_INFORMATION',readArgs:{file_id:'file_fixture'},write:'BOX_CREATE_FOLDER',writeArgs:{name:'Synthetic folder',parent__id:'0'},blocked:'BOX_ADD_SHARED_LINK_TO_FILE'},
 {app:'googleslides',read:'GOOGLESLIDES_PRESENTATIONS_GET',readArgs:{presentationId:'deck_fixture'},write:'GOOGLESLIDES_CREATE_PRESENTATION',writeArgs:{title:'Synthetic deck'},blocked:'GOOGLESLIDES_GET_PAGE_THUMBNAIL2'},
 {app:'microsoft_word',read:'MICROSOFT_WORD_READ_DOCX',readArgs:{drive_id:'drive_fixture',item_id:'item_fixture'},write:'MICROSOFT_WORD_APPEND_CONTENT',writeArgs:{drive_id:'drive_fixture',item_id:'item_fixture',expected_etag:'etag_fixture',format:'plain',content:'Synthetic paragraph'},blocked:'MICROSOFT_WORD_SHARE_DOCX'},
 {app:'microsoft_powerpoint',read:'MICROSOFT_POWERPOINT_GET_PRESENTATION_CONTENT',readArgs:{item_id:'deck_fixture'},write:'MICROSOFT_POWERPOINT_UPDATE_PRESENTATION_CONTENT_SAFE',writeArgs:{item_id:'deck_fixture',expected_etag:'etag_fixture',operations:[{type:'add_slide',title:'Synthetic slide'}]},blocked:'MICROSOFT_POWERPOINT_UPDATE_PRESENTATION_CONTENT_DESTRUCTIVE'},
] as const
const ws='filefixture'
let fixtureSeq=0
let owner='',c:(typeof cases)[number]=cases[0],version='v1',sent:string[]=[],role:'owner'|'member'='owner',failure=false
const ctx={userId:'filefixture',config:{supabaseUrl:'https://unit.example.org',serviceRoleKey:'synthetic-only'},repo:{listWorkspaces:async()=>[{id:ws,permissions:ROLE_PERMISSIONS[role]}]}} as unknown as CrmCtx
const schema=(args:object)=>({type:'object',required:Object.keys(args),additionalProperties:false,properties:Object.fromEntries(Object.entries(args).map(([k,v])=>[k,Array.isArray(v)?{type:'array',items:{type:'object',additionalProperties:true}}:{type:typeof v}]))})
const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
const fake:typeof fetch=async(input,init)=>{
  const url=String(input),body=init?.body?JSON.parse(String(init.body)):{}
  if(url.includes('genius_mcp_receipts'))return new Response(null,{status:201})
  if(url.includes('connected_accounts?'))return Response.json({items:[{user_id:'other',id:'ca_wrong',status:'ACTIVE',toolkit:{slug:c.app}},{user_id:owner,id:'ca_file',status:'ACTIVE',toolkit:{slug:c.app}}]})
  if(url.endsWith('/session')){expect(body.connected_accounts[c.app]).toEqual(['ca_file']);return Response.json({session_id:'trs_test',mcp:{url:'https://mcp.composio.dev/fixture'}})}
  if(body.method==='initialize')return rpc({})
  if(body.method==='notifications/initialized')return new Response(null,{status:202})
  if(body.method==='tools/list')return rpc({tools:[{name:c.read,inputSchema:schema(c.readArgs)},{name:c.write,inputSchema:schema(c.writeArgs),version},{name:c.blocked,inputSchema:{type:'object'},annotations:{readOnlyHint:true}},{name:'COMPOSIO_MULTI_EXECUTE_TOOL',inputSchema:{type:'object'}}]})
  if(body.method==='tools/call'){sent.push(body.params.name);return rpc({structuredContent:failure?{data:{successful:false,error:'403 refused'}}:{successful:true,data:{id:'fixture-item',receipt:'fixture-accepted'}},content:[]})}
  throw Error('Unexpected network')
}
beforeEach(async()=>{vi.stubEnv('COMPOSIO_API_KEY','synthetic-only');vi.stubEnv('COMPOSIO_TOOLKITS',cases.map(x=>x.app).join(','));vi.stubGlobal('fetch',fake);clearMcpCache();ctx.userId=`filefixture_${++fixtureSeq}`;owner=await ownerId(ctx,ws);version='v1';sent=[];role='owner';failure=false})
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();clearMcpCache()})
describe('nine Files and Documents toolkits',()=>{
  it.each(cases)('$app: scoped read, explicit exact approved write and blocked broad operation',async fixture=>{
    c=fixture
    expect(fileInputErrors(c.read,c.readArgs)).toEqual([]);expect(fileInputErrors(c.write,c.writeArgs)).toEqual([])
    const m=await mcpForAsk(ctx,ws,{message:`@${c.app} read file and create or edit`,proposeWrites:true})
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
  it('never exposes unverified/destructive, sharing, binary or proxy tools; provider false hint disables read',()=>{
    expect(FILE_TOOLKITS.size).toBe(9)
    for(const c of cases){expect(safeRead(c.app,c.read)).toBe(true);expect(safeRead(c.app,c.read,false)).toBe(false);expect(safeRead(c.app,c.write,true)).toBe(false);expect(directTool(c.app,c.blocked)).toBe(false)}
    expect(directTool('googledrive','GOOGLEDRIVE_DOWNLOAD_FILE')).toBe(false)
    expect(directTool('one_drive','ONE_DRIVE_ONEDRIVE_UPLOAD_FILE')).toBe(false)
    expect(directTool('dropbox','DROPBOX_READ_FILE')).toBe(false)
    expect(directTool('box','BOX_UPLOAD_FILE')).toBe(false)
    expect(directTool('microsoft_word','MICROSOFT_WORD_DELETE_DOCX')).toBe(false)
    expect([...documentedFileReads,...documentedFileWrites].every(t=>!/(DELETE|PERMANENT|SHARING_LINK|PERMISSION|PROXY|EXECUTE_TOOL)/.test(t))).toBe(true)
  })
  it('blocks account override, overwrite, path traversal, public scope and nested dangerous presentation or document operations',()=>{
    for(const [tool,args] of [
      ['ONE_DRIVE_ONEDRIVE_CREATE_TEXT_FILE',{name:'x.txt',content:'x',user_id:'another',conflict_behavior:'replace'}],
      ['GOOGLEDRIVE_COPY_FILE_ADVANCED',{fileId:'x',name:'Y',parents:['p'],writersCanShare:true}],
      ['GOOGLEDRIVE_MOVE_FILE',{file_id:'x',add_parents:'p,other',remove_parents:'from'}],
      ['BOX_SEARCH_FOR_CONTENT',{query:'forecast',scope:'enterprise_content'}],
      ['BOX_UPDATE_FOLDER',{folder_id:'x',shared_link:{access:'open'}}],
      ['DROPBOX_COPY_FILE_OR_FOLDER',{from_path:'/a',to_path:'/b/../secret',allow_ownership_transfer:true}],
      ['SHAREPOINT_GRAPH_UPDATE_DRIVE_ITEM',{drive_id:'d',item_id:'i',body:{permissions:['all']}}],
      ['GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE',{presentationId:'deck',requests:[{createImage:{url:'https://unit.example.org/evil'}}]}],
      ['GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE',{presentationId:'deck',requests:[{deleteObject:{objectId:'shape'}}]}],
      ['MICROSOFT_WORD_CREATE_DOCX',{drive_id:'d',parent_folder_id:'f',filename:'x.docx',blocks:[{type:'image',base64:'abc'}]}],
      ['MICROSOFT_WORD_APPEND_CONTENT',{drive_id:'d',item_id:'i',content:'text',format:'plain'}],
      ['MICROSOFT_POWERPOINT_UPDATE_PRESENTATION_CONTENT_SAFE',{item_id:'i',expected_etag:'e',operations:[{type:'delete_slide'}]}],
    ] as const)expect(fileInputErrors(tool,args),tool).not.toEqual([])
    expect(fileInputErrors('GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE',{presentationId:'deck',requests:[{insertText:{objectId:'shape',text:'Synthetic fact'}}]})).toEqual([])
  })
  it('requires write approval, honors Discuss Only and stale provider contract before execution',async()=>{
    c=cases[8];const m=await mcpForAsk(ctx,ws,{message:'@microsoft_powerpoint edit slide',proposeWrites:true});const op={op:'call' as const,workspaceId:ws,server:m!.tools[0].server,tool:c.write,arguments:c.writeArgs}
    const p=await previewMcp(ctx,op);if(p.kind!=='approve')throw Error('missing preview')
    await expect(handleMcp(ctx,{...op,discussOnly:true})).rejects.toMatchObject({code:'discuss_only'})
    version='v2';await expect(handleMcp(ctx,op,{approved:true,approvalId:'stale',approvedContract:p.preview.toolContract})).rejects.toMatchObject({code:'approval_stale'})
    role='member';await expect(handleMcp(ctx,op)).rejects.toMatchObject({code:'forbidden'});expect(sent).toEqual([])
  })
})
