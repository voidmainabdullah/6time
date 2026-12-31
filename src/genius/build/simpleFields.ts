/**
 * Plain "add these fields to that module" requests, read by rule: typos, short lines and Roman Urdu included. The model still plans every
 * request; this is what the plan is checked against, and what stands in when the model finds nothing. It is strict: one part of the
 * message it cannot place and it says nothing at all (null), so it never guesses at half a request.
 */
export interface KnownFieldModule { id: string; name: string; fields: { id: string; label: string; type: string }[] }
export interface SimpleField { moduleId: string; label: string; type: string; options?: string[] }
type FieldOp = { id: string; op: 'field.add'; moduleId: string; field: { id: string; label: string; type: string; options?: { id: string; label: string }[] } }

const TYPES: Record<string, string> = {
  description: 'longText', notes: 'longText', note: 'longText', comments: 'longText', comment: 'longText', remarks: 'longText', details: 'longText', summary: 'longText',
  date: 'date', birthday: 'date', deadline: 'date', email: 'email', phone: 'phone', mobile: 'phone', website: 'website', url: 'website',
  amount: 'currency', price: 'currency', budget: 'currency', cost: 'currency', salary: 'currency', quantity: 'number', age: 'number', score: 'number',
  city: 'shortText', country: 'shortText', name: 'shortText', title: 'shortText', company: 'shortText', address: 'longText', designation: 'shortText',
}
const TYPE_WORDS: Record<string, string> = { text: 'shortText', number: 'number', currency: 'currency', date: 'date', email: 'email', phone: 'phone' }
const VOCAB = [...Object.keys(TYPES), 'status', 'priority', 'stage', 'source', 'category', 'type', 'dropdown', 'field', 'fields', 'active', 'inactive', 'disable', 'disabled', 'enable', 'enabled', 'pending', 'closed', 'high', 'medium', 'low']
const STATES: Record<string, string> = { disable: 'Disabled', enable: 'Enabled', activate: 'Active', deactivate: 'Inactive', complete: 'Completed', cancel: 'Cancelled', close: 'Closed' }

/** edit distance where swapping two neighbouring letters is one edit ("sttaus" is one slip away from "status") */
export function typoDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)])
  for (let j = 0; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
  }
  return d[a.length][b.length]
}
const fixWord = (w: string): string => {
  if (w.length < 4 || VOCAB.includes(w)) return w
  const near = VOCAB.filter((v) => v.length >= 4 && v[0] === w[0] && typoDistance(w, v) === 1)
  return near.length === 1 ? near[0] : w
}
export const labelKey = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
/** the plan adds the fields the message names, of those types and options, and does nothing else */
export function isExactly(ops: readonly { op: string }[], fields: readonly SimpleField[]): boolean {
  return ops.length === fields.length && fields.every((f) => (ops as readonly FieldOp[]).some((o) => o.op === 'field.add' && o.moduleId === f.moduleId && o.field.type === f.type && labelKey(o.field.label) === labelKey(f.label)
    && (f.options ?? []).length === (o.field.options ?? []).length && (f.options ?? []).every((x) => o.field.options!.some((y) => labelKey(y.label) === labelKey(x)))))
}
const title = (s: string) => s.trim().replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase())
const stem = (s: string) => labelKey(s).replace(/ies$/, 'y').replace(/s$/, '')

const VERB = /\b(add|make|create|insert|banao|bana ?do|bnao|bana|daal ?do|dalo|laga ?do|lagao|kar ?do|kardo|karo|krdo|kro)\b/g
const FILLER = /\b(please|pls|plz|also|aur|bhi|ek|a|an|the|new|another)\b/g
/** anything here means the request is about more than adding fields */
const OTHER_WORK = /\b(delete|remove|rename|change|update|hide|required|mandatory|when|whenever|if|module|modules|dashboard|form|view|pipeline|workflow|automation|report|link|linked|relationship|formula|calculate|email to|send|records?)\b|\?/

/** the module the sentence puts the fields on: "in customers", "to the Customers", "customers mein" */
function moduleIn(text: string, modules: KnownFieldModule[]): { module: KnownFieldModule; without: string } | null {
  const hits: { module: KnownFieldModule; without: string }[] = []
  for (const m of modules) {
    const words = m.name.toLowerCase().trim().split(/\s+/).length
    const w = `[\\p{L}\\p{N}_&-]+(?:\\s+[\\p{L}\\p{N}_&-]+){${words - 1}}`
    for (const re of [new RegExp(`\\b(?:in|to|on|for|into)\\s+(?:the\\s+|my\\s+|our\\s+)?(${w})`, 'u'), new RegExp(`(?<![\\p{L}\\p{N}])(${w})\\s+(?:mein|me|main|mai|ma)(?![\\p{L}\\p{N}])`, 'u')]) {
      const hit = re.exec(text)
      if (!hit) continue
      const said = stem(hit[1]), name = stem(m.name)
      if (said === name || (name.length >= 5 && typoDistance(said, name) === 1)) { hits.push({ module: m, without: text.replace(hit[0], ' ') }); break }
    }
  }
  return hits.length === 1 ? hits[0] : null
}

export function readSimpleFields(request: string, modules: KnownFieldModule[]): SimpleField[] | null {
  if (request.length > 600) return null
  const lower = request.toLowerCase().replace(/[^\S\n]+/g, ' ').trim()
  if (OTHER_WORK.test(lower) || !/\bf[a-z]*ld?s?\b|dropdown/.test(lower) || lower.search(VERB) < 0) return null
  const at = moduleIn(lower, modules)
  if (!at) return null
  const out: SimpleField[] = []
  // "Status dropdown Active/Disabled, Description aur Date": the slashes hold the choices together, so what follows them is more fields
  const apart = at.without.replace(/(\bdrop ?down\s+(?:[\p{L}\p{N}_-]+\s*\/\s*)+[\p{L}\p{N}_-]+)\s*(?:,|&|\band\b|\baur\b)/gu, '$1\n')
    .replace(/(\bdrop ?down)(\s+)(?=[\p{L}\p{N}_-]+\s*\/)/gu, '$1 options ')
  for (const raw of apart.split(/\n+|[.;](?=\s|$)/)) {
    const line = raw.replace(/\baur\b/g, ' and ').replace(VERB, ' ').replace(FILLER, ' ').replace(/[\p{L}]+/gu, fixWord).replace(/\s+/g, ' ').trim()
    if (!labelKey(line)) continue
    if (/\bdrop ?down\b/.test(line)) {
      const rest = line.replace(/\bdrop ?down\b/, ' ').replace(/\s+/g, ' ').trim()
      const cut = /^(.*?)\s*(?:\bfields?\b|:|\bwith\b|\boptions?\b)\s*(.*)$/.exec(rest)
      // "dropdown field status with active and disabled": the name comes after the word field
      const late = cut && !cut[1] ? /^([^,:]+?)\s*(?::|\bwith\b|\boptions?\b)\s*(.*)$/.exec(cut[2]) : null
      const name = (late?.[1] ?? cut?.[1] ?? '').trim()
      const options = (late?.[2] ?? cut?.[2] ?? '').replace(/^(?:(?:with|options?|values?|as|of|:)\s*)+/, '').split(/\s*(?:,|\/|\||&|\band\b|\bor\b)\s*/).map((x) => x.trim()).filter(Boolean)
      if (!name || name.split(' ').length > 3 || options.length < 2 || options.some((x) => x.split(' ').length > 3)) return null
      out.push({ moduleId: at.module.id, label: title(name), type: 'dropdown', options: [...new Map(options.map((x) => STATES[x] ?? title(x)).map((x) => [labelKey(x), x])).values()] })
      continue
    }
    for (const part of line.split(/\s*(?:,|&|\band\b)\s*/)) {
      const name = part.replace(/\bfields?\b/g, ' ').replace(/\s+/g, ' ').trim()
      if (!name) continue
      const words = name.split(' ')
      const last = words[words.length - 1]
      const type = TYPES[last] ?? (words.length > 1 ? TYPE_WORDS[last] : undefined)
      if (!type || words.length > 3) return null
      out.push({ moduleId: at.module.id, label: title(TYPES[last] ? name : words.slice(0, -1).join(' ')), type })
    }
  }
  const seen = new Set<string>()
  const unique = out.filter((f) => !seen.has(labelKey(f.label)) && !!seen.add(labelKey(f.label)))
  return unique.length ? unique : null
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
type AnyOp = { id: string; op: string; moduleId?: string; field?: { id: string; label: string; type: string; options?: Record<string, unknown>[] } }

/** the operations with every field the person plainly asked for: what the planner left out is added, what it has stays as it planned it */
export function completeFieldOps<T extends { id: string; op: string }>(ops: T[], wanted: SimpleField[] | null, modules: KnownFieldModule[]): T[] {
  if (!wanted) return ops
  const out = [...ops] as (T | FieldOp)[]
  for (const w of wanted) {
    const same = (out as AnyOp[]).findIndex((o) => o.op === 'field.add' && o.moduleId === w.moduleId && labelKey(o.field!.label) === labelKey(w.label))
    if (same >= 0) {
      const o = out[same] as unknown as FieldOp
      const has = o.field.options ?? []
      const lacking = (w.options ?? []).filter((x) => !has.some((y) => labelKey(String(y.label ?? y.id)) === labelKey(x)))
      if (o.field.type === 'dropdown' && lacking.length) out[same] = { ...o, field: { ...o.field, options: [...has, ...lacking.map((label) => ({ id: slug(label), label }))] } }
      continue
    }
    const taken = new Set([...(modules.find((m) => m.id === w.moduleId)?.fields ?? []).map((f) => f.id), ...(out as AnyOp[]).flatMap((o) => (o.op === 'field.add' && o.moduleId === w.moduleId ? [o.field!.id] : []))])
    const base = slug(w.label) || 'field'
    const exists = modules.find((m) => m.id === w.moduleId)?.fields.some((f) => labelKey(f.label) === labelKey(w.label))
    let id = base
    for (let n = 2; !exists && taken.has(id); n++) id = `${base}_${n}`
    let opId = `add_${w.moduleId}_${id}`
    for (let n = 2; out.some((o) => o.id === opId); n++) opId = `add_${w.moduleId}_${id}_${n}`
    out.push({ id: opId, op: 'field.add', moduleId: w.moduleId, field: { id, label: w.label, type: w.type, ...(w.options ? { options: w.options.map((label) => ({ id: slug(label), label })) } : {}) } })
  }
  return out as T[]
}

/** a field the module already has under the same name is not added a second time (unless another step relies on the new one) */
export function withoutExistingFields<T extends { id: string; op: string }>(ops: T[], modules: KnownFieldModule[]): { ops: T[]; notes: string[] } {
  const notes: string[] = []
  const kept = ops.filter((x) => {
    const o = x as unknown as AnyOp
    if (o.op !== 'field.add' || !o.field) return true
    const m = modules.find((y) => y.id === o.moduleId)
    const had = m?.fields.find((f) => labelKey(f.label) === labelKey(o.field!.label))
    if (!m || !had) return true
    const others = JSON.stringify(ops.filter((y) => y !== x))
    if (had.id !== o.field.id && (others.includes(`"${o.field.id}"`) || others.includes(`{${o.field.id}}`))) return true
    notes.push(`${m.name} already has a ${had.label} field, so it is not added again.${had.type !== o.field.type ? ` It is a ${had.type} field; say so if you want it changed to ${o.field.type}.` : ''}`)
    return false
  })
  return { ops: kept, notes }
}
