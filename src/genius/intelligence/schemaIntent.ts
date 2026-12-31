import { analyzeSpeechAct, grantsWrite, normalizeMessage } from './speechAct'
import { pickedApps, integrationNames, apps } from '#/genius/integrations'
import { normalizeBuildText } from '../build/requirements'

const artifact = /\b(?:modules?|objects?|tables?|fields?|columns?|forms?|relationships?|lookup fields?|related lists?)\b/i
const change = /\b(?:add|create|build|make|design|insert|rename|edit|update|change|remove|delete|configure|link|connect|include|need|want|should have|must have|chahiye|bnao|banao|bana\s+do|krdo|kar\s+do|karo|lagao)\b/i
const recordValue = /\b(?:set|update|change|edit|correct)\b[^\n.!?]*\bfield\s+(?:of|for|on)\s+[^\n.!?]+\s+(?:to|as|=)\s+\S/i
const dataAction = /^\s*(?:(?:please|now|also|can you|could you)\s+)*(?:send|email|mail|book|schedule|list|show|count|find|import)\b|\b(?:add|create|update|delete|remove|import)\s+(?:a\s+|an\s+|the\s+|new\s+|these\s+|all\s+)*(?:records?|rows?|entries|contacts?|candidates?)\s+(?:to|in|into|from|inside)\b/i

/** Route instructions about the native schema to the reviewable builder, not the record assistant.
 * Named external destinations and explicit @ selections always win; a provider name in a field label is not a destination. */
export function nativeSchemaDirective(message: string): boolean {
  const own=message.split(/\n\n(?:You asked|Selected record|Data): /)[0].trim()
  const t=normalizeBuildText(normalizeMessage(own))
  if (!artifact.test(t) || !change.test(t) || pickedApps(own).length || dataAction.test(t) || recordValue.test(t)) return false
  const speech=analyzeSpeechAct(own)
  if (speech.negated || speech.hypothetical || speech.act==='ask_how' || speech.act==='recommend' || /^(?:what|why|how|which|who|when|where|explain|show|list|count|does|is it|should i|should we|kya hai|kaise|kyun)\b/i.test(t)) return false
  for (const slug of integrationNames(own)) {
    const a=apps.find(x=>x.slug===slug)
    for (const name of [slug,a?.name].filter((v):v is string=>!!v)) {
      const escaped=name.toLowerCase().replace(/[.*+?^\${}()|[\]\\]/g,'\\$&')
      if (new RegExp('(?:^|\\b)(?:in|on|via|using|with|from|inside)\\s+(?:my\\s+|our\\s+|the\\s+)?'+escaped+'(?:\\s+(?:app|crm|workspace|account))?(?:\\s+(?:contacts?|companies|deals?|leads?|tickets?|objects?|records?|customers?|accounts?|opportunit(?:y|ies)|properties|fields?|tables?|boards?|lists?|tasks?|pages?|forms?|pipelines?|databases?)(?:\\b))?(?:[.!?;,]|$)','i').test(t) ||
          new RegExp('^(?:(?:please|now)\\s+)*(?:(?:in|on|via|using|with|inside|use)\\s+)?(?:my\\s+|our\\s+|the\\s+)?'+escaped+'(?:[:,]|\\s+(?:to\\s+)?(?:add|create|build|update|edit|delete|rename|configure|make))','i').test(t)) return false
    }
  }
  // Record-oriented "add a candidate to the Candidates module" is not a schema change.
  if (/\b(?:add|create|register|insert)\b[^.!?]*\b(?:to|in|into)\s+(?:the\s+)?[\w -]+\s+module\b/i.test(t) && !/\b(fields?|columns?|relationships?|forms?|objects?|new module)\b/i.test(t)) return false
  return grantsWrite(speech) || /^(?:(?:please|now|also|can you|could you|would you|i want to|i need to)\s+)*(?:add|create|build|make|design|rename|edit|update|change|remove|delete|configure|link|connect)\b/i.test(t) || /\b(?:need|want|should have|must have|chahiye|bnao|banao|bana\s+do|krdo|kar\s+do|karo|lagao)\b/i.test(t)
}
