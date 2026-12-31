import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
const mocks=vi.hoisted(()=>({prepare:vi.fn(),settle:vi.fn(),begin:vi.fn(),finish:vi.fn(),generate:vi.fn(),prime:vi.fn()}))
vi.mock('#/server/genius/summaryCache',()=>({prepareSummaryCache:mocks.prepare,settleSummaryCache:mocks.settle}))
vi.mock('#/server/studioGate',()=>({beginStudio:mocks.begin,finishStudio:mocks.finish}))
vi.mock('#/genius/server/handlers',()=>({generateHandler:mocks.generate}))
vi.mock('#/server/env',()=>({primeRuntimeConfig:mocks.prime}))
vi.mock('#/genius/server/env',()=>({readServerEnv:()=>({})}))
vi.mock('#/genius/supabaseConfig',()=>({getSupabaseConfig:()=>({url:'https://fixture.local',anonKey:'mock'})}))
import {generateStream,generateBilled} from '#/server/genius/generate'
import {GenerateWire} from '#/genius/ai/wire'
const w=()=>GenerateWire.parse({workspaceId:'w',correlationId:'summary-test',operation:'question',kind:'answer',mode:'generate',tier:'fast',discussOnly:true,isolatedAnswer:true,summaryCache:{kind:'dashboard',resourceId:'d',fingerprint:'a'.repeat(64)},variable:{request:'Summarize',data:{facts:[]}}})
const request=()=>new Request('https://fixture.local',{headers:{authorization:'Bearer fixture-token'}})
const saved={ok:true,envelope:{status:'ok',answer:'Saved summary'},provider:'gemini',calls:0,usage:{inputTokens:0,outputTokens:0,cachedTokens:0},models:[],attempts:0,escalated:false,latencyMs:0}
async function terminal(r:Response){return (await r.text()).trim().split('\n').map(x=>JSON.parse(x)).find(x=>x.result)?.result}
beforeEach(()=>{for(const f of Object.values(mocks))f.mockReset();mocks.prime.mockResolvedValue(undefined);mocks.settle.mockResolvedValue(undefined);mocks.finish.mockResolvedValue(undefined)})
afterEach(()=>vi.unstubAllEnvs())
describe('cached isolated summaries avoid model and credit calls through actual generate entrypoints',()=>{
 it('cache hit returns same wire response to the streaming client without reserving credits',async()=>{
  mocks.prepare.mockResolvedValue({kind:'hit',result:saved})
  expect(await terminal(await generateStream(request(),w()))).toEqual(saved)
  expect(mocks.begin).not.toHaveBeenCalled();expect(mocks.generate).not.toHaveBeenCalled();expect(mocks.finish).not.toHaveBeenCalled()
  expect(await generateBilled(request(),w())).toEqual(saved);expect(mocks.begin).not.toHaveBeenCalled()
 })
 it('a claimed summary invokes existing billing and generation once, then saves the result',async()=>{
  const decision={kind:'claimed',context:{userId:'verified'},claim:{lease:'token'}}
  mocks.prepare.mockResolvedValue(decision);mocks.begin.mockResolvedValue({ok:true});mocks.generate.mockResolvedValue({...saved,calls:1})
  expect(await terminal(await generateStream(request(),w()))).toMatchObject({ok:true,calls:1});expect(mocks.generate).toHaveBeenCalledOnce();expect(mocks.begin).toHaveBeenCalledOnce()
  expect(mocks.settle).toHaveBeenCalledWith(decision,expect.objectContaining({ok:true,calls:1}));expect(mocks.finish).toHaveBeenCalledWith({ok:true},'success',expect.anything())
 })
 it('busy/permission block returns safe response with no generation, a billing refusal frees claim',async()=>{
  mocks.prepare.mockResolvedValue({kind:'blocked',failure:{ok:false,code:'unavailable',message:'Already generating',retryable:true}})
  expect(await terminal(await generateStream(request(),w()))).toMatchObject({ok:false,retryable:true});expect(mocks.begin).not.toHaveBeenCalled();expect(mocks.generate).not.toHaveBeenCalled()
  const decision={kind:'claimed',context:{},claim:{lease:'token'}};mocks.prepare.mockResolvedValue(decision);mocks.begin.mockResolvedValue({ok:false,failure:{ok:false,code:'insufficient_credits'}})
  expect((await generateStream(request(),w())).status).toBe(402);expect(mocks.settle).toHaveBeenCalledWith(decision);expect(mocks.generate).not.toHaveBeenCalled()
 })
})
