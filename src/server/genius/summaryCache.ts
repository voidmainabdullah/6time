import type { GenerateWire, GenerateResponse, TransportFailure } from '#/genius/ai/wire'
import { canonicalJson, sha256Hex } from '#/genius/service/sha256'
import { requireUser, type Ctx } from '#/server/context'
import { requireFeature } from '#/server/features'
import { ApiError } from '#/server/http'
import { redactSecrets } from '#/server/ai/redact'

interface Claim { context:Ctx; args:{p_workspace:string;p_user:string;p_kind:string;p_resource:string;p_digest:string}; lease:string }
export type SummaryCacheDecision = {kind:'none';context?:Ctx}|{kind:'claimed';claim:Claim;context:Ctx}|{kind:'hit';result:GenerateResponse}|{kind:'blocked';failure:TransportFailure}
const failure=(wire:GenerateWire,code:TransportFailure['code'],message:string,retryable:boolean):SummaryCacheDecision=>({kind:'blocked',failure:{ok:false,code,message,retryable,preservedRequest:wire.variable.request}})
export function summaryCacheDigest(wire:GenerateWire):string {
  return sha256Hex(canonicalJson({version:'summary-cache-v1',workspace:wire.workspaceId,kind:wire.summaryCache?.kind,resource:wire.summaryCache?.resourceId,scope:wire.summaryCache?.fingerprint,request:wire.variable.request,data:wire.variable.data}))
}
export const cacheableSummary=(w:GenerateWire)=>!!w.summaryCache&&w.isolatedAnswer===true&&w.discussOnly===true&&w.kind==='answer'&&w.operation==='question'&&w.mode==='generate'
const cacheUnavailable=(error:{code?:string;message?:string})=>error.code==='PGRST202'||error.code==='42883'||error.code==='42P01'
export async function prepareSummaryCache(request:Request,wire:GenerateWire,authenticate= requireUser,feature=requireFeature):Promise<SummaryCacheDecision>{
  if(!wire.summaryCache)return {kind:'none'}
  if(!cacheableSummary(wire))return failure(wire,'bad_request','Summary caching is only available for isolated read-only answers.',false)
  try{
    const context=await authenticate(request)
    const args={p_workspace:wire.workspaceId,p_user:context.userId,p_kind:wire.summaryCache.kind,p_resource:wire.summaryCache.resourceId,p_digest:summaryCacheDigest(wire)}
    const {data,error}=await context.admin.rpc('genius_summary_claim',args)
    if(error){if(cacheUnavailable(error))return {kind:'none',context};return failure(wire,'unavailable','Summary cache is temporarily unavailable.',true)}
    const row=data as {state?:unknown;answer?:unknown;lease?:unknown}|null
    if(row?.state==='hit'&&typeof row.answer==='string'&&row.answer.length>0&&row.answer.length<=2000){
      // Existing entitlement still applies. A saved summary consumes zero model calls and no AI credits.
      await feature(context,context.userId,'studio_ai')
      return {kind:'hit',result:{ok:true,envelope:{status:'ok',answer:row.answer},provider:'gemini',calls:0,attempts:0,latencyMs:0,usage:{inputTokens:0,outputTokens:0,cachedTokens:0},models:[],escalated:false}}
    }
    if(row?.state==='uncached')return {kind:'none',context}
    if(row?.state==='claimed'&&typeof row.lease==='string')return {kind:'claimed',context,claim:{context,args,lease:row.lease}}
    if(row?.state==='busy')return failure(wire,'summary_pending','This summary is already being generated. It will be reused when ready.',true)
    if(row?.state==='denied')return failure(wire,'bad_request','This summary is not accessible with your current workspace permissions.',false)
    return failure(wire,'unavailable','Summary cache could not confirm its state.',true)
  }catch(e){
    if(e instanceof ApiError){const code=e.status===401?'auth_required':e.code==='feature_unavailable'?'feature_unavailable':e.code==='setup_required'?'setup_required':'unavailable';return failure(wire,code,e.message,e.status>=500)}
    return failure(wire,'unavailable','Could not verify the summary cache.',true)
  }
}
export async function settleSummaryCache(decision:SummaryCacheDecision,result?:GenerateResponse|TransportFailure):Promise<void>{
  if(decision.kind!=='claimed')return
  const {context,args,lease}=decision.claim
  const text=result?.ok&&result.envelope.status==='ok'?result.envelope.answer?.trim().slice(0,2000)||null:null
  // Don't persist credential-like output even if a provider ignored the summary contract.
  const answer=text&&!redactSecrets(text).redacted?text:null
  try{await context.admin.rpc('genius_summary_settle',{...args,p_lease:lease,p_answer:answer})}catch{/* lease expires, no stale answer is returned */}
}
