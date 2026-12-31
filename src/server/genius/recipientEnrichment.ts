import { z } from 'zod'
import { integrationNames } from '#/genius/integrations'
import { normalizeMessage } from '#/genius/intelligence/speechAct'
import { understand } from '#/genius/salesRule/intent'
import { actionRequest, actionText, scopedActionText } from '#/genius/intelligence/chatAction'
import { RECIPIENT_CONTEXT_MARK, recipientAddress } from '#/genius/intelligence/recipientReply'
import { normName } from '#/genius/intelligence/names'
import { sha256Hex } from '#/genius/service/sha256'
import type { ConfirmationAuthority, ConfirmationClaims } from '#/genius/turn/confirmation'
import type { CrmModuleRow, CrmRecordRow } from '#/lib/crm/types'
import type { CrmRepository } from '#/server/crm/repository'
import { ApiError } from '#/server/http'
import { GeniusDataTools } from './dataTools'

/**
 * Single named CRM recipient only. Resolve through the authenticated repository, never history or model output.
 * A proof binds the clarification to a fresh exact CRM record, field, goal, actor and conversation;
 * it does not authorize any mutation and is not an approval card. All proposals still use their own signed review.
 */
const ScopeId = z.string().regex(/^[A-Za-z0-9_.:-]+$/).max(160)
const State = z.object({
  v: z.literal(1), goal: z.string().regex(/^[0-9a-f]{64}$/), thread: ScopeId.nullable(),
  moduleId: ScopeId, moduleVersion: z.number().int().nonnegative(),
  recordId: ScopeId, recordVersion: z.number().int().nonnegative(), fieldId: ScopeId.nullable(),
}).strict()
type RecipientState = z.infer<typeof State>
const Proof = z.object({ state: State, proof: z.string().min(1).max(2000) }).strict()
type Proof = z.infer<typeof Proof>
export interface RecipientScope { confirm: ConfirmationAuthority; threadId?: string; turnId?: string }
interface Field { id: string; label: string; name?: string; type: string }
export interface GroundedRecipient { row: CrmRecordRow; module: CrmModuleRow; label: string; email?: string; emailCount?: number; saveField?: Field }
export type RecipientLookup = { kind: 'found'; recipient: GroundedRecipient } | { kind: 'clarify'; question: string; candidates?: { id: string; label: string; module: string }[] } | { kind: 'none' }
const fields = (m: CrmModuleRow) => m.fields as unknown as Field[]
const binding = 'crm.recipientContext'
const preview = { title: 'Recipient clarification only', items: [{ id: 'context', tool: binding, summary: 'No change approved', destructive: false, changes: [] }] }
const encode = (x: Proof) => btoa(JSON.stringify(x)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const decode = (x: string): Proof => Proof.parse(JSON.parse(atob(x.replace(/-/g, '+').replace(/_/g, '/'))))
const safeLabel = (s: string) => s.replace(/[\r\n\t]/g, ' ').slice(0, 120)
const blank = (x: unknown) => x === undefined || x === null || x === ''
const goalOf = (s: string) => sha256Hex(s.trim())
const blocked = (message: string): never => { throw new ApiError(409, 'recipient_context_stale', message + ' Nothing was changed or sent.') }

/** Only an instruction to send a new message to a person is a direct recipient workflow.
 * Mailbox management, draft creation, replies, forwarding and filters are different
 * approved tool contracts; never force them through GMAIL_SEND_EMAIL. */
export function isDirectEmailSend(message:string):boolean {
  const text=scopedActionText(message,['gmail','outlook','zoho_mail','front','resend','sendgrid','postmark','mailgun'])
  if(!/\b(?:e-?mail|mail)\b/i.test(text))return false
  const lead=normalizeMessage(text).replace(/^(?:(?:please|pls|plz|kindly|now|also|can you|could you|would you)\s+)*/i,'')
  if(/^(?:draft|compose|write|reply|forward|archive|unarchive|delete|trash|untrash|remove|label|tag|star|unstar|mark|search|find|list|filter|update|edit|create (?:an? )?(?:email )?(?:draft|filter|label))\b/i.test(lead))return false
  if(/^send\s+(?:the|a|an|my|this|that)\s+(?:existing\s+)?(?:email\s+)?draft\b/i.test(lead))return false
  if(/^send\b|^(?:e-?mail|mail)\s+\S/i.test(lead))return true
  // common Roman-Urdu/Hinglish recipient + mail imperative; exclude mailbox-management verbs.
  return /\b(?:ko|to)\b/i.test(lead)&&/\b(?:e-?mail|mail)\s+(?:bhej\w*|send|karo|kar do|kar dein)\b/i.test(lead)
}

function namedTarget(message: string, modules: readonly CrmModuleRow[]): { name: string; moduleId?: string } | undefined {
  if (!isDirectEmailSend(message) || actionRequest(message) !== 'email' || /\b(?:all|everyone|every|multiple|both|each|bulk|batch|mass|saare|sare|sab|tamam)\b/i.test(message) || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(message)) return
  // Local CRM recipient resolution must not substitute a similarly named local record for an explicitly requested external CRM.
  if (integrationNames(actionText(message)).some(app => !['gmail','outlook','zoho_mail','front','resend','sendgrid','postmark','mailgun'].includes(app))) return
  if (understand(message).tasks.filter(t => t.effect === 'write' && !t.conditional).length > 1) return
  let t = actionText(message).replace(/\b(?:using|via|through|with)\s+(?:gmail|outlook|zoho(?: mail)?|resend|sendgrid|postmark|mailgun|front)\b/gi, '').trim()
  let mod: CrmModuleRow | undefined
  // A module name must be used as a location, not merely occur in a dictated email's content.
  for (const m of modules) {
    const q = m.name.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&')
    const where = new RegExp('\\b(?:in|from|inside|of)\\s+(?:the\\s+)?' + q + '(?:\\s+module)?\\b|\\b' + q + '(?:\\s+module)?\\s+(?:me|mein|main|se)\\b', 'i')
    if (where.test(t)) { if (mod) return; mod = m; t = t.replace(where, '').replace(/\s+/g, ' ').trim() }
  }
  const end = '(?=\\s+(?:about|regarding|saying|that|the|a|an|my|our|this|his|her|please|on|with|at|today|tomorrow|follow[ -]?up)\\b|[,:.!?]|$)'
  const polite = '(?:(?:please|pls|plz|kindly|can you|could you|would you)\\s+)*'
  const words = "([\\p{L}\\p{M}\\p{N}][\\p{L}\\p{M}\\p{N} ._'’-]{0,100}?)"
  const patterns = [
    new RegExp('^' + polite + 'send\\s+(?:\\S+\\s+){0,5}(?:e-?mail|mail)\\s+to\\s+' + words + end, 'iu'),
    new RegExp('^' + polite + 'send\\s+' + words + '\\s+(?:an?|the)\\s+(?:[\\p{L}\\p{M}-]+\\s+){0,5}(?:e-?mail|mail)\\b', 'iu'),
    new RegExp('^' + polite + 'send\\s+' + words + '\\s+(?:an?\\s+)?(?:e-?mail|mail)\\b', 'iu'),
    new RegExp('^' + polite + '(?:e-?mail|mail)\\s+(?:to\\s+)?' + words + end, 'iu'),
    new RegExp('^' + polite + words + '\\s+ko\\b.*\\b(?:e-?mail|mail)\\b', 'iu'),
  ]
  const name = patterns.map(p => p.exec(t)?.[1]).find(Boolean)?.trim()
  if (!name || /\b(?:and|or|aur|ya|him|her|them|it|me|myself|usko|isko|someone|somebody)\b/i.test(name)) return
  return { name, ...(mod ? { moduleId: mod.id } : {}) }
}

async function fieldAccess(repo: CrmRepository, ws: string, m: CrmModuleRow): Promise<Record<string, 'edit' | 'view' | 'hidden'> | null> {
  // Missing permission information is never grounds for enrichment. Authenticated DB applies the same field mask on reads.
  try { return await repo.myFieldAccess(ws, m.id) } catch { return null }
}

async function details(repo: CrmRepository, ws: string, m: CrmModuleRow, r: CrmRecordRow, label: string): Promise<GroundedRecipient> {
  const access = await fieldAccess(repo, ws, m)
  const emailFields = access ? fields(m).filter(f => f.type === 'email' && access[f.id] !== 'hidden') : []
  const valid = [...new Set(emailFields.flatMap(f => typeof r.data[f.id] === 'string' && recipientAddress(String(r.data[f.id])) === String(r.data[f.id]).trim() ? [String(r.data[f.id]).trim()] : []))]
  const emptyEditable = access ? emailFields.filter(f => (access[f.id] ?? 'edit') === 'edit' && blank(r.data[f.id])) : []
  return { row: r, module: m, label, emailCount: valid.length, ...(valid.length === 1 ? { email: valid[0] } : {}), ...(!valid.length && emptyEditable.length === 1 ? { saveField: emptyEditable[0] } : {}) }
}

export async function findEmailRecipient(repo: CrmRepository, ws: string, text: string): Promise<RecipientLookup> {
  // Avoid paying for a schema/read for ordinary messages, questions, automation, or direct manual addresses.
  if (!isDirectEmailSend(text) || actionRequest(text) !== 'email' || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(text)) return { kind: 'none' }
  const modules = ((await repo.snapshot(ws, null, 1)).modules ?? []).filter(m => !m.deletedAt)
  const target = namedTarget(text, modules)
  if (!target) return { kind: 'none' }
  const db = await repo.queryRecords(ws, target.moduleId ?? null, { search: target.name, limit: 50 })
  const tools = new GeniusDataTools(repo, ws)
  const want = normName(target.name)
  const candidates = db.records.flatMap(r => {
    const module = modules.find(m => m.id === r.moduleId)
    if (!module || r.deletedAt || r.archived || r.workspaceId !== ws || target.moduleId && r.moduleId !== target.moduleId) return []
    const label = tools.titleOf(module, r)
    const n = normName(label)
    return n === want || n.startsWith(want + ' ') ? [{ module, row: r, label }] : []
  })
  let selected = candidates.length === 1 && db.total <= db.records.length ? candidates[0] : undefined
  // An explicit answer to our disambiguation may select ONLY a record in the freshly read candidate set.
  // Do not trust a client-supplied candidate ID outside that set; an incomplete search remains ambiguous.
  if (!selected && candidates.length > 1 && db.total <= db.records.length) {
    const reply = /\nMy answer: ([^\n]+)$/.exec(text)?.[1]?.trim()
    const matches = reply ? candidates.filter(c => reply === c.row.id || reply === c.label + ' (' + c.module.name + ', record ' + c.row.id + ')' || normName(reply) === normName(c.label)) : []
    if (matches.length === 1) selected = matches[0]
  }
  if (!selected && (db.total > db.records.length || candidates.length > 1)) {
    const choices = candidates.slice(0, 6).map(c => ({ id: c.row.id, label: safeLabel(c.label), module: safeLabel(c.module.name) }))
    // No arbitrary first match when two records have the same name.
    return { kind: 'clarify', question: 'I found more than one possible CRM recipient' + (choices.length ? ': ' + choices.map((c,i)=> (i+1) + '. ' + c.label + ' (' + c.module + ')').join('; ') : '') + '. Which exact record should I use?', candidates: choices }
  }
  if (!selected) return { kind: 'clarify', question: 'I could not find ' + safeLabel(target.name) + ' as a unique readable CRM recipient. What email address should I use?' }
  const c = selected
  const grounded = await details(repo, ws, c.module, c.row, c.label)
  if ((grounded.emailCount ?? 0) > 1) return { kind: 'clarify', question: 'I found ' + safeLabel(c.label) + ' in ' + safeLabel(c.module.name) + ' with several email addresses. Which address should I use?' }
  return { kind: 'found', recipient: grounded }
}

export async function clarifyRecipient(scope: RecipientScope, userId: string, ws: string, original: string, r: GroundedRecipient): Promise<{ question: string; recipientContext: string; recipientRequest: string }> {
  const state: RecipientState = State.parse({ v: 1, goal: goalOf(original), thread: scope.threadId ?? null, moduleId: r.module.id, moduleVersion: r.module.version, recordId: r.row.id, recordVersion: r.row.version, fieldId: r.saveField?.id ?? null })
  const proof = await scope.confirm.issue({ principalId: userId, workspaceId: ws, capability: binding, args: state, preview })
  const question = 'I found ' + safeLabel(r.label) + ' in ' + safeLabel(r.module.name) + ", but I don't have a usable email address for this record. What's their email address so I can prepare the message?"
  return { question, recipientContext: encode({ state, proof: proof.token }), recipientRequest: original }
}

export function splitRecipientReply(message: string): { clean: string; encoded?: string; original?: string; address?: string } {
  const at = message.lastIndexOf(RECIPIENT_CONTEXT_MARK)
  if (at < 0) return { clean: message }
  const clean = message.slice(0, at)
  const encoded = message.slice(at + RECIPIENT_CONTEXT_MARK.length).trim()
  const answer = /\n\nYou asked: [^\n]*\nMy answer: ([^\n]+)$/.exec(clean)
  return { clean, encoded, ...(answer ? { original: clean.slice(0, answer.index), address: recipientAddress(answer[1]) } : {}) }
}

export async function resumeRecipient(repo: CrmRepository, scope: RecipientScope | undefined, userId: string, ws: string, message: string): Promise<{ original: string; clean: string; address: string; recipient: GroundedRecipient; claims: ConfirmationClaims } | undefined> {
  const input = splitRecipientReply(message)
  if (input.encoded === undefined) return undefined
  if (!scope || !input.original || !input.address || !input.encoded || input.encoded.length > 4000 || !/^[A-Za-z0-9_-]+$/.test(input.encoded) || actionRequest(input.original) !== 'email') return blocked('That recipient reply is incomplete. Ask for the email again.')
  let signed: Proof, claims: ConfirmationClaims
  try {
    signed = decode(input.encoded)
    if (signed.state.goal !== goalOf(input.original) || signed.state.thread !== (scope.threadId ?? null)) return blocked('That reply belongs to a different request or conversation. Ask for the email again.')
    claims = await scope.confirm.verify(signed.proof, { principalId: userId, workspaceId: ws, capability: binding, args: signed.state })
  } catch { return blocked('The recipient question has changed or expired. Ask for the email again.') }
  let row: CrmRecordRow, mod: CrmModuleRow
  try {
    ;[row, mod] = await Promise.all([repo.getRecord(ws, signed.state.recordId), repo.getModule(ws, signed.state.moduleId)])
  } catch { return blocked('That CRM record is no longer readable. Ask for the email again.') }
  if (row.workspaceId !== ws || mod.workspaceId !== ws || row.moduleId !== mod.id || row.deletedAt || row.archived || mod.deletedAt || row.version !== signed.state.recordVersion || mod.version !== signed.state.moduleVersion) return blocked('That CRM record changed since the question. Recheck its details.')
  // Re-resolve the original recipient, including new ambiguous records.
  const current = await findEmailRecipient(repo, ws, input.original)
  if (current.kind !== 'found' || current.recipient.row.id !== row.id || current.recipient.row.version !== row.version || current.recipient.module.id !== mod.id) return blocked('The intended CRM recipient is no longer unique. Recheck the record.')
  const r = await details(repo, ws, mod, row, current.recipient.label)
  if (r.email || (r.saveField?.id ?? null) !== signed.state.fieldId) return blocked('The email field or its permissions changed. Recheck the record.')
  return { original: input.original, clean: input.clean, address: input.address, recipient: r, claims }
}

/** Extract multiple destinations only from an explicit list immediately following 'to'.
 * Addresses in dictated message text, quoted material or subject are not recipients.
 * A single literal is understood as before; no expansion to CRM guesses here. */
export function explicitEmailRecipients(message: string): string[] {
  const address = '[^\\s@,;<>()[\\]:]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+'
  const all = [...new Set((actionText(message).match(new RegExp(address,'g'))??[]).flatMap(v=>recipientAddress(v)??[]))]
  if (!all.length) return []
  if (all.length===1) {
    const literal=all[0].replace(/[.*+?^\${}()|[\]\\]/g,'\\$&')
    const text=actionText(message)
    const explicit=new RegExp('(?:\\bto\\s+<?|\\b(?:e-?mail|mail|send)\\s+(?:an?\\s+e-?mail\\s+)?)'+literal+'(?=[>\\s,.!?;:]|$)','i').test(text) ||
      new RegExp('(?:^|\\s)'+literal+'\\s+(?:ko\\s+)?(?:e-?mail|mail)\\b','i').test(text)
    return explicit ? all : []
  }
  if (all.length > 20) return []
  const list = new RegExp('\\bto\\s+(' + address + '(?:(?:\\s*[,;]\\s*|\\s+(?:and|aur)\\s+)' + address + ')+)(?=\\s|[.!?]|$)','i').exec(actionText(message))
  if (!list) return []
  const chosen = (list[1].match(new RegExp(address,'g'))??[]).flatMap(v=>recipientAddress(v)??[])
  return chosen.length === all.length && new Set(chosen.map(x=>x.toLowerCase())).size === chosen.length && all.every(x=>chosen.includes(x)) ? chosen : []
}

/** Provider-specific direct-send contracts only; no drafts, forwarding, arbitrary recipients, CC or BCC. */
export function exactMcpEmailRecipient(tool: string, args: Record<string, unknown>, expected: string | readonly string[]): boolean {
  if (!['GMAIL_SEND_EMAIL', 'OUTLOOK_SEND_EMAIL', 'ZOHO_MAIL_MESSAGES_SEND_EMAIL', 'FRONT_SEND_MESSAGE', 'RESEND_SEND_EMAIL'].includes(tool)) return false
  const intended = typeof expected === 'string' ? [expected] : [...expected]
  if (!intended.length || intended.length>20 || new Set(intended.map(x=>x.toLowerCase())).size!==intended.length) return false
  const values: string[] = []
  let unsupported = false
  const walk = (x: unknown, depth: number) => {
    if (depth > 6 || !x || typeof x !== 'object' || Array.isArray(x)) return
    for (const [key, value] of Object.entries(x)) {
      const k = key.toLowerCase().replace(/_/g, '')
      if (/^(?:cc|bcc)(?:recipients?|emails?|addresses?)?$/.test(k)) { if (value && (!Array.isArray(value) || value.length)) unsupported = true; continue }
      if (['to', 'recipient', 'recipientemail', 'recipientaddress', 'toaddress', 'toaddresses', 'toemail', 'toemails', 'torecipients', 'recipients', 'recipientemails'].includes(k)) {
        const collect = (v: unknown) => {
          if (Array.isArray(v)) { for (const item of v) collect(item); return }
          if (typeof v === 'string') {
            // Some mail providers encode a To list as comma-separated literal addresses.
            // Reject display names and other free-form address syntax.
            const addresses = intended.length>1 ? v.split(',').map(x=>x.trim()) : [v.trim()]
            for(const literal of addresses){const address = recipientAddress(literal); if (address !== literal) unsupported = true; else values.push(address)}
            return
          }
          if (v && typeof v === 'object') { const o = v as Record<string, unknown>; if (typeof o.address === 'string') collect(o.address); else if (o.emailAddress) collect(o.emailAddress); else if (typeof o.email === 'string') collect(o.email); else unsupported = true; return }
          unsupported = true
        }
        collect(value); continue
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) walk(value, depth + 1)
    }
  }
  walk(args, 0)
  return !unsupported && values.length === intended.length && new Set(values.map(x=>x.toLowerCase())).size===values.length && intended.every(x=>values.some(v=>v.toLowerCase()===x.toLowerCase()))
}
