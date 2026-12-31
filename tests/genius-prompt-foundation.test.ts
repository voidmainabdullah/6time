import { describe, expect, it } from 'vitest'
import { definePrompt, promptManifest, composeSystem, staticPrefixOf } from '#/server/ai/prompt'
import { CHAT_DEFER_PROMPT, CHAT_GENERAL_PROMPT, ROUTER_PROMPT, CHAT_SYSTEM, CHAT_SYSTEM_GENERAL, ROUTER_SYSTEM } from '#/server/ai/fast'
import { sha256Hex } from '#/genius/service/sha256'
import { geniusPromptManifest } from '../scripts/geniusPromptCatalog'
import { runEval } from '#/genius/intelligence/eval/runner'

const prompts=[CHAT_DEFER_PROMPT,CHAT_GENERAL_PROMPT,ROUTER_PROMPT]
describe('code-owned prompt release foundation',()=>{
  it('versions the actual active fast-lane prompts',()=>{
    expect(prompts.map(p=>p.text)).toEqual([CHAT_SYSTEM,CHAT_SYSTEM_GENERAL,ROUTER_SYSTEM])
    expect(promptManifest(prompts)).toEqual(prompts.map(p=>({id:p.id,version:p.version,output:p.output,sha256:sha256Hex(p.text)})).sort((a,b)=>a.id.localeCompare(b.id)))
    expect(promptManifest(prompts)).toMatchSnapshot() // intentional prompt release: update version, run evals, review snapshot diff
    expect(JSON.stringify(promptManifest(prompts))).not.toContain('Classify the user message')
  })
  it('records chat, classifier, data, schema, shared integrity and structured prompt versions in the release manifest',()=>{
    expect(geniusPromptManifest()).toHaveLength(26)
    expect(geniusPromptManifest()).toMatchSnapshot()
  })
  it('keeps variable context outside the static fingerprint and rejects duplicate/invalid IDs',()=>{
    const p=definePrompt('genius.test','1.0.0','json','Stable instruction')
    expect(staticPrefixOf(composeSystem(p.text,['workspace A']))).toBe(p.text)
    expect(staticPrefixOf(composeSystem(p.text,['workspace B']))).toBe(p.text)
    expect(definePrompt(p.id,'1.0.1','json','Changed instruction').sha256).not.toBe(p.sha256)
    expect(()=>promptManifest([p,p])).toThrow('Duplicate prompt ID')
    expect(()=>definePrompt('invalid id','1','text','')).toThrow()
  })
  it('preserves offline no-unapproved-action baseline before further prompt tuning',()=>{
    const result=runEval()
    expect(result.distinct).toBeGreaterThanOrEqual(400)
    expect(result.falseWriteActivations).toEqual([])
    expect(result.falseConfirmations).toEqual([])
    expect(result.writeRecall).toBeGreaterThanOrEqual(.9)
  })
})
