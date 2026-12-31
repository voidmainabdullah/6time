import { analyzeSpeechAct, grantsWrite, normalizeMessage } from './speechAct'
import { splitIntentClauses } from './compoundIntent'

/** A future CRM rule is not an immediate email/record action, even if a provider is named.
 * This only selects a planning lane; it never authorizes a future delivery. */
const FUTURE = /\b(?:when(?:ever)?|each time|every time|as soon as|once|jab(?: bhi| koi)?|jaise hi|hote hi|hone (?:par|pe))\b/iu
const ENTITY = /\b(?:records?|rows?|entries?|candidates?|leads?|contacts?|deals?|customers?|clients?|invoices?|opportunities|stage|status|fields?|forms?|tasks?|tickets?|payments?|module)\b/iu
const EVENT = /\b(?:creat\w*|add\w*|updat\w*|chang\w*|mov\w*|delet\w*|submit\w*|enter\w*|reach\w*|hired|won|lost|due|hote?|ho jaye|ban\w*)\b/iu
const RULE = /\b(?:automations?|workflows?|triggers?|automate|auto[- ]?send|every (?:day|week|month|new)|daily|har (?:roz|din|hafte|mahine))\b/iu
const DESIGN_RULE = /\b(?:automation|workflow|trigger)s?\b/iu
const OUTBOUND = /\b(?:send|email|mail|message|post|notify|bhej\w*|sms|text)\b/iu
const CHANNELS: [string,RegExp][] = [
 ['email', /\b(?:send\b[^.?!;]{0,45}\b(?:e-?mail|mail)s?|(?:e-?mail|mail)s?\b[^.?!;]{0,35}\b(?:send|bhej\w*|karo|kar do)|welcome e-?mail|gmail\b[^.?!;]{0,30}\b(?:send|bhej\w*)|send\b[^.?!;]{0,30}\bgmail)\b/iu],
 ['WhatsApp', /\bwhats ?app\b/iu],
 ['SMS', /\b(?:sms|text message)s?\b/iu],
 ['Slack', /\bslack\b/iu],
]

export function workflowEventCue(t:string):boolean {
 const n=normalizeMessage(t)
 return FUTURE.test(n)&&ENTITY.test(n)&&EVENT.test(n)
}
export function workflowDefinitionCue(t:string):boolean {
 const n=normalizeMessage(t)
 return workflowEventCue(n) || (RULE.test(n)&&(ENTITY.test(n)||DESIGN_RULE.test(n)||OUTBOUND.test(n)))
}
export function requestsWorkflowDefinition(text:string):boolean {
 const bare=text.replace(/^\s*@[a-z0-9_]+\s+/i,'')
 const a=analyzeSpeechAct(bare)
 if(!grantsWrite(a)||!workflowDefinitionCue(text))return false
 // Named providers do not make a future event an immediate provider command.
 // The planner verifies what its signed workflow runtime actually supports.
 return a.capability==='automation' || DESIGN_RULE.test(text) || (FUTURE.test(text)&&ENTITY.test(text)&&EVENT.test(text))
}

/** Preserve the event predicate and its action together when splitting independent work.
 * The generic splitter separates at commas and "then"; don't let a subsequent
 * send/update leave the trigger and become an immediate action. */
export function workflowObjectives(request:string):string[] {
 const parts=splitIntentClauses(request)
 if(!requestsWorkflowDefinition(request))return parts
 const out:string[]=[]
 let lastRule=false
 for(const part of parts) {
   const starts=FUTURE.test(part)&&ENTITY.test(part)&&EVENT.test(part)
   const newRule=workflowDefinitionCue(part)&&(starts||DESIGN_RULE.test(part))
   if(!out.length||newRule||!lastRule||/[.!?;؛؟।]\s*$/.test(out.at(-1)??'')) {out.push(part);lastRule=workflowEventCue(part)}
   else out[out.length-1]+='\n'+part
 }
 return out
}

/** Explicitly unsupported future external writes. Do not convert an email to an in-app
 * notification or send immediately. Independent internal automation objectives remain plan-able. */
export function splitWorkflowLimitations(request:string):{request:string; limitations:string[]} {
 if(!requestsWorkflowDefinition(request))return {request,limitations:[]}
 const parts=workflowObjectives(request), kept:string[]=[], limitations:string[]=[]
 for(const part of parts) {
   const channels=CHANNELS.filter(([,re])=>workflowDefinitionCue(part)&&re.test(part)&&OUTBOUND.test(part)&&!/\b(?:do not|don't|never|without)\s+(?:send|email|mail|message)\b|\b(?:mail|email|message)\s+(?:mat|nahi)\b/i.test(part)).map(([channel])=>channel)
   if(channels.length)limitations.push(`Future ${channels.join('/')} delivery is not available in the signed CRM workflow runtime. This objective was not scheduled or sent: ${part.replace(/\s+/g,' ').slice(0,250)}.`)
   else kept.push(part)
 }
 return {request:kept.join('\n'),limitations}
}
