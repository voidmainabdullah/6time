import type { CrmModuleRow, CrmRecordRow } from '#/lib/crm/types'
import { MAX_SET, SET_MARK, changeOfSet, readReference, type RecordSet, type Reference } from '#/genius/intelligence/recordSet'
import { normName } from '#/genius/intelligence/names'
import type { ToolResultLike } from '#/genius/present/contract'
import type { GeniusDataTools } from './dataTools'

/**
 * Follow-ups about records an earlier answer showed. The set says WHICH records; everything said about them is read now, as the person asking,
 * and figures are added up here in exact decimals, never by the model. What changed since (renamed, deleted, no longer fitting the filter) is
 * said. When it is not clear which record or which number is meant, one question is asked and nothing is assumed.
 */
type Field = { id: string; name: string; label: string; type: string; options?: { id: string; label: string }[]; currency?: string }
export interface Total { currency: string; sum: string; count: number }
export interface SetAnswer { text: string; /** what the next follow-up is about */ set?: RecordSet; /** it asks something: nothing was worked out */ question?: true; total?: Total[]; /** a report's lines */ rows?: string[][] }

const NUMBER = new Set(['currency', 'number', 'percentage', 'rating', 'formula'])
/** the most records that are read to work out one figure or one order */
export const MAX_READ = 5000
const newId = () => `rs_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
const fieldsOf = (m: CrmModuleRow) => m.fields as unknown as Field[]

// ---------------------------------------------------------------- exact decimals
interface Dec { n: bigint; d: number }
export const dec = (v: unknown): Dec | null => {
  if (typeof v !== 'number' && typeof v !== 'string') return null
  let s = String(v).replace(/[,\s]/g, '')
  if (/e/i.test(s) && Number.isFinite(Number(s))) s = Number(s).toFixed(10)
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s)
  if (!m) return null
  const f = (m[3] ?? '').replace(/0+$/, '')
  return { n: BigInt(`${m[1]}${m[2]}${f}`), d: f.length }
}
const at = (x: Dec, d: number) => x.n * 10n ** BigInt(d - x.d)
export const cmp = (a: Dec, b: Dec) => { const d = Math.max(a.d, b.d), x = at(a, d) - at(b, d); return x > 0n ? 1 : x < 0n ? -1 : 0 }
const add = (a: Dec, b: Dec): Dec => { const d = Math.max(a.d, b.d); return { n: at(a, d) + at(b, d), d } }
const plain = (x: Dec, min: number): string => {
  const d = Math.max(x.d, min), neg = x.n < 0n, s = (neg ? -at(x, d) : at(x, d)).toString().padStart(d + 1, '0')
  return `${neg ? '-' : ''}${s.slice(0, s.length - d)}${d ? `.${s.slice(-d)}` : ''}`
}
const money = (currency: string, x: string) => `${currency ? `${currency} ` : ''}${x.replace(/^(-?)(\d+)/, (_m, a: string, b: string) => a + b.replace(/\B(?=(\d{3})+$)/g, ','))}`

// ---------------------------------------------------------------- keeping a set
/** the set behind an answer: from the last search that found something, with every id that fits and not only the ones that were shown */
export async function captureSet(tools: GeniusDataTools, steps: readonly ToolResultLike[], now: () => Date = () => new Date()): Promise<RecordSet | undefined> {
  for (const s of [...steps].reverse()) {
    if (s.status && s.status !== 'succeeded') continue
    const a = (s.args ?? {}) as { module?: string; query?: string; where?: unknown[] }
    let m: CrmModuleRow | null = null, rows: CrmRecordRow[] = [], total = 0, where: RecordSet['where'] = [], search = '', sorted: string | undefined
    if (s.tool === 'get_record') {
      const r = s.result as { id?: string; module?: string } | undefined
      if (!r?.id || !r.module) continue
      m = await tools.module(r.module)
      rows = [...(await tools.rowsNow(m.id, [r.id])).values()]; total = rows.length
    } else if (s.tool === 'find_records') {
      const r = s.result as { total?: number; records?: { id: string; module: string }[]; sortedBy?: string; top?: number } | undefined
      const shown = r?.records ?? []
      if (!shown.length || new Set(shown.map((x) => x.module)).size > 1) continue
      m = await tools.module(shown[0].module)
      const mod = m
      sorted = r?.sortedBy ? fieldsOf(mod).find((f) => f.label === r.sortedBy && NUMBER.has(f.type))?.id : undefined
      // "the top 3" is those three, not everything they were picked from
      where = a.module && !r?.top ? tools.conditions(m, a.where) : []
      total = r?.top ? shown.length : r?.total ?? shown.length
      search = a.query ?? ''
      if (total > shown.length) ({ total, records: rows } = await tools.idsWhere(m.id, { ...(a.query ? { search: a.query } : {}), where }, MAX_SET))
      else rows = [...(await tools.rowsNow(m.id, shown.map((x) => x.id))).values()]
    } else if (s.tool === 'aggregate_records' && a.module && a.where?.length) {
      m = await tools.module(a.module)
      where = tools.conditions(m, a.where);
      ({ total, records: rows } = await tools.idsWhere(m.id, { where }, MAX_SET))
    }
    if (!m || !rows.length) continue
    const mod = m, numeric = where.find((w) => (w.op === 'greater' || w.op === 'less') && NUMBER.has(fieldsOf(mod).find((f) => f.id === w.field)?.type ?? ''))
    const value = sorted ?? numeric?.field
    return { v: 1, id: newId(), kind: 'list', moduleId: m.id, module: m.name, ids: rows.map((r) => r.id), labels: labelsOf(tools, m, rows), where, ...(value ? { valueField: value } : {}), ...(total > rows.length ? { truncated: true, live: true, ...(search ? { search: search.slice(0, 200) } : {}) } : {}), at: now().toISOString() }
  }
  return undefined
}
const labelsOf = (tools: GeniusDataTools, m: CrmModuleRow, rows: readonly CrmRecordRow[]) => Object.fromEntries(rows.map((r) => [r.id, tools.titleOf(m, r).slice(0, 120)]))

/** the records of a set that fit in the line for the model; one that is not in it can never be acted on */
function listed(s: RecordSet): string[] {
  const lines: string[] = []
  let size = 0
  for (const id of s.ids.slice(0, MAX_LISTED)) {
    const line = `- ${(s.labels[id] ?? id).slice(0, 60)} (record ${id})`
    if ((size += line.length + 1) > 3400) break
    lines.push(line)
  }
  return lines
}
/** as many as one message can prepare changes for (MAX_CHANGES in assistant.ts) */
const MAX_LISTED = 60

/** what the model is told about the newest set when the rules did not answer: it can then read those very records with its own tools */
export function setLine(sets: readonly RecordSet[]): string | undefined {
  const s = sets.at(-1)
  if (!s) return undefined
  const some = listed(s), more = s.truncated ? `more than ${s.ids.length - some.length}` : String(s.ids.length - some.length)
  return `assistant: ${SET_MARK}: ${s.truncated ? `more than ${s.ids.length}` : s.ids.length} in ${s.module}. "those", "them", "inki" mean these. Read current values with get_record, do not answer from memory]\n${some.join('\n')}${s.truncated || s.ids.length > some.length ? `\n- and ${more} more that are NOT listed here: say so, never speak for them` : ''}`
}

// ---------------------------------------------------------------- answering from a set
const word = (s: string) => normName(s).split(' ').map((w) => w.replace(/ies$/, 'y').replace(/s$/, '')).join(' ')
const mentioned = (m: CrmModuleRow, text: string) => { const t = ` ${word(text)} `; return fieldsOf(m).filter((f) => f.type !== 'password' && t.includes(` ${word(f.label)} `)) }
const LISTING = /\b(show|list|open|display|dikha\w*|batao|give|which|who|details?|records?|ones?|wal[aie])\b/u
const ask = (text: string): SetAnswer => ({ text, question: true })

/** the answer, or null when this is not a follow-up the rules can settle (the assistant then takes it) */
export async function answerFromSets(tools: GeniusDataTools, message: string, sets: readonly RecordSet[], now: () => Date = () => new Date()): Promise<SetAnswer | null> {
  const ref = readReference(message, sets)
  if (!ref) {
    // a change for all of them is prepared for every single one or not at all: the model only ever sees the ones that are listed
    const all = changeOfSet(message, sets)
    if (!all || (!all.truncated && listed(all).length >= all.ids.length)) return null
    return ask(`That list has ${all.truncated ? `more than ${all.ids.length}` : all.ids.length} records in ${all.module}, more than I can prepare one by one in a message (${MAX_LISTED} at most). Nothing was changed. Say which part to start with, or give the condition itself, for example "in ${all.module}, where ... is ..., set ... to ...", so it can be planned as one change with its exact number of records.`)
  }
  const s = ref.set
  const m = await tools.moduleNow(s.moduleId)
  if (!m) return ask(`Those records were in ${s.module}, and that module is not there any more. Which records do you mean?`)
  const display = tools.displayField(m)
  const fields = mentioned(m, ref.text).filter((f) => f.id !== display?.id || /\bnames?\b/.test(ref.text))
  const noun = word(ref.text).split(' ').includes(word(m.name))
  // "what is that?" with no field, no kind of record and nothing to list is conversation, not a lookup
  if (ref.action === 'show' && !fields.length && !noun && !LISTING.test(ref.text)) return null
  const known = new Set(fieldsOf(m).map((f) => f.id))
  const over = `There are more than ${MAX_SET} records in that list, so I cannot work with all of them exactly. Narrow it down first, for example by date, status or amount.`
  let rows: CrmRecordRow[], notes: string[]
  if (s.truncated) {
    // a figure is worked out over everything the filter finds now; a list or report of that size is not given in part
    if (!s.live || ref.one || ref.action === 'show' || ref.action === 'report' || !s.where.every((w) => known.has(w.field))) return ask(over)
    const all = await tools.idsWhere(m.id, { ...(s.search ? { search: s.search } : {}), where: s.where }, MAX_READ)
    if (all.total > all.records.length) return ask(`That list has ${all.total} records, more than the ${MAX_READ} I can add up at once. Narrow it down first, for example by date, status or amount.`)
    const out = new Set(s.excluded)
    rows = all.records.filter((r) => !out.has(r.id)); notes = ['Worked out over every record that fits the filter now.']
  } else {
    const byId = await tools.rowsNow(m.id, s.ids)
    rows = s.ids.flatMap((id) => { const r = byId.get(id); return r ? [r] : [] })
    const initial=rows.length
    const cur=currencyField(m)
    const filter=cur&&s.where.find(w=>(w.field===cur.id||w.field===cur.label)&&w.op==='equals')
    if(cur&&filter){
      const label=(v:unknown)=>String(cur.options?.find(o=>o.id===v)?.label??v??'').trim().toUpperCase()
      rows=rows.filter(r=>label(r.data[cur.id])===label(filter.value))
    }
    const changedCurrency=initial-rows.length
    notes=changedCurrency?[String(changedCurrency)+' records excluded because their currency no longer matches.']:await changes(tools,m,s,rows)
  }
  const tail = notes.length ? `\n\n${notes.join('\n')}` : ''
  if (!rows.length) return { text: `None of those records can be read any more.${tail}` }
  const title = titles(tools, m, rows)
  const keep = (over: Partial<RecordSet> & { rows?: CrmRecordRow[] } = {}): RecordSet => {
    const { rows: every = rows, ...rest } = over, only = every.slice(0, MAX_SET), { truncated: _t, live: _l, search, ...base } = s
    return { ...base, module: m.name, ids: only.map((r) => r.id), labels: labelsOf(tools, m, only), id: newId(), at: now().toISOString(), ...(every.length > only.length ? { truncated: true, live: true, ...(search ? { search } : {}) } : {}), ...rest }
  }
  const choices = (rs: readonly CrmRecordRow[]) => rs.slice(0, 6).map((r) => `- ${tools.titleOf(m, r)} (record ${r.id})`).join('\n') + (rs.length > 6 ? `\n- and ${rs.length - 6} more` : '')
  if (ref.one && rows.length > 1) return ask(`Which one do you mean?\n${choices(rows)}`)

  const value = () => valueField(m, s, fields)
  const amount = (f: Field, r: CrmRecordRow) => dec(r.data[f.id])
  const inCurrency = currencyOf(m)
  const shown = (f: Field, r: CrmRecordRow, x: Dec) => money(f.type === 'currency' ? inCurrency(f, r) : '', plain(x, f.type === 'currency' ? 2 : 0))
  const totals = (f: Field, rs: readonly CrmRecordRow[]): Total[] => {
    const by = new Map<string, { sum: Dec; count: number }>()
    for (const r of rs) { const x = amount(f, r); if (!x) continue; const c = f.type === 'currency' ? inCurrency(f, r) : '', t = by.get(c); by.set(c, { sum: t ? add(t.sum, x) : x, count: (t?.count ?? 0) + 1 }) }
    return [...by].map(([currency, t]) => ({ currency, sum: plain(t.sum, f.type === 'currency' ? 2 : 0), count: t.count }))
  }
  const said = (t: Total[]) => t.map((x) => `${money(x.currency, x.sum)} (${x.count} record${x.count === 1 ? '' : 's'})`).join(' and ') || 'nothing: no record has a value'
  const blanks = (f: Field, rs: readonly CrmRecordRow[]) => { const none = rs.filter((r) => !amount(f, r)); return none.length ? `\nNot counted, because ${f.label} is empty or not visible to you: ${none.slice(0, 10).map(title).join(', ')}${none.length > 10 ? ` and ${none.length - 10} more` : ''}.` : '' }

  const report = async (rs: CrmRecordRow[], set: RecordSet): Promise<SetAnswer> => {
    const v = value(), f = 'field' in v ? v.field : undefined
    const group = fields.find((x) => x.id !== f?.id && !NUMBER.has(x.type) && x.type !== 'email' && x.type !== 'phone') ?? fieldsOf(m).find((x) => x.id === s.groupField)
    const lines: { cells: string[]; sort: Dec | null }[] = []
    const heads = group ? [group.label, m.name] : [display?.label ?? 'Record']
    const extra = group ? [] : fieldsOf(m).filter((x) => x.id !== f?.id && x.id !== display?.id && x.type !== 'password' && !/^long|file|image|signature/i.test(x.type)).slice(0, 4)
    if (group) {
      const by = new Map<string, CrmRecordRow[]>()
      for (const r of rs) { const k = (await tools.textOf(group, r.data[group.id])) || `(no ${group.label})`; by.set(k, [...(by.get(k) ?? []), r]) }
      for (const [k, list] of by) { const t = f ? totals(f, list) : []; lines.push({ cells: [k, String(list.length), ...(f ? [t.map((x) => money(x.currency, x.sum)).join(' + ') || '-'] : [])], sort: t.length === 1 ? dec(t[0].sum) : null }) }
    } else for (const r of rs) { const x = f ? amount(f, r) : null; lines.push({ cells: [title(r), ...(await Promise.all(extra.map(async (e) => (await tools.textOf(e, r.data[e.id])) || '-'))), ...(f ? [x ? shown(f, r, x) : '-'] : [])], sort: x }) }
    lines.sort((a, b) => (a.sort && b.sort ? -cmp(a.sort, b.sort) : a.sort ? -1 : b.sort ? 1 : 0))
    const cell = (c: string) => c.replace(/\|/g, '\\|').replace(/\s+/g, ' ')
    const head = [...heads, ...extra.map((e) => e.label), ...(f ? [f.label] : [])]
    const total = f ? totals(f, rs) : undefined
    return {
      text: `Report on ${rs.length} record${rs.length === 1 ? '' : 's'} in ${m.name}, read just now.\n\n| ${head.map(cell).join(' | ')} |\n|${head.map(() => ' --- ').join('|')}|\n${lines.map((l) => `| ${l.cells.map(cell).join(' | ')} |`).join('\n')}${total && f ? `\n\nTotal ${f.label}: ${said(total)}.${blanks(f, rs)}` : ''}${tail}`,
      rows: lines.map((l) => l.cells), ...(total ? { total } : {}), set: { ...set, kind: 'report', ...(group ? { groupField: group.id } : {}) },
    }
  }

  switch (ref.action) {
    case 'exclude': {
      const out = await toExclude(ref, rows)
      if ('text' in out) return ask(out.text)
      const left = rows.filter((r) => r !== out.row)
      if (!left.length) return ask(`${title(out.row)} is the only record in that list. Which list do you mean?`)
      const v = value()
      return { text: `Left out ${title(out.row)}${out.why}. ${left.length} remain${left.length === 1 ? 's' : ''}:\n${left.slice(0, 25).map((r) => `- ${title(r)}`).join('\n')}${left.length > 25 ? `\n- and ${left.length - 25} more` : ''}${'field' in v ? `\n\nRemaining total of ${v.field.label}: ${said(totals(v.field, left))}.${blanks(v.field, left)}` : ''}${tail}`, ...('field' in v ? { total: totals(v.field, left) } : {}), set: keep({ rows: left, excluded: [...new Set([...(s.excluded ?? []), out.row.id])].slice(-MAX_SET) }) }
    }
    case 'count': return { text: `${rows.length} record${rows.length === 1 ? '' : 's'} in ${m.name}.${tail}`, set: keep() }
    case 'sum': case 'average': {
      const v = value()
      if ('text' in v) return ask(v.text)
      const total = totals(v.field, rows)
      if (ref.action === 'sum') return { text: `${s.excluded?.length ? 'Remaining total' : 'Total'} of ${v.field.label}: ${said(total)}.${blanks(v.field, rows)}${tail}`, total, set: keep({ valueField: v.field.id }) }
      // rounded half up to two decimals
      const mean = (t: Total) => { const x = dec(t.sum)!, n = at(x, Math.max(x.d, 2) + 1), q = 10n ** BigInt(Math.max(x.d, 2) - 1), c = BigInt(t.count) * q; return plain({ n: (n * 2n + (n < 0n ? -c : c)) / (c * 2n), d: 2 }, 2) }
      return { text: `Average ${v.field.label}: ${total.map((t) => `${money(t.currency, mean(t))} (${t.count} records)`).join(' and ') || 'no record has a value'}.${blanks(v.field, rows)}${tail}`, set: keep({ valueField: v.field.id }) }
    }
    case 'max': case 'min': {
      const e = extremes(ref.action)
      if ('text' in e) return ask(e.text)
      return { text: `${ref.action === 'max' ? 'Highest' : 'Lowest'} ${e.field.label}: ${e.rows.map((r) => `${title(r)}, ${shown(e.field, r, amount(e.field, r)!)}`).join('; ')}.${tail}`, set: keep({ valueField: e.field.id }) }
    }
    case 'report': return report(rows, keep())
    case 'show': {
      if (!fields.length && s.kind === 'report') return report(rows, keep())
      const f = fields.length ? fields : (() => { const v = value(); return 'field' in v ? [v.field] : [] })()
      const line = async (r: CrmRecordRow) => {
        const parts = await Promise.all(f.map(async (x) => { const n = NUMBER.has(x.type) ? amount(x, r) : null, t = n ? shown(x, r, n) : await tools.textOf(x, r.data[x.id]); return `${f.length > 1 ? `${x.label} ` : ''}${t || `${x.label} is not filled in or not visible to you`}` }))
        return `- ${title(r)}${parts.length ? `: ${parts.join(', ')}` : ''}`
      }
      const lines = await Promise.all(rows.slice(0, 100).map(line))
      return { text: `${f.length ? f.map((x) => x.label).join(', ') : m.name} of ${rows.length === 1 ? title(rows[0]) : `those ${rows.length} records in ${m.name}`}:\n${lines.join('\n')}${rows.length > 100 ? `\n- and ${rows.length - 100} more` : ''}${tail}`, set: keep() }
    }
  }

  function extremes(end: 'max' | 'min'): { field: Field; rows: CrmRecordRow[] } | { text: string } {
    const v = value()
    if ('text' in v) return v
    const f = v.field, have = rows.filter((r) => amount(f, r))
    if (!have.length) return { text: `None of those records has a value in ${f.label}. Which number should I compare?` }
    if (f.type === 'currency' && new Set(have.map((r) => inCurrency(f, r))).size > 1) return { text: `${f.label} is in different currencies there, so highest and lowest cannot be compared. Which currency do you mean?` }
    const best = have.reduce((a, b) => (cmp(amount(f, b)!, amount(f, a)!) * (end === 'max' ? 1 : -1) > 0 ? b : a))
    return { field: f, rows: have.filter((r) => cmp(amount(f, r)!, amount(f, best)!) === 0) }
  }
  async function toExclude(r: Reference, rs: CrmRecordRow[]): Promise<{ row: CrmRecordRow; why: string } | { text: string }> {
    if (r.end) {
      const e = extremes(r.end)
      if ('text' in e) return e
      if (e.rows.length > 1) return { text: `${e.rows.length} records share the ${r.end === 'max' ? 'highest' : 'lowest'} ${e.field.label} (${shown(e.field, e.rows[0], amount(e.field, e.rows[0])!)}). Which one should I leave out?\n${choices(e.rows)}` }
      return { row: e.rows[0], why: ` (${r.end === 'max' ? 'highest' : 'lowest'} ${e.field.label}, ${shown(e.field, e.rows[0], amount(e.field, e.rows[0])!)})` }
    }
    const t = ` ${normName(r.text)} `
    const hit = rs.filter((x) => t.includes(` ${normName(x.id)} `) || t.includes(` ${normName(tools.titleOf(m!, x))} `))
    if (hit.length === 1) return { row: hit[0], why: '' }
    return { text: hit.length ? `${hit.length} records in that list have this name. Which one should I leave out?\n${choices(hit)}` : `Which record should I leave out?\n${choices(rs)}` }
  }
}

/** two records with one name are told apart by their id */
function titles(tools: GeniusDataTools, m: CrmModuleRow, rows: readonly CrmRecordRow[]) {
  const seen = new Map<string, number>()
  for (const r of rows) { const k = normName(tools.titleOf(m, r)); seen.set(k, (seen.get(k) ?? 0) + 1) }
  return (r: CrmRecordRow) => { const t = tools.titleOf(m, r); return (seen.get(normName(t)) ?? 0) > 1 ? `${t} (record ${r.id})` : t }
}

/** one currency per field, unless each record names its own */
export const currencyField = (m: CrmModuleRow) => fieldsOf(m).find((f) => /^currency$/i.test(f.label.trim()) && f.type !== 'currency')
export function currencyOf(m: CrmModuleRow) {
  const own = currencyField(m)
  return (f: Field, r: CrmRecordRow): string => { const v = own ? r.data[own.id] : undefined; return (typeof v === 'string' && v ? own!.options?.find((o) => o.id === v)?.label ?? v : f.currency) ?? '' }
}

function valueField(m: CrmModuleRow, s: RecordSet, fields: readonly Field[]): { field: Field } | { text: string } {
  const all = fieldsOf(m), numbers = all.filter((f) => NUMBER.has(f.type)), said = fields.filter((f) => NUMBER.has(f.type))
  if (said.length === 1) return { field: said[0] }
  const kept = s.valueField ? numbers.find((f) => f.id === s.valueField) : undefined
  if (!said.length && kept) return { field: kept }
  const list = numbers.map((f) => f.label).join(', ')
  if (!said.length && s.valueField) return { text: `The number field this list was about is not in ${m.name} any more. ${list ? `Which one should I use: ${list}?` : 'There is no other number field there.'}` }
  const money = numbers.filter((f) => f.type === 'currency')
  if (!said.length && money.length === 1) return { field: money[0] }
  if (!said.length && !money.length && numbers.length === 1) return { field: numbers[0] }
  return { text: numbers.length ? `Which number do you mean: ${(said.length ? said.map((f) => f.label).join(', ') : list)}?` : `${m.name} has no number field to work with. What should I compare or add up?` }
}

/** renamed, gone, and no longer fitting the filter: said once, in words */
async function changes(tools: GeniusDataTools, m: CrmModuleRow, s: RecordSet, rows: readonly CrmRecordRow[]): Promise<string[]> {
  const out: string[] = [], here = new Set(rows.map((r) => r.id))
  const some = (xs: string[]) => `${xs.slice(0, 5).join(', ')}${xs.length > 5 ? ` and ${xs.length - 5} more` : ''}`
  const gone = s.ids.filter((id) => !here.has(id)).map((id) => s.labels[id] ?? id)
  if (gone.length) out.push(`Not included any more: ${some(gone)} (deleted, moved, or no longer visible to you).`)
  const renamed = rows.filter((r) => s.labels[r.id] && s.labels[r.id] !== tools.titleOf(m, r).slice(0, 120))
  if (renamed.length) out.push(`Renamed since: ${some(renamed.map((r) => `${s.labels[r.id]} is now called ${tools.titleOf(m, r)}`))}.`)
  const known = new Set(fieldsOf(m).map((f) => f.id))
  if (!s.where.length || !s.where.every((w) => known.has(w.field))) return out
  const fit = await tools.idsWhere(m.id, { where: s.where }, 2 * MAX_SET)
  if (fit.total > fit.records.length) return out
  const fits = new Set(fit.records.map((r) => r.id))
  const off = rows.filter((r) => !fits.has(r.id))
  if (off.length) out.push(`${some(off.map((r) => tools.titleOf(m, r)))} no longer fit${off.length === 1 ? 's' : ''} the filter, but ${off.length === 1 ? 'is' : 'are'} kept because you asked about the same records.`)
  const more = fit.records.filter((r) => !here.has(r.id) && !s.ids.includes(r.id) && !s.excluded?.includes(r.id)).length
  if (more) out.push(`${more} other record${more === 1 ? ' fits' : 's fit'} the filter now and ${more === 1 ? 'is' : 'are'} not included. Ask for the list again to include ${more === 1 ? 'it' : 'them'}.`)
  return out
}
