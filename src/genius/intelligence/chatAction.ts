import { pickedApps, apps } from '#/genius/integrations'
import { isRecordList } from '../build/recordList'
import { requestsSchema } from '../build/requirements'
import { asksForNewCrm } from './claims'
import { vagueGoal } from './vague'
import { analyzeSpeechAct, bareDecision, grantsWrite, normalizeMessage } from './speechAct'

/**
 * Is a chat message an instruction to act on RECORDS, or to send an email or book a meeting? Those go to the data assistant (crm.ask),
 * which only proposes changes for approval. Requests about the DESIGN of the CRM (modules, fields, stages, automations) keep going to
 * the planner. Deterministic, and never a grant by itself: a question, a negated or hypothetical sentence is never an action.
 */
export type ActionKind = 'record' | 'email' | 'meeting'

/** what the app adds under the person's own words; everything before the first marker is the instruction */
const MARKER = /\n\n(?:You asked|Selected record|Data): /
const selected = (message: string) => /\n\nSelected record: /.test(message)

const POLITE = '(?:(?:please|pls|plz|kindly|(?:can|could|would|will) you)\\s+)*'
/** "email Ali: can we meet tomorrow?": what follows the colon is the email's text, not a question or an instruction to Genius */
const DICTATED = new RegExp(`^(${POLITE}(?:send\\s+(?:an?\\s+)?)?e-?mail\\s[^:?\\n]{1,80}|[^:?\\n]{1,80}\\be-?mail\\s+(?:karo|kar do|bhejo|bhej do)\\s*):\\s+\\S[\\s\\S]*$`, 'iu')

/** the instruction itself, without the answers, data, dictated text or picked record that travel with it */
export const actionText = (message: string): string => {
  // @app only names where to act: left in, it hides the verb that starts the sentence ("@hubspot add ..." is not read as an instruction)
  const picks = pickedApps(message)
  const bare = picks.length ? message.replace(/(^|\s)@([a-z0-9_]+)\b/gi, (m, sp, n) => (picks.includes(n.toLowerCase()) ? sp : m)).replace(/^\s+/, '') : message
  const own = bare.split(MARKER)[0].trim().replace(DICTATED, '$1')
  return selected(message) ? `${own.replace(/([.?!]*)$/, ' (this record)$1')}` : own
}
/** A provider named first is the location of the action, like @app.
 * Strip only exact names at the beginning, not names embedded in a target or message body. */
export function scopedActionText(message:string, providers:readonly string[]):string {
  const text=actionText(message)
  const names=providers.flatMap(slug=>[slug, apps.find(a=>a.slug===slug)?.name??slug]).filter(Boolean).sort((a,b)=>b.length-a.length)
  for(const name of names){
    const escaped=name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
    const prefix=new RegExp('^(?:(?:in|on|via|using|with)\\s+)?'+escaped+'(?=[, :]|$)[, :]+','i')
    if(prefix.test(text))return text.replace(prefix,'').trim()
  }
  return text
}
/** only the person's words: the question they were asked can quote record names, so it never counts as something they said */
export const ownWords = (message: string): string => message.replace(/^You asked: .*$/gm, '')

export const withAnswer = (request: string, question: string, answer: string) => `${request}\n\nYou asked: ${question.split('\n')[0].slice(0, 300)}\nMy answer: ${answer}`
export const withSelected = (request: string, records: string[]) => `${request}\n\nSelected record: ${records.join('; ')}`
export const withData = (module: string, data: string) => `Add this data to the ${module} module as records\n\nData: ${data}`

const PLURALS = '(?:leads|contacts|deals|customers|clients|companies|accounts|tasks|products|orders|invoices|projects|employees|students|patients|vendors|suppliers|tickets|candidates|opportunities|activities|notes)'
/** "to the Contacts module", "Leads module mein": where a record goes, not a module being designed */
const LOCATION = /\b(?:to|in|into|from|inside|of)\s+(?:the\s+|my\s+|our\s+)?(?:[\p{L}\p{N}_&-]+\s+){1,3}modules?\b|\b[\p{L}\p{N}_&-]+\s+modules?\s+(?:mein|me|main|se|ka|ki|ke)\b/gu
const DESIGN = /\b(modules?|fields?|columns?|dashboards?|pipelines?|workflows?|automations?|forms?|views?|crm|widgets?|reports?|tables?|database|rules?|calculations?|formulas?|layout|theme|logo|font|menu|sidebar|pages?|settings?|buttons?|roles?|permissions?|sections?|tabs?|dropdowns?|options?|choices?|merge|dedupe|de-?duplicate|duplicates?|agents?|integrations?|app|system|templates?|data ?flows?|structure|schema)\b|ماڈیول|فیلڈ|ڈیش ?بورڈ|پائپ ?لائن|ورک ?فلو|آٹومیشن|فارم/u
const DESIGN_PHRASES = [
  /\b(?:add|create|make|insert|rename|delete|remove|reorder)\s+(?:(?:a|an|the|new|another|more)\s+)*stages?\b/u,
  /\bstages?\s+(?:called|named|add|bana|banao|create)\b/u,
  /\b(?:required|mandatory|optional|unique|read-?only|hidden)\b/u,
  new RegExp(`^(?:please\\s+)?(?:create|build|make|set ?up|add)\\s+(?:(?:a|an|the|my|new)\\s+)*${PLURALS}(?:\\s*(?:,|and|&|aur)\\s*(?:the\\s+)?${PLURALS})*\\s*[.!]*$`, 'u'),
  new RegExp(`^(?:please\\s+)?(?:add|create)\\s+(?:(?:a|an|the|new)\\s+)*(?:name|email|phone|mobile|city|country|address|status|date|birthday|priority|amount|budget|source|owner|age|website|gender|salary)(?:\\s+\\w+)?\\s+(?:to|in|on|for)\\s+(?:(?:the|all|every|my|our)\\s+)*${PLURALS}\\s*[.!]*$`, 'u'),
]
/** "set the city of all customers in Karachi", "sab leads ko Won kar do": one change to every record that fits, which the planner makes as one step */
const EVERY = new RegExp(`\\b(?:all|every|each|sab|saare|saari|sari|tamam)\\s+(?:(?:the|my|our|of)\\s+)*(?!(?:these|those|following)\\b)(?:[\\p{L}\\p{N}-]+\\s+)?${PLURALS.replace('(?:', '(?:(?:lead|contact|deal|customer|client|company|account|task|product|order|invoice|project|vendor|supplier|ticket)|')}\\b`, 'u')
const ADDS = /\b(?:add|create|insert|import|register|save|daal\w*|bana\w*)\b/u
/** something that should keep happening on its own is an automation, which the planner designs */
const RECURRING = /\b(whenever|automatically|automate|every time|each time|as soon as|jab bhi|jab koi|jaise hi|hote hi|har (?:roz|din|hafte|mahine)|every (?:day|week|month|morning|new)|daily)\b/u
/** switches and history belong to the app, not to a record */
const APP_VERB = /^(?:please\s+)?(?:undo|revert|restore|import|export|configure|implement|enable|disable|activate|deactivate|turn (?:on|off)|switch (?:on|off)|publish|generate|build|connect (?:to )?(?:shopify|stripe|slack|google|zoom|gmail|whatsapp|github|hubspot|notion))\b/u

const EMAIL = /\b(e-?mail|mail|send|bhej\w*|invite)\b|ای ?میل|بھیج/u
const MEETING = /\b(meeting|meet|appointment|zoom|google meet|call|demo|follow-?up)\b|میٹنگ|ملاقات/u
const BOOK = /\b(book|schedule|reschedule|set ?up|arrange|fix|rakh\w*|cancel)\b|شیڈول|رکھ|بک/u

/** a sentence that is plainly "contact this person": the report, page or dashboard in it is the subject, not something to design */
const NOT_DESIGN = '(?!(?:\\S+\\s+)?(?:address|button|modules?|fields?|columns?|templates?|forms?|pages?|workflows?|automations?|integrations?|views?|reports?|dashboards?|settings?|notifications?)\\b)'
const CONTACTING = [
  // "email Ali the report", "send ali@x.com the link"
  new RegExp(`^${POLITE}(?:e-?mail|mail|send)\\s+${NOT_DESIGN}[^\\s]+(?:\\s+[^\\s]+)?\\s+(?:the|a|an|our|my|this|his|her)\\s`, 'u'),
  // "email Ali about the report", "send Ali an email about ..."
  new RegExp(`^${POLITE}(?:(?:e-?mail|mail)\\s+${NOT_DESIGN}|send\\s+(?:\\S+\\s+){0,3}(?:an?\\s+)?e-?mail\\s+)(?:\\S+\\s+){0,4}(?:about|regarding|saying)\\s`, 'u'),
  // "book a meeting with Ali ... to review the dashboard"
  new RegExp(`^${POLITE}(?:book|schedule|arrange|set ?up|fix)\\s+(?:(?:a|an|the|my)\\s+)?(?:\\S+\\s+)?(?:meeting|call|demo|appointment)\\s+(?:with|on|at|for|tomorrow|today)\\s`, 'u'),
  // "Ali ko report ke baare mein email bhejo"
  /^\S+(?:\s+\S+)?\s+ko\s.*\be-?mail\s+(?:bhejo|bhej do|bhej dein|karo|kar do|kar dein|send karo|send kar do)\s*[.!]*$/u,
  // "Ali ke sath kal 3 baje app demo rakho"
  /^(?:(?:kal|aaj)\s+)?\S+(?:\s+\S+)?\s+(?:ke|k)\s+(?:sath|saath)\s.*\b(?:rakho|rakh do|rakh dein|book karo|book kar do|schedule karo|schedule kar do)\s*[.!]*$/u,
]
/** the person's own words name an address as the new value of a field ("uska email ali@x.com kar do") */
export const setsAddress = (text: string): boolean => { const t = normalizeMessage(text.replace(/[^\s,;<>()]+@[^\s,;<>()]+\.\w+/g, 'someone@example.com')); return VALUE_EMAIL.test(t) && !/\bsend\b|\bbhej/u.test(t) }
const VALUE_EMAIL = /(?:\b(?:ka|ki|ke|uska|uski|uske|iska|iski|iske|his|her|its|their)|'s)\s+e-?mail\s+(?:address\s+)?(?:(?:to|is|ko)\s+)?someone@example\.com\b/u
/** "update the status field of Ali to active": the word "field" there names a value of one record, it does not design a field */
const FIELD_VALUE = /\b(?:set|update|change|correct|edit)\s+(?:the\s+)?(?:[\p{L}\p{N}_-]+\s+){1,3}field\s+(?:of|for|on)\s+(?!(?:the\s+)?(?:[\p{L}\p{N}_-]+\s+)?modules?\b)(.+?)\s+(?:to|as|=)\s+\S/u
const DESIGN_VALUE = /\b(?:to|as)\s+(?:an?\s+)?(?:required|optional|mandatory|unique|hidden|read-?only|dropdown|text|number|date|currency|email|phone|checkbox\w*|multi\w*)\b/u
/** an instruction with a condition is not one to carry out now */
const CONDITIONAL = /^(?:if|unless|when|once)\b/u

export function actionRequest(message: string, o: { discussOnly?: boolean } = {}): ActionKind | null {
  if (o.discussOnly) return null
  // a pasted list is one plan with one approval (genius/build/recordList.ts), not a card per person
  if (isRecordList(message) || vagueGoal(message)) return null
  // an address is a value: "form@tables.com" says nothing about designing a form
  const text = actionText(message).replace(/[^\s,;<>()]+@[^\s,;<>()]+\.\w+/g, 'someone@example.com')
  const a = analyzeSpeechAct(text)
  if (!grantsWrite(a)) return null
  const t = normalizeMessage(text)
  // "Add Phone and City to Customers", "3 moduels bnao hr aik me 4 fileds": a design with concrete structure, even without the word "field"
  if (requestsSchema(text)) return null
  // an instruction with a named module is still about records; what is left decides whether something is being designed
  const value = FIELD_VALUE.exec(t)
  const oneValue = !!value && !DESIGN_VALUE.test(t) && !new RegExp(`\\b${PLURALS}\\b`, 'u').test(value[1])
  const rest = (oneValue ? t.replace(/\bfield\b/u, ' ') : t).replace(LOCATION, ' ')
  if (RECURRING.test(t) || APP_VERB.test(t) || CONDITIONAL.test(t)) return null
  const contacting = !/\b(?:when|once|after|jab)\b/u.test(t) && CONTACTING.some((re) => re.test(t))
  if (!contacting && (asksForNewCrm(text) || DESIGN.test(rest) || DESIGN_PHRASES.some((re) => re.test(t)) || a.capability === 'automation')) return null
  if (EVERY.test(t) && !contacting && !ADDS.test(t) && !/\be-?mail (?:all|every|to)\b|\bsend\b|\bbhej/u.test(t)) return null
  if (MEETING.test(t) && BOOK.test(t)) return 'meeting'
  // "uska email ali@x.com kar do": the address is the new value of a field, nobody is written to
  if (setsAddress(t)) return 'record'
  // "change Ali's email to ..." is a record; "email Ali ..." and "send ..." are an email
  if (EMAIL.test(t) && !/\b(change|update|set|edit|correct|add|create|save|remove|delete|badal\w*|badlo)\b|تبدیل|اپ ?ڈیٹ/u.test(t)) return 'email'
  return 'record'
}
export const isChatAction = (message: string, o: { discussOnly?: boolean } = {}): boolean => actionRequest(message, o) !== null

/** can this message be the answer to a question about a waiting instruction? A new instruction, a question or a "no" is not */
export function answersQuestion(message: string): boolean {
  const t = normalizeMessage(message)
  if (!t || message.length > 400 || bareDecision(t) === 'reject' || /\?\s*$/.test(t)) return false
  const a = analyzeSpeechAct(message)
  return !a.negated && !a.hypothetical && a.route === 'conversation' && a.act !== 'ask_how' && a.act !== 'recommend' && a.act !== 'recall' && !/^(what|why|how|when|where|who|kya|kyun|kaise|kab|hi|hello|hey|salam|thanks|thank you)\b/u.test(t)
}
