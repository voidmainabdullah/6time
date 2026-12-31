import {integrationNames} from '#/genius/integrations'
import {analyzeSpeechAct, normalizeMessage} from '#/genius/intelligence/speechAct'
import {scopedActionText} from '#/genius/intelligence/chatAction'
import {intentClauses} from '#/genius/intelligence/compoundIntent'
/** Intent thinking: what kind of request is this, and what separate jobs does it contain. Rules first, no model call. */
export type Mode = 'question' | 'once' | 'recurring' | 'simulation'
export type StepKind = 'assign' | 'task' | 'slack' | 'email' | 'report' | 'read' | 'search' | 'analyze' | 'record' | 'schema' | 'dashboard' | 'calculate' | 'workflow' | 'integration' | 'message' | 'meeting' | 'payment' | 'verify' | 'other'
export interface SubTask { kind: StepKind; text: string; provider?: string; recurring: boolean; id:string; dependsOn:string[]; effect:'read'|'write'|'blocked'|'unknown'; conditional:boolean; providers:string[] }
export interface Understanding { mode: Mode; tasks: SubTask[]; ambiguities: { term: string; options: string[]; question: string }[]; provider: string[] }

const RECUR = /\b(whenever|every time|each time|every (day|week|month|morning|year)|(?:each|every) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|on (?:mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays)|daily|weekly|monthly|yearly|jab bhi|har (roz|din|hafta)|roz|rozana|automatic(ally)?)\b/i
const SIM = /\b(simulate|dry[- ]?run|what would happen|test it|pehle (test|check)|try without sending)\b/i
const QUESTION = /^\s*(what|why|how|when|where|which|who|is|are|can|could|kya|kyun|kaise|kab|kahan|kaun)\b|\?\s*$/i
const VERBS: [StepKind, RegExp][] = [
  ['assign', /\b(assign|owner|allot|assign kar|senior rep)\b/i],
  ['task', /\b(follow[- ]?up task|create (a )?task|task bana|reminder)\b/i],
  ['slack', /\b(slack|notify the sales team|team ko batao)\b/i],
  ['email', /\b(gmail|send (an? )?(personali[sz]ed )?(gmail |e-?mail )?follow[- ]?up|send (an? )?(personali[sz]ed )?e-?mail|email bhej|mail bhej)\b/i],
  ['report', /\b(daily report|report|digest|summary)\b/i],
]
const MORE: [StepKind,RegExp][]=[
 ['meeting',/\b(meeting|appointment|book|schedule|calendar event|conference)\b/i],['payment',/\b(payment|invoice|refund|charge|checkout)\b/i],
 ['message',/\b(message|sms|whatsapp|notify|send a text|post)\b/i],['dashboard',/\b(dashboard|widget)\b/i],['workflow',/\b(workflow|automation|trigger)\b/i],
 ['calculate',/\b(calculate|sum|average|total|formula|compute)\b/i],['analyze',/\b(analy[sz]e|metrics|analytics|insights)\b/i],['verify',/\b(verify|validate|audit|double check)\b/i],
 ['search',/\b(search|find|lookup|locate)\b/i],['read',/\b(list|show|get|fetch|read|check|view|dikhao|batao)\b/i],
 ['schema',/\b(module|field|schema|table|pipeline|form)\b/i],['record',/\b(record|contact|deal|lead|customer|account|row|company|stage|status)\b/i],['integration',/\b(connect|sync|transfer|import|export|download|upload|copy)\b/i],['email',/\b(email|mail)\b/i],
]

export function understand(text: string): Understanding {
  const t = text.trim()
  const recurring = RECUR.test(t)
  const provider=integrationNames(t)
  const whole=analyzeSpeechAct(provider.length?scopedActionText(t,provider):t,{externalApp:!!provider.length})
  const clauses=intentClauses(t,provider)
  const mode: Mode = SIM.test(t) || whole.hypothetical&&!recurring ? 'simulation' : recurring ? 'recurring' : QUESTION.test(t)&&whole.act!=='command'&&!clauses.some(c=>c.effect==='write') ? 'question' : 'once'
  const tasks:SubTask[]=[]
  for(const c of clauses){
    const normalized=normalizeMessage(c.text)
    if(c.ordinal===1&&c.conditional&&recurring&&!VERBS.some(([,re])=>re.test(normalized)))continue
    const explicitMail=/\b(?:email|mail)\b/i.test(normalized)&&/\b(?:send|draft|reply|forward|bhej|bhejo|bhejna|likho)\b/i.test(normalized)
    const specific=explicitMail?'email':VERBS.find(([,re])=>re.test(normalized))?.[0]
    const hit=specific??MORE.find(([,re])=>re.test(normalized))?.[0]??'other'
    if(hit==='other'&&c.effect==='unknown'&&clauses.length===1&&mode==='question')continue
    const names=integrationNames(c.text)
    const scoped=names.length?names:((hit==='slack'||hit==='email')&&provider.includes(hit==='slack'?'slack':'gmail')?[hit==='slack'?'slack':'gmail']:provider.length===1?provider:[])
    const id=`intent_${tasks.length+1}`
    tasks.push({id,dependsOn:tasks.length?[tasks[tasks.length-1].id]:[],kind:hit,text:c.text,recurring,provider:scoped[0],providers:scoped,effect:c.effect,conditional:c.conditional})
  }
  const ambiguities: Understanding['ambiguities'] = []
  if (/\b(new )?lead\b/i.test(t) && /hub ?spot/i.test(t))
    ambiguities.push({ term: 'lead', options: ['a new contact', 'a new deal', 'a HubSpot Lead record'], question: 'In HubSpot, which should count as a new lead: a new contact, a new deal, or a HubSpot Lead record?' })
  if (/\bsenior rep\b/i.test(t)) ambiguities.push({ term: 'senior rep', options: [], question: 'Which reps count as senior (a saved pool, or pick them)?' })
  return { mode, tasks, ambiguities, provider }
}
/** the single compact question to ask: only what the connected portal and saved rules could not settle */
export const nextQuestion = (u: Understanding, settled: string[]) => u.ambiguities.find((a) => !settled.includes(a.term))?.question ?? null
