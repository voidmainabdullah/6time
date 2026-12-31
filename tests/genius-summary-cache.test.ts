import {describe,expect,it,vi} from 'vitest'
import {GenerateWire} from '#/genius/ai/wire'
import {cacheableSummary,prepareSummaryCache,settleSummaryCache,summaryCacheDigest} from '#/server/genius/summaryCache'
import type {Ctx} from '#/server/context'
const wire=()=>GenerateWire.parse({workspaceId:'w',correlationId:'corr_summary',operation:'question',kind:'answer',mode:'generate',tier:'fast',discussOnly:true,isolatedAnswer:true,summaryCache:{kind:'dashboard',resourceId:'dashboard',fingerprint:'a'.repeat(64)},variable:{request:'Summarize visible facts',data:{facts:[{label:'Count',value:'3'}]}}})
const req=new Request('https://fixture.local/api/genius/turn')
const stub=(data:unknown,error:unknown=null)=>{
 const rpc=vi.fn(async()=>({data,error}));const ctx={userId:'verified_actor',admin:{rpc}} as unknown as Ctx
 return {rpc,auth:vi.fn(async()=>ctx),feature:vi.fn(async()=>({gate:{allowed:true}})) as never}
}
describe('exact private summary cache server API',()=>{
 it('hashes the actual data and prompt, not just the claimed client fingerprint; stable across request IDs',()=>{
   const a=wire();expect(cacheableSummary(a)).toBe(true)
   expect(summaryCacheDigest({...a,correlationId:'different'})).toBe(summaryCacheDigest(a))
   expect(summaryCacheDigest({...a,variable:{...a.variable,data:{facts:[{label:'Count',value:'4'}]}}})).not.toBe(summaryCacheDigest(a))
   expect(summaryCacheDigest({...a,workspaceId:'other'})).not.toBe(summaryCacheDigest(a))
 })
 it('returns cache hit with zero model usage and verified user/plan entitlement',async()=>{
   const x=stub({state:'hit',answer:'Saved analysis'})
   const r=await prepareSummaryCache(req,wire(),x.auth,x.feature)
   expect(r).toMatchObject({kind:'hit',result:{ok:true,envelope:{answer:'Saved analysis'},calls:0,usage:{inputTokens:0,outputTokens:0,cachedTokens:0}}})
   expect(x.rpc).toHaveBeenCalledWith('genius_summary_claim',expect.objectContaining({p_user:'verified_actor',p_workspace:'w'}));expect(x.feature).toHaveBeenCalledOnce()
 })
 it('blocks non-isolated, denied, busy, malformed; pre-migration falls back',async()=>{
   const x=stub({state:'claimed',lease:'lease'});expect(await prepareSummaryCache(req,{...wire(),discussOnly:false},x.auth,x.feature)).toMatchObject({kind:'blocked',failure:{code:'bad_request'}});expect(x.auth).not.toHaveBeenCalled()
   for(const state of ['denied','busy','unexpected']) {const x=stub({state});expect(await prepareSummaryCache(req,wire(),x.auth,x.feature)).toMatchObject({kind:'blocked'})}
   const unmigrated=stub(null,{code:'PGRST202'});expect(await prepareSummaryCache(req,wire(),unmigrated.auth,unmigrated.feature)).toMatchObject({kind:'none'})
 })
 it('settles only exact lease and avoids persisting credential-like output',async()=>{
   const x=stub({state:'claimed',lease:'lease'}),r=await prepareSummaryCache(req,wire(),x.auth,x.feature)
   expect(r.kind).toBe('claimed')
   const result={ok:true,provider:'gemini',envelope:{status:'ok',answer:'Count is 3.'},calls:1,attempts:1,latencyMs:10,usage:{inputTokens:1,outputTokens:1,cachedTokens:0},models:[],escalated:false} as const
   await settleSummaryCache(r,{...result,models:[]});expect(x.rpc).toHaveBeenLastCalledWith('genius_summary_settle',expect.objectContaining({p_lease:'lease',p_answer:'Count is 3.'}))
   await settleSummaryCache(r,{...result,models:[],envelope:{status:'ok',answer:'API key is sk-abc123456789'}});expect(x.rpc).toHaveBeenLastCalledWith('genius_summary_settle',expect.objectContaining({p_answer:null}))
 })
})
