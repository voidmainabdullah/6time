/** Server-owned, default-off recurring sales rules. No model controls dispatch and no browser gets a service client. */
import { adminClient } from '#/server/context'
import type { CrmCtx } from '#/server/crm/context'
import { readConfig } from '#/server/env'
import { readServerEnv } from '#/genius/server/env'
import { ApiError } from '#/server/http'
import { SalesDefinition, decisionOf, readPage, renderArguments, previewFacts } from '#/genius/salesRule/definition'
import { approveRecurring, redeem, type GrantStore, type Redeem, type Limits } from '#/genius/salesRule/grants'
import { checkDecision } from '#/genius/salesRule/decision'
import { salesRuleEnabled } from '#/genius/salesRule/flag'
import { advance, newDeals, nextPoll } from '#/genius/salesRule/poll'
import { chooseOwner, effectKey, judgeDeal, nextBusinessDay, zoned, type DealFacts, type Outcome } from '#/genius/salesRule/core'
import { buildReport, reportKey } from '#/genius/salesRule/report'
import { composioServers } from './composio'
import { callServerTool, handleMcp, listServerTools, type McpServerCfg } from './mcp'
import { checkArguments } from './externalPolicy'
import type { ActionPreview } from '#/genius/turn/contracts'

type DB = ReturnType<typeof adminClient>
type Definition = SalesDefinition
type Lease = {grant_id:string;workspace_id:string;watermark_ms:number;last_ok_ms:number|null;rotation:number;lease:string}
type Grant = {id:string;workspace_id:string;revision_id:string;approver:string;portal_id:string;status:'active'|'paused'|'revoked';expires_at:string;created_at:string;limits:Limits}
type Revision = {id:string;workspace_id:string;lineage_id:string;definition:unknown;digest:string}
type Deal = {deal_id:string;facts:DealFacts;state:string;owner_id:string|null;assign_owner:boolean|null}
type Receipt = {effect_key:string;state:string;created_at:string;updated_at:string}
const refuse = () => {throw new ApiError(409,'sales_rule_unavailable','This recurring rule is not available for this workspace. Nothing was sent.')}
const dbRpc=async<T>(db:DB,fn:string,args:Record<string,unknown>):Promise<T>=>{const r=await db.rpc(fn,args);if(r.error)throw new Error('Recurring workflow database operation failed: '+fn);return r.data as T}
const requireAccess=async(ctx:CrmCtx,ws:string,write=true)=>{
 if(!salesRuleEnabled(readServerEnv(),ws))refuse()
 const member=(await ctx.repo.listWorkspaces()).find(w=>w.id===ws)
 if(!member?.permissions?.includes('records.read')||(write&&!member.permissions.includes('schema.manage')))throw new ApiError(403,'forbidden','Permission to manage this recurring workflow is required.')
}
const allowedWrites: Record<Definition['actions'][number]['kind'], {toolkit:string;names:ReadonlySet<string>}> = {
 assign:{toolkit:'hubspot',names:new Set(['HUBSPOT_UPDATE_DEAL'])},
 task:{toolkit:'hubspot',names:new Set(['HUBSPOT_CREATE_TASK'])},
 slack:{toolkit:'slack',names:new Set(['SLACK_SEND_MESSAGE','SLACK_SEND_MESSAGE_TO_CHANNEL'])},
 email:{toolkit:'gmail',names:new Set(['GMAIL_SEND_EMAIL'])},
}
const reads=new Set(['HUBSPOT_SEARCH_DEALS','HUBSPOT_SEARCH_DEALS_BY_CRITERIA','HUBSPOT_LIST_DEALS'])
const bindingArgs=(args:Record<string,unknown>,vars:Record<string,unknown>)=>{
 const rendered=renderArguments(args,vars) as Record<string,unknown>
 checkArguments(rendered);return rendered
}
async function bindings(ctx:CrmCtx,ws:string,d:Definition,force=false){
 const cfgs=new Map<string,McpServerCfg>()
 for(const id of new Set([d.source.server,...d.actions.map(a=>a.binding.server)])){
  const c=(await composioServers(ctx,ws,fetch,[],id))[0]
  if(!c||c.id!==id)throw new Error('Approved connection is unavailable')
  cfgs.set(id,c)
 }
 const source=cfgs.get(d.source.server)!
 if(source.toolkit!=='hubspot'||!reads.has(d.source.tool))throw new Error('Only a vetted HubSpot deal-list or search binding is supported')
 const listed=await listServerTools(source,fetch,Date.now(),force)
 if(!listed.some(t=>t.name===d.source.tool&&t.annotations?.readOnlyHint===true))throw new Error('Deal source is not a verified read-only tool')
 const keys=new Set<string>()
 for(const a of d.actions){
  const cfg=cfgs.get(a.binding.server)!, policy=allowedWrites[a.kind]
  if(cfg.toolkit!==policy.toolkit||!policy.names.has(a.binding.tool))throw new Error('Action is not on the recurring sales allowlist')
  const tools=await listServerTools(cfg,fetch,Date.now(),force)
  if(!tools.some(t=>t.name===a.binding.tool&&t.annotations?.readOnlyHint!==true))throw new Error('Approved action is unavailable')
  keys.add(a.binding.server+'.'+a.binding.tool)
 }
 const decision=checkDecision(decisionOf(d),keys)
 if(!decision.ok||!decision.canActivate)throw new Error('Rule is not actionable')
 return cfgs
}
async function readDeals(d:Definition,cfg:McpServerCfg,fromMs:number,toMs:number){
 let cursor:string|null=null
 const seen=new Set<string>(),rows:DealFacts[]=[]
 for(let page=0;page<10;page++){
  const args=bindingArgs(d.source.arguments,{fromMs,toMs,cursor})
  const result=await callServerTool(cfg,d.source.tool,args)
  if(result.isError)throw new Error('Provider rejected the deal read')
  const p=readPage(d,JSON.parse(result.text))
  rows.push(...p.rows.filter(x=>x.createdAtMs>=fromMs&&x.createdAtMs<=toMs))
  if(rows.length>5000)throw new Error('Deal page budget exceeded')
  if(p.next===null)return newDeals(rows,new Set())
  if(seen.has(p.next))throw new Error('Provider repeated a pagination cursor')
  seen.add(p.next);cursor=p.next
 }
 throw new Error('Provider page budget exhausted; watermark not advanced')
}
export async function inspectSales(ctx:CrmCtx,ws:string,d:Definition,simulation=false):Promise<ActionPreview>{
 await requireAccess(ctx,ws)
 if(d.externalWrites&&readServerEnv().SALES_RULE_EXTERNAL_WRITES!=='1')throw new Error('Outbound recurring actions are disabled on this server')
 if(Date.parse(d.expiresAt)<=Date.now()||Date.parse(d.expiresAt)>Date.now()+90*864e5)throw new Error('Choose an expiry within 90 days')
 // Activation cannot silently backfill old deals.
 if(Math.abs(d.rule.activatedAtMs-Date.now())>10*60_000)throw new Error('Set activation time to now; historical replay is not supported')
 const cfgs=await bindings(ctx,ws,d,true)
 // A real read proves the source shape; no mutation occurs in preview.
 const now=Date.now(),sample=await readDeals(d,cfgs.get(d.source.server)!,now-3600_000,now-60_000)
 const simulated=previewFacts(d,sample,now)
 const vars={dealId:'preview-deal',ownerId:d.rule.reps[0],contactId:'preview-contact',amount:'50001',currency:d.rule.currency,dueDate:'2030-01-01'}
 for(const a of d.actions){
  const r=await handleMcp(ctx,{op:'call',workspaceId:ws,server:a.binding.server,tool:a.binding.tool,arguments:bindingArgs(a.binding.arguments,vars)},{servers:[cfgs.get(a.binding.server)!],previewOnly:true})
  if(r.needsConfirmation!==true)throw new Error('Action must require external confirmation')
 }
 return {title:'Activate recurring HubSpot sales rule (polling, default-off unless enabled)',items:[
  {id:'rule',tool:'crm.salesActivate',summary:'Standing authorization, expires '+d.expiresAt,destructive:false,external:true,changes:[
   {label:'Source and approved rule',before:'Disabled',after:JSON.stringify({source:d.source,rule:d.rule,portal:d.portalId})},
   {label:'Limits',before:'None',after:JSON.stringify(d.limits)},
   {label:'Execution mode',before:'Disabled',after:d.externalWrites?'External writes after explicit approval':'Read-only pilot; no external writes'},
   {label:'Read-only sample',before:'No sample',after:simulation?JSON.stringify(simulated.summary):'Source validated successfully; sample results are not part of standing authorization.'},
   {label:'Daily private report',before:'None',after:d.reportHour+':00 '+d.rule.timeZone},
  ]},...d.actions.map(a=>({id:a.kind,tool:a.binding.server+'.'+a.binding.tool,summary:'Recurring '+a.kind,destructive:false,external:true,changes:[{label:'Exact approved arguments',before:'None',after:JSON.stringify(a.binding.arguments)},{label:'Depends on',before:'None',after:a.dependsOn.join(', ')||'None'}]}))]}
}
function store(db:DB,lease?:string):GrantStore{
 // Legacy split-phase methods deliberately unavailable in the production adapter.
 const unavailable=async():Promise<never>=>{throw new Error('Atomic workflow RPC required')}
 return {
  insertRevision:unavailable,insertGrant:unavailable,getGrant:unavailable,setStatus:unavailable,reserve:unavailable,countToday:unavailable,
  activateAtomic:a=>dbRpc(db,'genius_sales_activate',{p_ws:a.workspaceId,p_lineage:a.lineageId,p_definition:a.definition,p_digest:a.digest,p_approver:a.approver,p_portal:a.portalId,p_limits:a.limits,p_expires:a.expiresAt}),
  reserveChecked:async r=>{
   if(!lease)throw new Error('Lease required')
   const code=await dbRpc<string>(db,'genius_sales_reserve',{p_grant:r.grantId,p_lease:lease,p_key:r.effectKey,p_ws:r.workspaceId,p_portal:r.portalId,p_digest:r.digest,p_tool:r.tool,p_run:r.runKey})
   if(code==='ok')return {ok:true}
   return {ok:false,reason:code as Extract<Redeem,{ok:false}>['reason']}
  }
 }
}
export async function activateSales(ctx:CrmCtx,ws:string,d:Definition,approved:boolean){
 if(!approved)throw new ApiError(403,'approval_required','Approve the standing rule in chat first.')
 await requireAccess(ctx,ws)
 if(d.externalWrites&&readServerEnv().SALES_RULE_EXTERNAL_WRITES!=='1')refuse()
 const db=adminClient(ctx.config)
 const r=await approveRecurring(store(db),{workspaceId:ws,lineageId:d.lineageId,definition:d,approver:ctx.userId,portalId:d.portalId,limits:{...d.limits,tools:d.actions.map(a=>a.binding.server+'.'+a.binding.tool)},expiresAt:d.expiresAt,fromChatCard:true,discussOnly:false,fullAccess:true})
 return {ok:true,grantId:r.id,steps:[{id:'activate',status:'succeeded',summary:'Recurring rule saved and enabled. Provider actions have not run.'}]}
}
export async function listSales(ctx:CrmCtx,ws:string){
 const member=(await ctx.repo.listWorkspaces()).find(w=>w.id===ws)
 if(!member?.permissions?.includes('schema.manage'))throw new ApiError(403,'forbidden','Workflow management permission required.')
 const db=adminClient(ctx.config)
 const [grants,states,reports]=await Promise.all([
 db.from('genius_workflow_grants').select('id,status,expires_at,created_at,portal_id,revision_id').eq('workspace_id',ws).order('created_at',{ascending:false}).limit(50),
 db.from('genius_sales_runtime').select('grant_id,last_ok_ms,next_at,error_code').eq('workspace_id',ws).limit(50),
 db.from('genius_sales_reports').select('grant_id,report,created_at').eq('workspace_id',ws).order('created_at',{ascending:false}).limit(30)])
 if(grants.error||states.error||reports.error)throw new Error('Recurring workflow status unavailable')
 return {ok:true,enabled:salesRuleEnabled(readServerEnv(),ws),grants:grants.data,states:states.data,reports:reports.data}
}
export async function stopSales(ctx:CrmCtx,ws:string,id:string,status:'paused'|'revoked'){
 const member=(await ctx.repo.listWorkspaces()).find(w=>w.id===ws)
 if(!member?.permissions?.includes('schema.manage'))throw new ApiError(403,'forbidden','Workflow management permission required.')
 const result=await adminClient(ctx.config).from('genius_workflow_grants').update({status,...(status==='revoked'?{revoked_at:new Date().toISOString()}:{})}).eq('id',id).eq('workspace_id',ws).in('status',['active','paused']).select('id').maybeSingle()
 if(result.error||!result.data)throw new ApiError(404,'workflow_not_found','No active recurring rule found.')
 return {ok:true,status}
}
const assertResult=(r:{error:unknown})=>{if(r.error)throw new Error('Recurring workflow store unavailable')}
const dealQuery=(db:DB,g:Grant,r:Revision)=>db.from('genius_sales_deals').select('*').eq('workspace_id',g.workspace_id).eq('lineage_id',r.lineage_id).eq('portal_id',g.portal_id).eq('grant_id',g.id)
async function runLease(db:DB,l:Lease){
 const now=Date.now(),gr=await db.from('genius_workflow_grants').select('*').eq('id',l.grant_id).eq('workspace_id',l.workspace_id).single()
 assertResult(gr);const g=gr.data as Grant
 const rr=await db.from('genius_workflow_revisions').select('*').eq('id',g.revision_id).eq('workspace_id',l.workspace_id).single()
 assertResult(rr);const rev=rr.data as Revision, d=SalesDefinition.parse(rev.definition)
 const {ownerCtx}=await import('./intake')
 const ctx=await ownerCtx({id:l.grant_id,owner_user_id:g.approver})
 await requireAccess(ctx,l.workspace_id)
 const cfgs=await bindings(ctx,l.workspace_id,d)
 const effectiveRule={...d.rule,activatedAtMs:Math.max(d.rule.activatedAtMs,Date.parse(g.created_at))}
 const st={watermarkMs:l.watermark_ms,lastOkMs:l.last_ok_ms},window=nextPoll(st,now,3600_000)
 if(window){
  // Include the settling window so missing fields can become eligible before the deadline.
  const rows=await readDeals(d,cfgs.get(d.source.server)!,Math.max(effectiveRule.activatedAtMs,Math.min(window.fromMs,st.watermarkMs-d.rule.settleWindowMs)),window.toMs)
  const advanced=advance(st,window,{allPagesRead:true,allStored:true,truncated:false},now)
  if(!await dbRpc<boolean>(db,'genius_sales_store_poll',{p_grant:g.id,p_lease:l.lease,p_rows:rows,p_watermark:advanced.watermarkMs,p_now:now}))throw new Error('Polling lease expired')
 }
 const q=await dealQuery(db,g,rev).in('state',d.externalWrites&&readServerEnv().SALES_RULE_EXTERNAL_WRITES==='1'?['waiting','ready']:['waiting']).order('checked_at',{ascending:true,nullsFirst:true}).order('deal_id').limit(20)
 assertResult(q)
 let rotation=l.rotation
 for(const row of (q.data??[]) as Deal[]){
  const facts=row.facts
  if(row.state==='waiting'){
   const verdict=judgeDeal(effectiveRule,facts,now)
   const owner=verdict.kind==='qualifies'?chooseOwner(effectiveRule,facts.ownerId,rotation):null
   const state=verdict.kind==='qualifies'?(owner?.kind==='review'?'review':'ready'):verdict.kind
   const chosen=owner&&owner.kind!=='review'?owner.ownerId:null, assign=owner?.kind==='assign'
   if(!await dbRpc<boolean>(db,'genius_sales_decide',{p_grant:g.id,p_lease:l.lease,p_deal:row.deal_id,p_state:state,p_owner:chosen,p_assign:assign}))throw new Error('Decision lease expired')
   if(assign)rotation++
   if(state!=='ready')continue
   row.owner_id=chosen;row.assign_owner=assign
  }
  // Default-off second gate for real outbound effects; read-only pilot can inspect decisions and reports.
  if(!d.externalWrites||readServerEnv().SALES_RULE_EXTERNAL_WRITES!=='1')continue
  await requireAccess(ctx,l.workspace_id)
  const states=new Map<string,string>()
  const pending=[...d.actions]
  while(pending.length){
   const idx=pending.findIndex(a=>a.dependsOn.every(dep=>states.has(dep)));if(idx<0)throw new Error('Dependency graph invalid')
   const a=pending.splice(idx,1)[0]
   if(a.kind==='assign'&&!row.assign_owner){states.set(a.kind,'verified');continue}
   if(a.dependsOn.some(dep=>states.get(dep)!=='verified')){states.set(a.kind,'blocked');continue}
   const key=effectKey({workspaceId:g.workspace_id,portalId:g.portal_id,lineageId:rev.lineage_id,dealId:row.deal_id,action:a.kind})
   const prior=await db.from('genius_workflow_effects').select('state').eq('effect_key',key).eq('workspace_id',g.workspace_id).maybeSingle()
   assertResult(prior)
   if(prior.data){states.set(a.kind,prior.data.state);continue}
   const vars={dealId:row.deal_id,ownerId:row.owner_id,contactId:facts.eligibleContactIds[0],amount:facts.amount,currency:facts.currency,dueDate:nextBusinessDay(zoned(now,d.rule.timeZone).ymd)}
   const args=bindingArgs(a.binding.arguments,vars)
   const allowed=await redeem(store(db,l.lease),{grantId:g.id,workspaceId:g.workspace_id,portalId:g.portal_id,tool:a.binding.server+'.'+a.binding.tool,effectKey:key,runKey:row.deal_id,definition:d})
   if(!allowed.ok){states.set(a.kind,'blocked');continue}
   let resultState='unknown'
   try{
    const r=await handleMcp(ctx,{op:'call',workspaceId:g.workspace_id,server:a.binding.server,tool:a.binding.tool,arguments:args},{approved:true,approvalId:key,servers:[cfgs.get(a.binding.server)!]})
    resultState=r.ok===true?'accepted':'unknown'
   }catch{/* Ambiguous reservation is never automatically replayed. */}
   const updated=await db.from('genius_workflow_effects').update({state:resultState,updated_at:new Date().toISOString(),attempts:1}).eq('effect_key',key).eq('workspace_id',g.workspace_id).eq('state','reserved')
   assertResult(updated);states.set(a.kind,resultState)
  }
  const complete=[...states.values()].every(s=>s==='accepted'||s==='verified')
  if(!await dbRpc<boolean>(db,'genius_sales_finish_deal',{p_grant:g.id,p_lease:l.lease,p_deal:row.deal_id,p_state:complete?'finished':'review'}))throw new Error('Finish lease expired')
 }
 // Private persisted digest, not an unverified outbound email. Report only completed time slots.
 const local=zoned(now,d.rule.timeZone)
 if(local.hour>=d.reportHour){
  const empty=buildReport(local.ymd,d.reportHour,d.rule.timeZone,[])
  const events=await db.from('genius_workflow_effects').select('effect_key,state,created_at,updated_at',{count:'exact'}).eq('grant_id',g.id).gt('updated_at',new Date(empty.startMs).toISOString()).lte('updated_at',new Date(empty.endMs).toISOString()).limit(5000)
  assertResult(events)
  const receipts=(events.data??[]) as Receipt[]
  if(events.count===null||events.count!==receipts.length||receipts.length===5000)throw new Error('Report limit reached')
  const outcomes=receipts.flatMap(e=>{
   const parts=e.effect_key.split(':'),step=parts.pop() as Outcome['step'],dealId=parts.slice(4).join(':')
   if(!['assign','task','slack','email'].includes(step))return []
   const state=(e.state==='reserved'||e.state==='dispatching'?'unknown':e.state) as Outcome['state']
   return [{dealId,step,state,atMs:Date.parse(e.updated_at)}]
  })
  const report=buildReport(local.ymd,d.reportHour,d.rule.timeZone,outcomes)
  const saved=await db.from('genius_sales_reports').upsert({report_key:reportKey(g.workspace_id,rev.lineage_id,report.key),workspace_id:g.workspace_id,grant_id:g.id,report},{onConflict:'report_key',ignoreDuplicates:true})
  assertResult(saved)
 }
}
export async function tickSalesRules(){
 const workspaces=(readServerEnv().SALES_RULE_WORKSPACES??'').split(',').map(s=>s.trim()).filter(Boolean)
 if(!workspaces.length)return {claimed:0,completed:0,failed:0}
 const db=adminClient(readConfig()),leases=await dbRpc<Lease[]>(db,'genius_sales_claim',{p_workspaces:workspaces,p_limit:2})
 let completed=0,failed=0
 for(const l of leases){
  let error:string|null=null
  try{await runLease(db,l);completed++}catch{error='poll_or_execution_blocked';failed++}
  await dbRpc(db,'genius_sales_release',{p_grant:l.grant_id,p_lease:l.lease,p_error:error,p_delay:error?300:60})
 }
 return {claimed:leases.length,completed,failed}
}
