import { beforeEach,expect,it,vi } from 'vitest'
import { generateHandler, resetServerLimiter } from '#/genius/server/handlers'
import { GenerateWire } from '#/genius/ai/wire'
import type { LLMProvider } from '#/genius/ai/provider'
const memory=vi.hoisted(()=>({recall:vi.fn(),after:vi.fn()}))
vi.mock('#/server/ai/studio',async orig=>({...await orig<typeof import('#/server/ai/studio')>(),studioRecall:memory.recall,studioAfter:memory.after}))
const wire=()=>GenerateWire.parse({workspaceId:'ws_test',correlationId:'corr_summary',operation:'question',kind:'answer',mode:'generate',tier:'fast',discussOnly:true,isolatedAnswer:true,variable:{request:'Summarize selected snapshot',data:{facts:[{label:'Stage',value:'Won'}]},memory:{private:'UNRELATED_CLIENT_MEMORY'},context:{s:'UNRELATED_CONTEXT'},project:{s:'UNRELATED_PROJECT'}}})
const calls:unknown[]=[]
const provider:LLMProvider={name:'mock',generate:async r=>{calls.push(r);return {json:{status:'ok',answer:'The selected stage is Won.',references:[]},usage:{inputTokens:10,outputTokens:2,cachedTokens:0},model:r.model,latencyMs:1,attempts:1,finishReason:'stop',structuredMode:'strict'}}}
const deps={env:{GEMINI_API_KEY:'mock',SUPABASE_SERVICE_ROLE_KEY:'mock_service'},supabase:{url:'https://example.supabase.co',key:'mock_public'},fetch:vi.fn(async()=>Response.json({id:'user_test'})) as unknown as typeof fetch,provider}
beforeEach(()=>{resetServerLimiter();calls.length=0;memory.recall.mockReset();memory.after.mockReset();memory.recall.mockResolvedValue({plan:{memoryBlock:'UNRELATED_RECALLED_MEMORY'}})})
it('isolated snapshot only sends request/data, skips recall and after-turn general memory',async()=>{
 const result=await generateHandler(deps,'aaaaaaaa.bbbbbbbb.cccccccc',wire());expect(result.ok).toBe(true);expect(calls).toHaveLength(1);const v=JSON.stringify(calls[0]);expect(v).toContain('Won');expect(v).not.toMatch(/UNRELATED_/);expect(memory.recall).not.toHaveBeenCalled();expect(memory.after).not.toHaveBeenCalled()
})
it('normal read-only answers retain existing memory behavior; invalid isolated request is refused before provider',async()=>{
 const result=await generateHandler(deps,'aaaaaaaa.bbbbbbbb.cccccccc',{...wire(),isolatedAnswer:false});expect(result.ok).toBe(true);expect(memory.recall).toHaveBeenCalledOnce();expect(memory.after).toHaveBeenCalledOnce();expect(JSON.stringify(calls[0])).toContain('UNRELATED_RECALLED_MEMORY')
 const bad=await generateHandler(deps,'aaaaaaaa.bbbbbbbb.cccccccc',{...wire(),discussOnly:false});expect(bad).toMatchObject({ok:false,code:'bad_request'});expect(calls).toHaveLength(1)
})
