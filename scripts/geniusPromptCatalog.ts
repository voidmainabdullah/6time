import { staticPrefix, type ResponseKind } from '#/genius/ai/ai-core'
import { PROMPT_INTEGRITY_RULES, PROMPT_PURIFIER_VERSION } from '#/genius/intelligence/promptPurifier'
import { definePrompt, promptManifest } from '#/server/ai/prompt'
import { CHAT_DEFER_PROMPT, CHAT_GENERAL_PROMPT, ROUTER_PROMPT } from '#/server/ai/fast'
import { DATA_PROMPT_VERSION, DATA_SYSTEM_PROMPT } from '#/server/genius/assistant'
import { PROPOSE_PROMPT } from '#/server/genius/propose'

/** MVP prompt engineering catalog: references the actual code-owned static prompts used by the runtime.
 * Dynamic tool capabilities, workspace data, and specialist-specific instructions are intentionally excluded
 * from the fingerprint. No change of model or instruction is made by importing this manifest. */
const structuredKinds: ResponseKind[] = ['blueprint','patch','answer','queryspec','fragment','config','extract','operate','extend','route']
export const GENIUS_PROMPTS = Object.freeze([
  definePrompt('genius.prompt-integrity',PROMPT_PURIFIER_VERSION,'text',PROMPT_INTEGRITY_RULES),
  ...structuredKinds.flatMap(kind=>['generate','repair'].map(mode=>definePrompt(`genius.structured.${kind}.${mode}`,PROMPT_PURIFIER_VERSION,'json',staticPrefix(kind,mode as 'generate'|'repair')))),
  ROUTER_PROMPT, CHAT_GENERAL_PROMPT, CHAT_DEFER_PROMPT,
  definePrompt('genius.data-assistant', DATA_PROMPT_VERSION, 'tools', DATA_SYSTEM_PROMPT),
  definePrompt('genius.schema-proposal', '1.2.0', 'json', PROPOSE_PROMPT),
])
export const geniusPromptManifest = () => promptManifest(GENIUS_PROMPTS)
