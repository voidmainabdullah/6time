import { setsAddress } from './chatAction'

/**
 * What Genius can do in this workspace right now, stated from the permissions, connections and modes in force. The same facts go into
 * the prompts and correct a reply that says otherwise: "I can't modify fields" is wrong whenever the planner can.
 */
export interface Able {
  permissions: readonly string[]
  discussOnly?: boolean
  fullAccess?: boolean
  /** undefined: not known in this lane, so nothing is claimed about it */
  email?: boolean
  meetings?: boolean
  external?: readonly string[]
}
const has = (a: Able, ...p: string[]) => p.some((x) => a.permissions.includes(x))
export const canDesign = (a: Able) => has(a, 'schema.manage', 'workflows.manage', 'dashboards.manage', 'views.manage')

export function capabilityNote(a: Able): string {
  const out: string[] = ['What this workspace allows right now (facts from the server; never claim less or more):']
  const need = a.discussOnly ? 'BLOCKED while Discuss Only is on (the user can switch it off)' : 'yes, each change waits for approval'
  const rec = [['add', 'records.create'], ['change', 'records.update'], ['delete', 'records.delete']].filter(([, p]) => has(a, p)).map(([w]) => w)
  const no = [['add', 'records.create'], ['change', 'records.update'], ['delete', 'records.delete']].filter(([, p]) => !has(a, p)).map(([w]) => w)
  if (rec.length) out.push(`- Records (${rec.join(', ')}): ${need}.`)
  if (no.length) out.push(`- Records (${no.join(', ')}): this user's role does not have permission.`)
  const design: [string,string][] = [['Modules, fields, dropdown options and calculations','schema.manage'],['Forms, views and pipelines','views.manage'],['Dashboards','dashboards.manage'],['Workflows','workflows.manage']]
  for (const [name, permission] of design) out.push(`- ${name}: ${has(a,permission)?need:"this user's role does not have permission"}.`)
  if(canDesign(a))out.push('- CRM design goes through the planner. Do not ask a user to repeat an instruction or learn a magic phrase. State only what is available in the current turn; a text answer does not create a plan or change data.')
  if (canDesign(a) && !a.fullAccess && !a.discussOnly) out.push('- Removing or archiving modules and fields, and switching workflows on: needs the Full access switch.')
  if (a.email !== undefined) out.push(`- Email: ${a.email ? need : 'not connected; it can be connected under Integrations'}.`)
  if (a.meetings !== undefined) out.push(`- Google Meet and Zoom meetings: ${a.meetings ? need : 'not connected; they can be connected under Meetings > Connections'}.`)
  if (a.external?.length) out.push(`- Connected outside services: ${a.external.join(', ')}.`)
  out.push('- Native actions do not include WhatsApp, SMS, calls, editing meetings or payment/invoice actions. If an exact connected-app tool is available, it may support these; use scoped discovery and approval. Otherwise say that operation is unavailable; do not silently substitute email.')
  return out.join('\n')
}

const EMAIL_ASK = /\b(?:e-?mail|mail)\b(?!\s+(?:address|field|column|id)\b)|ای ?میل|ईमेल/iu
const SEND = /\b(?:send|write|draft|reply|forward|bhej\w*|likh\w*|karo|kar do|kar dein)\b|بھیج|भेज/iu
const START = '^\\s*(?:(?:please|pls|now|ok|also|and|(?:can|could|would) you)\\s+)*'
const VIA_CHAT_APP = new RegExp(`${START}(?:whats ?app|sms|text)\\s+\\S|\\b(?:send|bhej\\w*|message|msg)\\b[^.?!\\n]{0,60}\\b(?:whats ?app|sms|text message)\\b|\\b(?:whats ?app|sms|text message)\\b(?!\\s+(?:number|field|column))[^.?!\\n]{0,60}\\b(?:send|bhej\\w*|karo|kar do|kar dein)\\b`, 'iu')
const PHONE = new RegExp(`${START}(?:call|phone|ring)\\s+(?!it\\b|this\\b|them\\b)\\S|\\bko\\s+(?:call|phone)\\s+(?:karo|kar do|kar dein|lagao)\\b`, 'iu')
const MOVE_MEETING = /\b(?:cancel|reschedule|postpone|move|delay)\b[^.?!\n]{0,40}\b(?:meeting|appointment|demo|zoom call)\b|\b(?:meeting|appointment)\b[^.?!\n]{0,40}\b(?:cancel|postpone|reschedule)\b/iu
const MONEY = new RegExp(`${START}(?:charge|refund|bill)\\s+\\S|\\b(?:collect|take)\\s+(?:a\\s+|the\\s+)?payment\\b`, 'iu')
const SEND_INVOICE = /\b(?:send|e-?mail|generate|issue|bhej\w*)\b[^.?!\n]{0,40}\binvoices?\b|\binvoices?\b[^.?!\n]{0,30}\b(?:send|bhej\w*|generate)\b/iu
const ADMITS = "(?:can(?:no|['’])t|cannot|can not|unable|not (?:able|available|supported|connected|possible|set up)|isn['’]t (?:connected|available|supported)|no (?:email|meeting|invoice)|nah?in? (?:kar|bhej|ho)|sakt[aei] nah?in?|needs? to be connected|connect (?:one|it|an?)|نہیں|नहीं)"
const says = (text: string, about: string) => new RegExp(`(?:${about})[^\\n]{0,160}${ADMITS}|${ADMITS}[^\\n]{0,160}(?:${about})`, 'iu').test(text)

/** is this message (or the lines just before it) about reaching someone, so that the connections have to be looked up? */
export const aboutContact = (text: string): boolean => EMAIL_ASK.test(text) || VIA_CHAT_APP.test(text) || /\b(?:meet(?:ing)?|zoom|call|send|invite|message|msg|bhej\w*)\b|मीटिंग|میٹنگ/iu.test(text)

/**
 * What the person asked for that cannot happen here, for the parts the reply leaves out. The model is told the same facts, but a reply that
 * drafts an email and forgets that nothing can send it is corrected by rule. `prepared`: a card for an email or a meeting is on screen.
 */
export function limitNotes(message: string, reply: string, a: { email?: boolean; meetings?: boolean; prepared?: boolean }): string[] {
  const out: string[] = []
  // a question about the past, or "don't email him", asks for nothing to be sent
  if (/^\s*(?:did|do|does|what|which|who|when|where|how|why|is|are|was|were|has|have|kya|kab|kaise)\b/iu.test(message) || /\b(?:don['’]?t|do not|never|mat)\b/iu.test(message)) return out
  const note = (asked: boolean, about: string, text: string) => { if (asked && !says(reply, about)) out.push(text) }
  const chatApp = VIA_CHAT_APP.test(message)
  const mail = !setsAddress(message) && (EMAIL_ASK.test(message) && SEND.test(message) || new RegExp(`${START}e-?mail\\s+\\S`, 'iu').test(message))
  note(chatApp, 'whats ?app|sms|text message', 'WhatsApp and SMS messages cannot be sent from this chat.')
  // offered in place of WhatsApp, or asked for: an email that cannot go out is said to be one
  if (a.email === false && !a.prepared) note(mail || (chatApp && EMAIL_ASK.test(reply)), 'e-?mail', 'Email is not connected, so no email can be sent. Connect it under Integrations > Email providers.')
  note(PHONE.test(message), 'call|phone', 'Genius cannot make phone calls.')
  const moving = MOVE_MEETING.test(message)
  note(moving, 'meeting|appointment|cancel|reschedul', 'Genius cannot move or cancel a meeting. Do it on the Meetings page.')
  if (a.meetings === false && !a.prepared && !moving) note(/\b(?:book|schedule|set ?up|arrange|rakh\w*)\b/iu.test(message) && /\b(?:meeting|zoom|google meet|video call|demo)\b/iu.test(message), 'meeting|zoom|google meet', 'No meeting service is connected, so no meeting can be booked. Connect Google Meet or Zoom under Meetings > Connections.')
  note(MONEY.test(message), 'payment|charge|refund|money|bill', 'Genius cannot charge, refund or collect money.')
  note(SEND_INVOICE.test(message), 'invoice', 'Genius cannot generate or send an invoice document. It can only save invoice details as a record.')
  return out
}

const THING = '(?:fields?|columns?|dropdowns?|options?|modules?|forms?|views?|dashboards?|pipelines?|workflows?|automations?|calculations?)'
const DENIAL = new RegExp(`[^.!?\\n]*\\b(?:i\\s+)?(?:can(?:no|['’])t|cannot|can not|am unable to|['’]m unable to|unable to|am not able to|['’]m not able to|do(?:n['’]t| not) have (?:the |a |any )?(?:ability|tools?|way|access|capability)(?: to)?)\\b[^.!?\\n]*\\b${THING}\\b[^.!?\\n]*[.!?]?`, 'giu')
const DENIAL_UR = new RegExp(`[^.!?\\n]*\\bmain\\b[^.!?\\n]*\\b${THING}\\b[^.!?\\n]*\\bnah?in?\\s+(?:kar|bana|badal|add kar)\\s*(?:sak\\w*)[^.!?\\n]*[.!?]?`, 'giu')
export const CAN_DESIGN = 'Supported CRM design changes can be changed here through a reviewed plan, subject to workspace permissions.'

/** a denial that is about a real limit (this field is missing, permission, Discuss Only, another product) is left alone */
const REAL = /permission|role|discuss|full access|read-?only|locked|system|because|until|without|which|while|already|does not exist|doesn['’]t exist|\b(?:find|see|tell|locate|read)\b/i
export const deniesDesign = (text: string): boolean => [...text.matchAll(DENIAL), ...text.matchAll(DENIAL_UR)].some((m) => !REAL.test(m[0]))

export function correctCapability(text: string, able: boolean): string {
  if (!able || !deniesDesign(text)) return text
  let said = false
  const fix = (s: string) => { if (REAL.test(s)) return s; if (said) return ''; said = true; return `${/^\s*/.exec(s)![0]}${CAN_DESIGN}` }
  return text.replace(DENIAL, fix).replace(DENIAL_UR, fix).replace(/[ \t]{2,}/g, ' ').trim()
}
