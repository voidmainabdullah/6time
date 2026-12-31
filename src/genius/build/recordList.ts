import { labelKey, typoDistance } from './simpleFields'

/**
 * A pasted list of people ("add these 51 customers: ...") read by rule, entry by entry. A model asked to write out fifty tool calls
 * stops early and nobody notices; here every entry ends up in exactly one place: added, a repeat, not usable, or already there.
 */
export interface ListEntry { email: string; name?: string; phone?: string; values?: Record<string, string>; line: string }
export interface ListProblem { text: string; reason: string }
export interface RecordList { entries: ListEntry[]; duplicates: string[]; invalid: ListProblem[]; requested: number; /** a number the person wrote ("add these 51 customers") */ stated?: number; /** column titles of a pasted table that were found */ columns: string[] }
export interface ListModule { id: string; name: string; fields: { id: string; label: string; type: string; required?: boolean; options?: { id: string; label: string }[] }[] }

/** below this a list is short enough to be proposed one record at a time */
export const LIST_MIN = 4
const VERB = /\b(add|create|insert|import|save|enter|register|daal ?do|dalo|daalo|add ?kar ?do|add ?karo|bana ?do|banao|shamil)\b/i
const OTHER = /\b(delete|remove|update|change|edit|email (?:them|to|these)|send|invite|mail (?:them|to)|move|archive)\b|\?\s*$/i
const VALID = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/i
const PHONE = /(?<![\w@.])\+?\d[\d\s().-]{6,}\d(?![\w@])/
const bare = (s: string) => s.replace(/^mailto:/i, '').replace(/^[<("'[{\s]+|[>)"'\]}\s.;:]+$/g, '')
const tidy = (s: string) => s.replace(/[<>()"[\]{}|\t]+/g, ' ').replace(/\s+/g, ' ').replace(/^[\s,;:.–—-]+|[\s,;:–—-]+$/g, '')
const LEAD = /^(?:\s*(?:please|pls|kindly|add|create|insert|import|save|enter|register|these|those|the|this|following|new|all|my|our|\d+|to|in|into|as|a|an|and|with|emails?|e-?mails?|addresses|address|list|of|from|for|below|customers?|clients?|contacts?|leads?|people|records?|users?|members?|module|crm|here|are|is|ye|yeh|sab|ko|mein|me)\b[\s,:;-]*)+/i
const HEAD: Record<string, string> = { name: 'name', fullname: 'name', customername: 'name', contactname: 'name', email: 'email', emailaddress: 'email', mail: 'email', phone: 'phone', phonenumber: 'phone', mobile: 'phone' }
const split = (l: string) => (l.includes('\t') ? l.split('\t') : l.includes('|') ? l.split('|') : l.split(/[,;]/)).map((x) => x.trim())

/** null: this is not a list of people to add */
export function readRecordList(request: string): RecordList | null {
  const at = (request.match(/\S*@\S*/g) ?? []).length
  if (at < LIST_MIN) return null
  const firstAt = request.indexOf('@')
  const lastAt = request.lastIndexOf('@')
  const lead = request.slice(0, request.lastIndexOf('\n', firstAt) + 1) + request.slice(request.lastIndexOf('\n', firstAt) + 1, firstAt).replace(/\S+$/, '')
  const nextLine = request.indexOf('\n', lastAt)
  const rest = nextLine < 0 ? request.slice(lastAt).replace(/^\S+/, '') : request.slice(nextLine)
  const talk = `${lead}\n${rest}`
  if (!VERB.test(talk) || OTHER.test(talk)) return null

  const out: RecordList = { entries: [], duplicates: [], invalid: [], requested: 0, columns: [] }
  const stated = /\b(\d{1,5})\s+(?:new\s+)?(?:customers?|clients?|contacts?|leads?|people|emails?|e-mails?|records?|users?|entries)\b/i.exec(talk)
  if (stated) out.stated = Number(stated[1])
  const seen = new Set<string>()
  const take = (raw: string, name: string, line: string, extra: { phone?: string; values?: Record<string, string> } = {}) => {
    const email = bare(raw)
    out.requested++
    if (!VALID.test(email) || email.includes('..')) { out.invalid.push({ text: email || line.slice(0, 80), reason: 'not a valid email address' }); return }
    const key = email.toLowerCase()
    if (seen.has(key)) { out.duplicates.push(email); return }
    seen.add(key)
    const phone = extra.phone ?? PHONE.exec(name)?.[0]
    const said = tidy(phone ? name.replace(phone, ' ') : name)
    out.entries.push({ email: key, line, ...(said ? { name: said.slice(0, 200) } : {}), ...(phone ? { phone: phone.trim() } : {}), ...(extra.values && Object.keys(extra.values).length ? { values: extra.values } : {}) })
  }

  const lines = request.split(/\r?\n/)
  const first = lines.findIndex((l) => l.includes('@'))
  const last = lines.length - 1 - [...lines].reverse().findIndex((l) => l.includes('@'))
  // a table with a title row: each column is known by its title
  const head = first > 0 ? split(lines[first - 1]) : []
  const cols = head.map((h) => HEAD[labelKey(h)] ?? h)
  if (head.length > 1 && cols.includes('email')) {
    out.columns = head
    for (const l of lines.slice(first).filter((x) => x.trim())) {
      const cells = split(l)
      const get = (k: string) => cells[cols.indexOf(k)] ?? ''
      if (/^(?:You asked|My answer): /.test(l) || (cells.length < 2 && !l.includes('@'))) break // the table is over
      const values = Object.fromEntries(cols.flatMap((c, i) => (!['email', 'name', 'phone'].includes(c) && c && cells[i] ? [[c, cells[i]]] : [])))
      take(get('email'), get('name'), l, { ...(get('phone') ? { phone: get('phone') } : {}), values })
    }
    return out
  }
  for (let i = first; i <= last; i++) {
    let line = lines[i].replace(/^\s*(?:[-*•]|\d{1,5}[.)])\s+/, '')
    if (!line.trim()) continue
    if (i === first) {
      const upto = line.slice(0, line.indexOf('@'))
      const colon = upto.lastIndexOf(':')
      if (colon >= 0 && !/mailto$/i.test(upto.slice(0, colon))) line = line.slice(colon + 1)
      else if (VERB.test(upto)) line = line.replace(LEAD, '')
    }
    const many = (line.match(/@/g) ?? []).length > 1
    if (!line.includes('@')) {
      // inside the list a line without an address is an entry that cannot be used, never something to skip in silence
      out.requested++
      out.invalid.push({ text: line.trim().slice(0, 80), reason: 'no email address' })
      continue
    }
    if (!many) {
      const raw = /\S*@\S*/.exec(line.replace(/[,;]/g, ' '))![0]
      const cut = line.indexOf(raw)
      const before = tidy(line.slice(0, cut).replace(/\b(?:name|email|e-mail)\s*[:=]/gi, ' '))
      const after = tidy(line.slice(cut + raw.length)).replace(/^(?:to|in|into|as)\b.*$/i, '')
      take(raw, before || after, line, before && after && PHONE.test(after) ? { phone: PHONE.exec(after)![0].trim() } : {})
      continue
    }
    // several on one line: whatever stands between two addresses is the name of the next one
    let from = 0
    for (const hit of line.matchAll(/[^\s,;<>()]*@[^\s,;<>()]*/g)) {
      const between = line.slice(from, hit.index).replace(/^\s*(?:and|&|aur)\b/i, ' ').replace(/\b(?:and|&|aur)\s*$/i, ' ').replace(/^[\s,;>)]+/, '')
      take(hit[0], between, line)
      from = hit.index + hit[0].length
    }
  }
  return out.requested >= LIST_MIN ? out : null
}
export const isRecordList = (request: string): boolean => readRecordList(request) !== null

const stem = (s: string) => labelKey(s).replace(/ies$/, 'y').replace(/s$/, '')
/** the module the words around the list name; without one, the only module that keeps email addresses */
export function listModule(request: string, modules: ListModule[]): { module: ListModule } | { ask: string } {
  const talk = request.split(/\r?\n/).map((l) => l.replace(/\S*@\S*/g, ' ')).join('\n').toLowerCase().slice(0, 4000)
  const words = talk.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const said = (m: ListModule) => { const n = m.name.split(/\s+/).length, name = stem(m.name); return words.some((_, i) => { const w = stem(words.slice(i, i + n).join('')); return w === name || (name.length >= 6 && typoDistance(w, name) === 1) }) }
  const placed = (m: ListModule) => new RegExp(`\\b(?:to|in|into|as)\\s+(?:the\\s+|my\\s+|our\\s+)?${m.name.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '.').replace(/s$/, '')}s?\\b`, 'u').test(talk)
  const named = modules.filter(said)
  const pick = named.length > 1 ? named.filter(placed) : named
  if (pick.length === 1) return { module: pick[0] }
  const mail = modules.filter((m) => m.fields.some(isEmail))
  if (!named.length && mail.length === 1) return { module: mail[0] }
  const names = (named.length > 1 ? named : mail.length ? mail : modules).slice(0, 12).map((m) => m.name)
  return { ask: names.length ? `Which module should these go into: ${names.join(', ')}?` : 'There is no module to add these to yet. Create one first, for example “create a Customers module with name and email”.' }
}
const isEmail = (f: { type: string; label: string }) => f.type === 'email' || /^e-?mail(?: address)?$/i.test(f.label.trim())

export interface ListPlan { ops: { id: string; op: 'records.create'; moduleId: string; records: { id: string; values: Record<string, unknown> }[] }[]; notes: string[]; tally: ListTally }
/** every entry of the request, in exactly one column */
export interface ListTally { requested: number; valid: number; duplicate: number; invalid: number; existing: number; approved: number }
/** records per step: a step is a checkpoint, so an interruption repeats at most this many (and adds none of them twice) */
export const LIST_STEP = 50
const named = (xs: string[], max = 20) => `${xs.slice(0, max).join(', ')}${xs.length > max ? ` and ${xs.length - max} more` : ''}`

/** the plan for a list: `existing` are the addresses the module already holds */
export function planRecordList(list: RecordList, module: ListModule, existing: ReadonlySet<string>, newId: () => string): ListPlan | { ask: string } {
  const email = module.fields.find((f) => f.type === 'email') ?? module.fields.find(isEmail)
  if (!email) return { ask: `${module.name} has no email field, so there is nowhere to put these addresses. Add an Email field to ${module.name} first, then send the list again.` }
  const title = module.fields.find((f) => /^(?:full |customer |client |contact |lead )?name$/i.test(f.label.trim())) ?? module.fields.find((f) => f.type === 'shortText' && f.required)
  const phone = module.fields.find((f) => f.type === 'phone') ?? module.fields.find((f) => /^(?:phone|mobile)/i.test(f.label))
  const had = list.entries.filter((e) => existing.has(e.email))
  const fresh = list.entries.filter((e) => !existing.has(e.email))
  const lost = new Set<string>()
  let unnamed = 0
  const records = fresh.map((e) => {
    const values: Record<string, unknown> = {}
    if (title && title.id !== email.id) { if (!e.name) unnamed++; values[title.id] = e.name ?? e.email } else if (e.name) lost.add('names')
    values[email.id] = e.email
    if (e.phone) { if (phone) values[phone.id] = e.phone; else lost.add('phone numbers') }
    for (const [col, v] of Object.entries(e.values ?? {})) {
      const f = module.fields.find((x) => labelKey(x.label) === labelKey(col))
      const opt = f?.options?.length ? f.options.find((o) => labelKey(o.label) === labelKey(v))?.id : v
      if (!f || opt === undefined || ['relationship', 'formula', 'autoId', 'file', 'image'].includes(f.type)) { lost.add(`“${col}”`); continue }
      values[f.id] = ['number', 'currency', 'percentage', 'rating'].includes(f.type) && Number.isFinite(Number(v.replace(/[,\s]/g, ''))) ? Number(v.replace(/[,\s]/g, '')) : opt
    }
    return { id: newId(), values }
  })
  const required = module.fields.filter((f) => f.required && records.some((r) => r.values[f.id] === undefined))
  if (records.length && required.length) return { ask: `${module.name} needs ${required.map((f) => f.label).join(' and ')} for every record, and the list does not have ${required.length === 1 ? 'it' : 'them'}. Add ${required.length === 1 ? 'that column' : 'those columns'} to the list, or make the field optional.` }
  const tally: ListTally = { requested: list.requested, valid: list.entries.length, duplicate: list.duplicates.length, invalid: list.invalid.length, existing: had.length, approved: records.length }
  const notes = [
    `Your list has ${tally.requested} entries: ${tally.approved} to add${tally.duplicate ? `, ${tally.duplicate} repeated in the list` : ''}${tally.invalid ? `, ${tally.invalid} not usable` : ''}${tally.existing ? `, ${tally.existing} already in ${module.name}` : ''}.`,
    ...(list.duplicates.length ? [`Repeated, added once: ${named(list.duplicates)}.`] : []),
    ...(list.invalid.length ? [`Not usable, skipped: ${named(list.invalid.map((x) => `${x.text} (${x.reason})`))}.`] : []),
    ...(had.length ? [`Already in ${module.name}, skipped: ${named(had.map((e) => e.email))}.`] : []),
    ...(list.stated !== undefined && list.stated !== list.requested ? [`You wrote ${list.stated}, and I found ${list.requested} in the message.`] : []),
    ...(unnamed ? [`${unnamed} ${unnamed === 1 ? 'has' : 'have'} no name, so the email address is used as the name.`] : []),
    ...(lost.size ? [`Not kept, because ${module.name} has no field for it: ${[...lost].join(', ')}.`] : []),
  ]
  const ops: ListPlan['ops'] = []
  for (let i = 0; i < records.length; i += LIST_STEP) ops.push({ id: `add_records_${ops.length + 1}`, op: 'records.create', moduleId: module.id, records: records.slice(i, i + LIST_STEP) })
  return { ops, notes, tally }
}
