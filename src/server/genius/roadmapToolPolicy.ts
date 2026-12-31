/** Exact documented safe subsets of the three newly verified original-roadmap providers.
 * All other official actions remain visible in inventory, not executable. */
export const ROADMAP_TOOLKITS=new Set(['adobe_acrobat_sign','otter_ai_mcp','gainsight_mcp'])
export const documentedRoadmapReads=new Set([
 'ADOBE_ACROBAT_SIGN_GET_AGREEMENT','ADOBE_ACROBAT_SIGN_LIST_AGREEMENTS','ADOBE_ACROBAT_SIGN_LIST_AGREEMENT_EVENTS','ADOBE_ACROBAT_SIGN_LIST_AGREEMENT_DOCUMENTS','ADOBE_ACROBAT_SIGN_GET_LIBRARY_DOCUMENT','ADOBE_ACROBAT_SIGN_LIST_LIBRARY_DOCUMENTS','ADOBE_ACROBAT_SIGN_LIST_WORKFLOWS',
 'OTTER_AI_MCP_OTTER_GET_USER_INFO','OTTER_AI_MCP_OTTER_SEARCH','OTTER_AI_MCP_OTTER_FETCH',
 'GAINSIGHT_MCP_RESOLVE_CUSTOMER','GAINSIGHT_MCP_GET_OBJECT_METADATA','GAINSIGHT_MCP_GET_PICKLIST_VALUES','GAINSIGHT_MCP_GET_PORTFOLIO_FILTERS','GAINSIGHT_MCP_GET_ACTIVITY_TYPES_CONFIG',
])
export const documentedRoadmapWrites=new Set(['ADOBE_ACROBAT_SIGN_COPY_AGREEMENT_TO_DRAFT'])
const obj=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)
const txt=(x:unknown,n=200)=>typeof x==='string'&&x.trim().length>0&&x.length<=n&&!/[\u0000-\u001f]/.test(x)
const id=(x:unknown)=>txt(x)&&typeof x==='string'&&!/[\s/?#]/.test(x)
const keys=(x:Record<string,unknown>,allowed:string[])=>Object.keys(x).every(k=>allowed.includes(k))
const page=(x:unknown)=>Number.isInteger(x)&&Number(x)>=1&&Number(x)<=25
export function roadmapInputErrors(tool:string,args:unknown):string[]{
 if(!documentedRoadmapReads.has(tool)&&!documentedRoadmapWrites.has(tool))return ['This provider operation is not in the reviewed scope.']
 if(!obj(args))return ['Use structured provider fields.']
 const bad=(s:string)=>[s]
 if(tool.startsWith('ADOBE_ACROBAT_SIGN_')){
  if(tool==='ADOBE_ACROBAT_SIGN_COPY_AGREEMENT_TO_DRAFT')return keys(args,['agreement_id'])&&id(args.agreement_id)?[]:bad('Select one exact agreement ID; no body, participant change, recipient, impersonation or send.')
  if(tool==='ADOBE_ACROBAT_SIGN_LIST_AGREEMENTS'||tool==='ADOBE_ACROBAT_SIGN_LIST_LIBRARY_DOCUMENTS')return keys(args,['cursor','page_size'])&&page(args.page_size)&&(args.cursor===undefined||id(args.cursor))?[]:bad('Specify a page size 1–25 for the connected user; no group, hidden agreements or impersonation.')
  if(tool==='ADOBE_ACROBAT_SIGN_LIST_WORKFLOWS')return keys(args,[])?[]:bad('Only current-user workflow metadata.')
  const field=tool==='ADOBE_ACROBAT_SIGN_GET_LIBRARY_DOCUMENT'?'library_document_id':'agreement_id'
  return keys(args,[field])&&id(args[field])?[]:bad('Specify the exact existing agreement/document ID; no account override or participant data.')
 }
 if(tool==='OTTER_AI_MCP_OTTER_GET_USER_INFO')return keys(args,[])?[]:bad('Use the authenticated user only.')
 if(tool==='OTTER_AI_MCP_OTTER_FETCH')return keys(args,['id'])&&id(args.id)?[]:bad('Select one authorized existing meeting ID.')
 if(tool==='OTTER_AI_MCP_OTTER_SEARCH')return keys(args,['query','cursor','page_size','created_after','created_before','title_contains','keywords_in_transcript','rationale','include_shared_meetings'])&&args.include_shared_meetings===false&&(txt(args.query)||txt(args.title_contains))&&page(args.page_size)&&(args.cursor===undefined||id(args.cursor))?[]:bad('Use a bounded current-user meeting search; no other-user, shared-meeting or account override.')
 if(tool==='GAINSIGHT_MCP_RESOLVE_CUSTOMER')return keys(args,['mode','entity_type','search_name','originating_user_query'])&&args.mode==='resolve'&&args.entity_type==='company'&&txt(args.search_name)&&txt(args.originating_user_query,300)?[]:bad('Resolve one named company only; no broad contact, individual or relationship search.')
 if(tool==='GAINSIGHT_MCP_GET_OBJECT_METADATA'||tool==='GAINSIGHT_MCP_GET_PICKLIST_VALUES')return keys(args,tool.endsWith('PICKLIST_VALUES')?['object_name','field_name','originating_user_query']:['object_name','originating_user_query'])&&id(args.object_name)&&(!tool.endsWith('PICKLIST_VALUES')||id(args.field_name))&&txt(args.originating_user_query,300)?[]:bad('Choose exact accessible schema metadata names only.')
 if(tool==='GAINSIGHT_MCP_GET_PORTFOLIO_FILTERS')return keys(args,['entity','originating_user_query'])&&['company','relationship'].includes(String(args.entity))&&txt(args.originating_user_query,300)?[]:bad('Choose the connected user’s portfolio scope.')
 if(tool==='GAINSIGHT_MCP_GET_ACTIVITY_TYPES_CONFIG')return keys(args,['originating_user_query'])&&txt(args.originating_user_query,300)?[]:bad('Only existing activity type metadata.')
 return bad('Unreviewed provider action.')
}
export function roadmapToolGuidance(slug:string):string{
 return slug==='adobe_acrobat_sign'?'Inspect owned agreement status and metadata; only copy a specific agreement into a draft for approval, never send, sign, cancel, share or alter recipients.':slug==='otter_ai_mcp'?'Read current-user owned meetings and an exact authorized transcript only; no recording initiation, external sharing or broad account searches.':'Resolve one customer company or inspect metadata scoped to the connected Gainsight account; no free-form query, contacts, bulk/admin or CRM changes.'
}
