import type { CrmModuleRow, CrmRecordRow } from '#/lib/crm/types'
import type { ActionItem } from '#/genius/turn/contracts'
import { sameJson, type CrmRepository, type RecordWrite } from '#/server/crm/repository'
import { likeness, normName } from '#/genius/intelligence/names'
import { ApiError } from '#/server/http'
import { formatInZone, isValidTimeZone, wallParts, zonedWallToUtc } from '#/scheduling/tz'
import { SchemaCatalogTools } from './catalogTools'
import type { Outreach } from './outreach'
import { MAX_READ, cmp, currencyField, currencyOf, dec } from './recordSets'

/**
 * Genius's data tools, executed on the server against ONE workspace as the signed-in user (the repository runs every query as
 * them, so the database enforces membership, permissions and field access). Names the model uses ("Deals", "Stage", "Won")
 * are resolved to ids here; anything that matches several things comes back as a question instead of a guess. Writes return
 * the record as read back from the database after the change, never what was sent.
 */
export type ToolOutcome =
  | { status: 'ok'; result: unknown; verified?: true }
  | { status: 'needs_clarification'; question: string; candidates?: Candidate[] }
  /** a write that nobody approved yet: what it would do, and nothing was done */
  | { status: 'needs_confirmation'; summary: string; item: ActionItem }
  | { status: 'error'; code: string; message: string; details?: Record<string, unknown> }

export interface Candidate {
  id: string
  module: string
  label: string
  preview: Record<string, unknown>
}

/** The signed-in user's own account (credits, storage, files); absent when the server has no service-role key. */
export interface AccountTools {
  creditBalance(): Promise<unknown>
  storageUsage(): Promise<unknown>
  listFiles(): Promise<unknown>
}

type Field = { id: string; name: string; label: string; type: string; options?: { id: string; label: string }[]; pipeline?: unknown; relation?: { moduleId?: string; cardinality?: string } }

const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, ' ')
const singular = (s: string) => norm(s).replace(/(ies)$/, 'y').replace(/s$/, '')
const fieldsOf = (m: CrmModuleRow) => m.fields as unknown as Field[]

class Clarify extends Error {
  constructor(public question: string, public candidates?: Candidate[]) {
    super(question)
  }
}
class ToolError extends Error {
  constructor(public code: string, message: string, public details: Record<string, unknown> = {}) {
    super(message)
  }
}

/** one write, worked out but not made: what a person is shown and what is sent to the database come from the same place */
interface PlannedWrite {
  item: Omit<ActionItem, 'id'>
  write: RecordWrite
  result: (back: CrmRecordRow) => Record<string, unknown>
}

export class GeniusDataTools {
  private modules: CrmModuleRow[] | null = null
  /** preview only: records as they would look after the earlier steps of the same plan */
  private readonly previewed = new Map<string, CrmRecordRow>()
  /** versions produced by this plan's own approved writes, so its next step on the same record is not mistaken for someone else's change */
  private readonly ownVersion = new Map<string, number>()

  constructor(
    private readonly repo: CrmRepository,
    private readonly workspaceId: string,
    private readonly newId: () => string = () => `rec_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
    private readonly account?: AccountTools,
    private readonly outreach?: Outreach,
  ) {}

  private accountTools(): AccountTools {
    if (!this.account) throw new ToolError('setup_required', 'Account information is not available on this server yet (SUPABASE_SERVICE_ROLE_KEY is not set).')
    return this.account
  }

  private async allModules(): Promise<CrmModuleRow[]> {
    if (!this.modules) this.modules = (await this.repo.snapshot(this.workspaceId, null, 1)).modules ?? []
    return this.modules
  }

  async module(ref: string): Promise<CrmModuleRow> {
    const mods = await this.allModules()
    const exact = mods.find((m) => m.id === ref)
    if (exact) return exact
    const byName = mods.filter((m) => norm(m.name) === norm(ref))
    const hits = byName.length ? byName : mods.filter((m) => singular(m.name) === singular(ref))
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) throw new Clarify(`Several modules are called “${ref}”. Which one: ${hits.map((m) => m.name).join(', ')}?`)
    throw new ToolError('module_not_found', `There is no module called “${ref}”. Modules here: ${mods.map((m) => m.name).join(', ') || 'none yet'}.`)
  }

  field(m: CrmModuleRow, ref: string): Field {
    const fs = fieldsOf(m)
    const hit = fs.find((f) => f.id === ref) ?? fs.filter((f) => norm(f.name || '') === norm(ref) || norm(f.label) === norm(ref))
    if (!Array.isArray(hit)) return hit
    if (hit.length === 1) return hit[0]
    if (hit.length > 1) throw new Clarify(`“${ref}” matches several fields in ${m.name}: ${hit.map((f) => f.label).join(', ')}. Which one?`)
    throw new ToolError('field_not_found', `${m.name} has no field “${ref}”. Fields: ${fs.map((f) => f.label).join(', ')}.`)
  }

  private optionId(f: Field, v: unknown): unknown {
    if (!f.options?.length || typeof v !== 'string') return v
    const o = f.options.find((x) => x.id === v) ?? f.options.find((x) => norm(x.label) === norm(v))
    if (!o) throw new ToolError('validation_failed', `“${v}” is not an option of ${f.label}. Options: ${f.options.map((x) => x.label).join(', ')}.`)
    return o.id
  }

  /** labels/names -> field ids, option labels -> option ids */
  mapValues(m: CrmModuleRow, values: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(values)) {
      const f = this.field(m, k)
      if (f.type === 'multiSelect' || f.type === 'checkboxes') {
        const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\s*,\s*/).filter(Boolean) : v
        out[f.id] = Array.isArray(list) ? list.map((x) => this.optionId(f, x)) : list
      } else if (f.type === 'number' || f.type === 'currency' || f.type === 'percentage' || f.type === 'rating') out[f.id] = typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v.replace(/[, ]/g, ''))) ? Number(v.replace(/[, ]/g, '')) : v
      else if (f.type === 'yesNo') out[f.id] = typeof v === 'string' ? /^(yes|true|y|1|haan)$/i.test(v.trim()) : v
      else out[f.id] = this.optionId(f, v)
    }
    return out
  }

  /**
   * A link given by name ("customer: Sara Khan") becomes the id of that record. One record with that name is used, none is an error that
   * offers the closest names, several are a question: a link is never made to a guess.
   */
  private async resolveLinks(m: CrmModuleRow, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out = { ...data }
    for (const f of fieldsOf(m)) {
      if (f.type !== 'relationship' || !(f.id in out)) continue
      const v = out[f.id]
      const one = async (x: unknown): Promise<unknown> => {
        if (typeof x !== 'string' || !x.trim()) return x
        const byId = /^[A-Za-z0-9_-]{1,80}$/.test(x) ? await this.repo.getRecord(this.workspaceId, x).catch((e) => { if (e instanceof ApiError && e.status === 404) return null; throw e }) : null
        if (byId && !byId.deletedAt && (!f.relation?.moduleId || byId.moduleId === f.relation.moduleId)) return byId.id
        const target = f.relation?.moduleId ? (await this.allModules()).find((t) => t.id === f.relation!.moduleId) : undefined
        const { exact, close } = await this.named(x, target)
        const where = target?.name ?? 'the linked module'
        if (exact.length === 1) return exact[0].id
        if (exact.length > 1) throw new Clarify(`${exact.length} records in ${where} are called “${x}”. Which one should ${f.label} point to?`, await Promise.all(exact.slice(0, 6).map((r) => this.candidate(r))))
        if (close.length) throw new Clarify(`There is no “${x}” in ${where}. Did you mean one of these?`, await Promise.all(close.slice(0, 5).map((r) => this.candidate(r))))
        throw new ToolError('link_not_found', `There is no “${x}” in ${where} yet, so ${f.label} cannot point to it. Add it first, then ask again.`)
      }
      out[f.id] = Array.isArray(v) ? await Promise.all(v.map(one)) : await one(v)
    }
    return out
  }

  /** the records with this very name (accents, case, spacing and punctuation aside) or this value, and the ones that only look like it */
  private async named(said: string, m?: CrmModuleRow): Promise<{ exact: CrmRecordRow[]; close: CrmRecordRow[] }> {
    const mods = await this.allModules()
    const label = (r: CrmRecordRow) => { const x = mods.find((y) => y.id === r.moduleId); return x ? this.label(x, r) : r.id }
    const want = normName(said)
    const seen = new Map<string, CrmRecordRow>()
    const add = (rs: CrmRecordRow[]) => { for (const r of rs) seen.set(r.id, r) }
    const isIt = (r: CrmRecordRow) => normName(label(r)) === want || Object.values(r.data).some((v) => typeof v === 'string' && normName(v) === want)
    add((await this.repo.queryRecords(this.workspaceId, m?.id ?? null, { search: said, limit: 50 })).records)
    const pick = () => { const all = [...seen.values()].filter(isIt); const byName = all.filter((r) => normName(label(r)) === want); return byName.length ? byName : all }
    let exact = pick()
    if (exact.length) return { exact, close: [] }
    // the database looks for the text as typed: another spacing, an accent or a slip finds nothing there, so each word and then the newest records are compared here
    for (const w of want.split(' ').filter((x) => x.length > 2).slice(0, 4)) add((await this.repo.queryRecords(this.workspaceId, m?.id ?? null, { search: w, limit: 50 })).records)
    exact = pick()
    if (exact.length) return { exact, close: [] }
    add((await this.repo.queryRecords(this.workspaceId, m?.id ?? null, { limit: 500, orderBy: 'updatedAt', desc: true })).records)
    exact = pick()
    const close = [...seen.values()].map((r) => ({ r, n: likeness(label(r), said) })).filter((x) => x.n >= 0.75).sort((a, b) => b.n - a.n).slice(0, 8).map((x) => x.r)
    return { exact, close }
  }

  /** a link chosen by id while other records share that name: the person has to have said something that tells them apart */
  async sameNameLinks(module: unknown, recordId: unknown, values: unknown, said: string): Promise<{ question: string; candidates: Candidate[] } | null> {
    if (!values || typeof values !== 'object') return null
    const m = typeof module === 'string' ? await this.module(module).catch(() => null) : typeof recordId === 'string' ? (await this.record(recordId).catch(() => null))?.m ?? null : null
    if (!m) return null
    for (const [k, v] of Object.entries(values)) {
      const f = fieldsOf(m).find((x) => x.id === k || norm(x.label) === norm(k) || norm(x.name || '') === norm(k))
      if (f?.type !== 'relationship' || typeof v !== 'string') continue
      const t = await this.candidateById(v)
      if (!t) continue
      const target = (await this.allModules()).find((x) => x.name === t.module)
      const { exact } = await this.named(t.label, target)
      if (exact.length < 2) continue
      const all = exact.map((r) => this.brief(target, r))
      const text = said.toLowerCase()
      const tells = (c: Candidate) => text.includes(c.id.toLowerCase()) || Object.values(c.preview).some((x) => (typeof x === 'string' || typeof x === 'number') && normName(String(x)) !== normName(c.label) && String(x).length > 2 && text.includes(String(x).toLowerCase()) && all.filter((o) => Object.values(o.preview).includes(x)).length === 1)
      if (!tells(t)) return { question: `${all.length} records in ${t.module} are called “${t.label}”. Which one should ${f.label} point to?`, candidates: all.slice(0, 6) }
    }
    return null
  }

  private mapWhere(m: CrmModuleRow, where: { field: string; op: string; value?: unknown }[] = []) {
    return where.map((c) => {
      const f = this.field(m, c.field)
      return { field: f.id, op: c.op, value: c.value === undefined ? undefined : this.optionId(f, c.value) }
    })
  }

  // ---- what the remembered record sets (recordSets.ts) read: always the database as it is now, as the person asking ----
  async moduleNow(id: string): Promise<CrmModuleRow | null> { return (await this.allModules()).find((m) => m.id === id) ?? null }
  conditions(m: CrmModuleRow, where: unknown): { field: string; op: string; value?: unknown }[] { return Array.isArray(where) ? this.mapWhere(m, where as { field: string; op: string; value?: unknown }[]) : [] }
  /** the ids that fit, at most `max`; `total` counts all of them */
  async idsWhere(moduleId: string, q: { search?: string; where?: unknown[] }, max: number): Promise<{ total: number; records: CrmRecordRow[] }> {
    const records: CrmRecordRow[] = []
    for (;;) {
      const page = await this.repo.queryRecords(this.workspaceId, moduleId, { ...q, limit: Math.min(500, max - records.length), offset: records.length, orderBy: 'createdAt', desc: false })
      records.push(...page.records)
      if (!page.records.length || records.length >= Math.min(page.total, max)) return { total: page.total, records }
    }
  }
  /** the current rows behind these ids; one that is deleted, moved to another module or no longer readable is not in it */
  async rowsNow(moduleId: string, ids: readonly string[]): Promise<Map<string, CrmRecordRow>> {
    if (ids.length > 40) return this.repo.readRecords(this.workspaceId, moduleId, ids)
    const rows = await Promise.all(ids.map((id) => this.repo.getRecord(this.workspaceId, id).catch((e: unknown) => { if (e instanceof ApiError && e.code === 'record_not_found') return null; throw e })))
    return new Map(rows.flatMap((r) => (r && !r.deletedAt && r.moduleId === moduleId ? [[r.id, r] as const] : [])))
  }
  titleOf(m: CrmModuleRow, r: CrmRecordRow): string { return this.label(m, r) }
  textOf(f: { id: string; label: string; type: string; name: string }, v: unknown): Promise<string> { return this.shown(f, v) }

  displayField(m: CrmModuleRow): Field | undefined {
    const fs = fieldsOf(m)
    return fs.find((f) => /^(name|title|full name|company|subject)$/i.test(f.label) || /^(name|title)$/i.test(f.name)) ?? fs.find((f) => f.type === 'shortText')
  }

  private label(m: CrmModuleRow, r: CrmRecordRow): string {
    const f = this.displayField(m)
    const v = f ? r.data[f.id] : undefined
    return typeof v === 'string' && v.trim() ? v : r.id
  }

  /** what the model sees of a record: labels instead of ids, option labels instead of option ids */
  present(m: CrmModuleRow, r: CrmRecordRow, max = 12): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const f of fieldsOf(m).slice(0, max)) {
      const v = r.data[f.id]
      if (v === undefined || v === null || v === '') continue
      out[f.label] = f.options?.length ? (Array.isArray(v) ? v.map((x) => f.options!.find((o) => o.id === x)?.label ?? x) : (f.options.find((o) => o.id === v)?.label ?? v)) : v
    }
    return out
  }

  private async candidate(r: CrmRecordRow): Promise<Candidate> {
    const m = (await this.allModules()).find((x) => x.id === r.moduleId)
    return { id: r.id, module: m?.name ?? r.moduleId, label: m ? this.label(m, r) : r.id, preview: m ? this.present(m, r, 6) : r.data }
  }

  private async record(id: string): Promise<{ r: CrmRecordRow; m: CrmModuleRow }> {
    const r = this.previewed.get(id) ?? (await this.repo.getRecord(this.workspaceId, id))
    if (r.deletedAt) throw new ToolError('record_deleted', 'That record is in the trash.')
    const m = (await this.allModules()).find((x) => x.id === r.moduleId)
    if (!m) throw new ToolError('module_not_found', 'That record belongs to a module that no longer exists.')
    return { r, m }
  }

  /**
   * Records in the order of one field, over everything that fits and not only one page. Numbers are compared as numbers (the database orders
   * them as text), each currency on its own; records that share the last place are all included, and the ones without a value are counted.
   */
  private async ranked(m: CrmModuleRow | null, a: Record<string, any>): Promise<unknown> {
    if (!m) throw new Clarify('Which module should I put in order?')
    const numbers = fieldsOf(m).filter((f) => ['currency', 'number', 'percentage', 'rating', 'formula'].includes(f.type))
    const which = `Which field of ${m.name} should I compare${numbers.length ? `: ${numbers.map((f) => f.label).join(', ')}` : ''}?`
    let f: Field | undefined
    try { f = a.sortBy ? this.field(m, a.sortBy) : undefined } catch (e) { if (!(e instanceof ToolError)) throw e }
    f ??= numbers.length === 1 ? numbers[0] : undefined
    if (!f || f.type === 'password') throw new Clarify(which)
    const by = f, isNumber = numbers.includes(by), low = a.order === 'lowest'
    const all = await this.idsWhere(m.id, { search: a.query || undefined, where: this.mapWhere(m, a.where) }, MAX_READ)
    if (all.total > all.records.length) throw new ToolError('too_many_records', `${all.total} records fit, more than the ${MAX_READ} that can be put in order at once. Narrow it down first.`)
    const text = (r: CrmRecordRow) => { const v = r.data[by.id]; return v === undefined || v === null ? '' : String(by.options?.find((o) => o.id === v)?.label ?? v) }
    const compare = (x: CrmRecordRow, y: CrmRecordRow) => (isNumber ? cmp(dec(x.data[by.id])!, dec(y.data[by.id])!) : text(x).localeCompare(text(y))) * (low ? 1 : -1)
    const has = (r: CrmRecordRow) => (isNumber ? !!dec(r.data[by.id]) : !!text(r))
    const inCurrency = currencyOf(m), money = by.type === 'currency'
    const groups = new Map<string, CrmRecordRow[]>()
    for (const r of all.records.filter(has)) { const c = money ? inCurrency(by, r) : ''; groups.set(c, [...(groups.get(c) ?? []), r]) }
    const notes: string[] = [], picked: CrmRecordRow[] = []
    for (const [c, rows] of [...groups].sort((x, y) => y[1].length - x[1].length)) {
      rows.sort(compare)
      if (!a.top) { picked.push(...rows); continue }
      const last = rows[Math.min(a.top, rows.length) - 1], first = rows.filter((r, i) => i < a.top || compare(r, last) === 0), tied = rows.filter((r) => compare(r, last) === 0).length
      if (first.length > a.top) notes.push(`${tied} records share the same ${by.label} (${c ? `${c} ` : ''}${text(last)}), so all of them are included: say it is a tie`)
      picked.push(...first)
    }
    const blank = all.records.filter((r) => !has(r))
    if (!a.top) picked.push(...blank)
    if (groups.size > 1) notes.push(`${by.label} is in different currencies (${[...groups.keys()].map((c) => c || 'none given').join(', ')}). Each currency is in its own order; amounts in different currencies are not comparable, so never name one of them as the overall ${low ? 'lowest' : 'highest'}`)
    if (blank.length) notes.push(`${blank.length} ${blank.length === 1 ? 'record has' : 'records have'} no ${by.label} (or it is not visible to this person) and ${blank.length === 1 ? 'is' : 'are'} not ranked`)
    const shown = picked.slice(0, a.top ? 25 : (a.limit ?? 10))
    if (picked.length > shown.length) notes.push(`${shown.length} of ${picked.length} are listed here`)
    const records = await Promise.all(shown.map(async (r) => { const c = await this.candidate(r), cur = money ? inCurrency(by, r) : ''; return { ...c, preview: { ...c.preview, ...(has(r) ? { [by.label]: isNumber ? r.data[by.id] : text(r) } : {}), ...(cur ? { Currency: cur } : {}) } } }))
    return { total: all.total, records, sortedBy: by.label, order: low ? 'lowest first' : 'highest first', ...(a.top && picked.length === shown.length ? { top: a.top } : {}), ...(notes.length ? { note: `${notes.join('. ')}.` } : {}) }
  }

  /** "50K USD": the currency the person named is part of the question; when the model left it out, records in another one would be mixed in */
  async withCurrency(name: string, a: Record<string, any>, said: string): Promise<void> {
    if(name!=='find_records'&&name!=='aggregate_records')return
    if(!a.module&&/\bleads?\b/i.test(said))a.module='Leads'
    if(typeof a.module!=='string')return
    const m=await this.module(a.module).catch(()=>null),own=m?currencyField(m):undefined
    if(!m||!own||/\b(convert|conversion|exchange|converted)\b/i.test(said))return
    const codes=new Set((said.toUpperCase().match(/\b(?:USD|GBP|EUR|PKR|CAD|AUD|AED|SAR|INR|CNY|JPY|CHF|NZD|SGD)\b/g)??[]) as string[])
    for(const o of own.options??[])if(/^[a-z]{3}$/i.test(o.label)&&new RegExp('\\b'+o.label+'\\b','i').test(said))codes.add(o.label.toUpperCase())
    if(said.includes('£'))codes.add('GBP')
    if(said.includes('€'))codes.add('EUR')
    if(said.includes('$')&&!codes.size)codes.add('USD')
    if(codes.size!==1)return
    const code=[...codes][0]
    const label=own.options?.find(o=>o.label.toUpperCase()===code)?.label??code
    const filters=(a.where??[]).filter((w:{field:string})=>typeof w.field!=='string'||!(w.field===own.id||norm(w.field)===norm(own.label)||norm(w.field)===norm(own.name||'')))
    if(filters.length>=10)throw new ApiError(422,'too_many_filters','Narrow the request to keep the currency filter.')
    a.where=[...filters,{field:own.label,op:'equals',value:label}]
  }

  // ---- what the target check (targets.ts) needs to compare a chosen record with the others a message could mean ----
  private brief(m: CrmModuleRow | undefined, r: CrmRecordRow): Candidate {
    if (!m) return { id: r.id, module: r.moduleId, label: r.id, preview: {} }
    const secret = new Set(fieldsOf(m).filter((f) => f.type === 'password').map((f) => f.label))
    return { id: r.id, module: m.name, label: this.label(m, r), preview: Object.fromEntries(Object.entries(this.present(m, r)).filter(([k]) => !secret.has(k))) }
  }
  async candidateById(id: string): Promise<Candidate | null> {
    try { const { r, m } = await this.record(id); return this.brief(m, r) } catch (e) {
      if (e instanceof ToolError || (e instanceof ApiError && e.status === 404)) return null
      throw e
    }
  }
  async lookup(word: string, moduleName?: string): Promise<Candidate[]> {
    const mods = await this.allModules()
    const m = moduleName ? mods.find((x) => x.name === moduleName) : undefined
    const res = await this.repo.queryRecords(this.workspaceId, m?.id ?? null, { search: word, limit: 25 })
    return res.records.map((r) => this.brief(mods.find((x) => x.id === r.moduleId), r))
  }
  /** module and field names: they say where, never which record */
  async vocabulary(): Promise<Set<string>> {
    return new Set((await this.allModules()).flatMap((m) => [m.name, singular(m.name), ...fieldsOf(m).map((f) => f.label)]).flatMap((s) => norm(s).split(/[^\p{L}\p{M}\p{N}]+/u)).filter(Boolean))
  }
  async holdsValue(id: string, value: string): Promise<boolean> {
    try { return Object.values((await this.record(id)).r.data).some((v) => typeof v === 'string' && v.trim().toLowerCase() === value.trim().toLowerCase()) } catch (e) {
      if (e instanceof ToolError || (e instanceof ApiError && e.status === 404)) return false
      throw e
    }
  }
  /** could the same call have been meant for this other record? A contact without a stage is no rival in "move Ali to Won" */
  async couldApply(name: string, a: Record<string, any>, target: Candidate, other: Candidate): Promise<boolean> {
    const m = (await this.allModules()).find((x) => x.name === other.module)
    if (!m) return false
    try {
      if (name === 'move_stage') this.optionId(this.stageField(m, a.field), a.stage)
      else if (name === 'update_record') this.mapValues(m, a.values)
      else if (name === 'link_records' && target.module !== other.module && other.id !== a.targetId) this.field(m, a.field)
      else if (name === 'send_email' || name === 'schedule_meeting') {
        const mails = Object.values(other.preview).filter((v): v is string => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))
        return mails.length > 0 && !mails.some((v) => v.toLowerCase() === String(a.to ?? a.attendeeEmail ?? '').toLowerCase())
      }
      return true
    } catch { return false }
  }

  private stageField(m: CrmModuleRow, ref?: string): Field {
    if (ref) return this.field(m, ref)
    const fs = fieldsOf(m)
    const pipes = fs.filter((f) => f.pipeline)
    if (pipes.length === 1) return pipes[0]
    if (pipes.length > 1) throw new Clarify(`${m.name} has more than one pipeline (${pipes.map((f) => f.label).join(', ')}). Which one?`)
    const stage = fs.find((f) => /stage|status/i.test(f.label) && f.options?.length)
    if (stage) return stage
    throw new ToolError('validation_failed', `${m.name} has no pipeline or stage field.`)
  }

  /**
   * Independent read-back of a write a step reported as done: the stored record must exist, be in the state the step claims
   * (in or out of the trash), be at least the reported version and, at that same version, hold the values the step reported.
   * Returns null when the database agrees, otherwise a sentence saying what did not match.
   */
  async verifyWrite(name: string, result: unknown): Promise<string | null> {
    const claimed = (result ?? {}) as { id?: unknown; version?: unknown; values?: Record<string, unknown> }
    if (typeof claimed.id !== 'string') return 'The step did not say which record it changed.'
    let back: CrmRecordRow
    try {
      back = await this.repo.getRecord(this.workspaceId, claimed.id)
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return 'The record could not be found when it was read back.'
      throw e
    }
    if (name === 'delete_record') return back.deletedAt ? null : 'Reading the record back shows it is not in the trash.'
    if (back.deletedAt) return 'Reading the record back shows it is in the trash.'
    if (typeof claimed.version === 'number' && back.version < claimed.version) return `The database holds version ${back.version}, older than the reported version ${claimed.version}.`
    if (claimed.values && back.version === claimed.version) {
      const m = (await this.allModules()).find((x) => x.id === back.moduleId)
      if (m && !sameJson(this.present(m, back, 40), claimed.values)) return 'The stored values differ from what the step reported.'
    }
    return null
  }

  /** a stored value in words, complete (never shortened: the person approves exactly this); passwords are never shown */
  private async shown(f: Field, v: unknown): Promise<string> {
    if (v === undefined || v === null || v === '') return ''
    if (f.type === 'password') return '••••••'
    if (Array.isArray(v)) return (await Promise.all(v.map((x) => this.shown(f, x)))).join(', ')
    if (f.options?.length) return f.options.find((o) => o.id === v)?.label ?? String(v)
    if (f.type === 'relationship' && typeof v === 'string') {
      try { const t = await this.record(v); return this.label(t.m, t.r) } catch { return v }
    }
    if (typeof v === 'boolean') return v ? 'Yes' : 'No'
    return typeof v === 'object' ? JSON.stringify(v) : String(v)
  }

  private async changesOf(m: CrmModuleRow, before: Record<string, unknown>, data: Record<string, unknown>): Promise<ActionItem['changes']> {
    return Promise.all(Object.entries(data).map(async ([id, v]) => {
      const f = fieldsOf(m).find((x) => x.id === id)!
      return { label: f.label, before: await this.shown(f, before[id]), after: await this.shown(f, v) }
    }))
  }

  /** works out one write without making it */
  private async planWrite(name: string, a: Record<string, any>): Promise<PlannedWrite> {
    if (name === 'create_record') {
      const m = await this.module(a.module)
      const data = await this.resolveLinks(m, this.mapValues(m, a.values))
      const shown = this.displayField(m)
      const key = shown ? data[shown.id] : undefined
      if (!a.allowDuplicate && typeof key === 'string' && key.trim()) {
        const dup = await this.repo.queryRecords(this.workspaceId, m.id, { where: [{ field: shown!.id, op: 'equals', value: key }], limit: 5 })
        if (dup.total > 0) throw new Clarify(`${m.name} already has ${dup.total === 1 ? 'a record' : `${dup.total} records`} called “${key}”. Update ${dup.total === 1 ? 'it' : 'one of them'}, or create another one anyway?`, await Promise.all(dup.records.map((r) => this.candidate(r))))
      }
      const id = this.newId()
      return {
        item: { tool: name, summary: `Create ${typeof key === 'string' && key.trim() ? `“${key}”` : 'a record'} in ${m.name}`, destructive: false, changes: await this.changesOf(m, {}, data) },
        write: { op: 'create', id, moduleId: m.id, data, meta: { source: 'genius' }, mutationId: `genius:${id}` },
        result: (r) => ({ id: r.id, module: m.name, version: r.version, values: this.present(m, r, 40) }),
      }
    }
    const { r, m } = await this.record(a.recordId)
    const who = `“${this.label(m, r)}”`
    const base = { tool: name, destructive: false, recordId: r.id, recordVersion: r.version }
    const update = async (summary: string, data: Record<string, unknown>, result: PlannedWrite['result']): Promise<PlannedWrite> => ({ item: { ...base, summary, changes: await this.changesOf(m, r.data, data) }, write: { op: 'update', id: r.id, data }, result })
    switch (name) {
      case 'update_record':
        return update(`Change ${who} in ${m.name}`, await this.resolveLinks(m, this.mapValues(m, a.values)), (back) => ({ id: back.id, module: m.name, version: back.version, values: this.present(m, back, 40) }))
      case 'link_records': {
        const f = this.field(m, a.field)
        if (f.type !== 'relationship') throw new ToolError('validation_failed', `${f.label} is not a link field.`)
        const target = await this.record(a.targetId)
        if (f.relation?.moduleId && target.m.id !== f.relation.moduleId) throw new ToolError('validation_failed', `${f.label} links to ${(await this.allModules()).find((x) => x.id === f.relation!.moduleId)?.name ?? 'another module'}, not ${target.m.name}.`)
        const single = ['one-to-one', 'many-to-one', undefined].includes(f.relation?.cardinality)
        const cur = r.data[f.id]
        const next = single ? target.r.id : [...new Set([...(Array.isArray(cur) ? (cur as string[]) : []), target.r.id])]
        const linked = this.label(target.m, target.r)
        return update(`Link ${who} in ${m.name} to “${linked}”`, { [f.id]: next }, (back) => ({ id: back.id, version: back.version, field: f.label, linked }))
      }
      case 'move_stage': {
        const f = this.stageField(m, a.field)
        const stage = this.optionId(f, a.stage)
        return update(`Move ${who} in ${m.name} to “${f.options?.find((x) => x.id === stage)?.label ?? String(stage)}”`, { [f.id]: stage }, (back) => ({ id: back.id, version: back.version, [f.label]: f.options?.find((x) => x.id === back.data[f.id])?.label ?? back.data[f.id] }))
      }
      case 'delete_record':
        return { item: { ...base, summary: `Move ${who} (${m.name}) to the trash`, destructive: true, changes: [] }, write: { op: 'delete', id: r.id }, result: () => ({ id: r.id, module: m.name, inTrash: true }) }
      default:
        throw new ToolError('unknown_tool', 'Genius does not have that ability.')
    }
  }

  /** makes a planned write only when it is exactly the one a person approved, at the record version they were shown */
  private async write(name: string, a: Record<string, any>, approved?: ActionItem): Promise<ToolOutcome> {
    const p = await this.planWrite(name, a)
    if (!approved) {
      const old = p.item.recordId ? (await this.record(p.item.recordId)).r : undefined
      if (old) this.previewed.set(old.id, { ...old, data: { ...old.data, ...(p.write.data ?? {}) }, deletedAt: p.write.op === 'delete' ? 'preview' : null })
      return { status: 'needs_confirmation', summary: p.item.summary, item: { id: 's1', ...p.item } }
    }
    const same = approved.tool === name && approved.recordId === p.item.recordId && approved.summary === p.item.summary && sameJson(approved.changes, p.item.changes)
    const expected = p.item.recordId ? (this.ownVersion.get(p.item.recordId) ?? approved.recordVersion) : undefined
    if (!same || (p.item.recordId && (expected === undefined || expected !== p.item.recordVersion))) throw new ToolError('approval_stale', 'This changed after you reviewed it, so it was not done.')
    const before = p.item.recordId ? (await this.record(p.item.recordId)).r.data : {}
    const res = await this.repo.writeRecord(this.workspaceId, { ...p.write, ...(expected !== undefined ? { expectedVersion: expected } : {}) })
    const back = res.value as CrmRecordRow
    if (typeof back?.version === 'number') this.ownVersion.set(p.write.id, back.version)
    return { status: 'ok', verified: true, result: { ...p.result(back), record: await this.touched(back, p), ...(p.write.op === 'delete' ? {} : { changed: await this.changed(back, before) }) } }
  }

  /** which record this was, in the words the person uses for it: later messages ("that customer") refer to it by this */
  private async touched(back: CrmRecordRow, p: PlannedWrite): Promise<{ id: string; module: string; label: string; did: 'added' | 'changed' | 'removed' } | undefined> {
    const m = (await this.allModules()).find((x) => x.id === (back?.moduleId ?? p.write.moduleId))
    if (!m) return undefined
    return { id: p.write.id, module: m.name, label: back?.data ? this.label(m, back) : p.write.id, did: p.write.op === 'create' ? 'added' : p.write.op === 'delete' ? 'removed' : 'changed' }
  }

  /** every field that differs between the record before the write and the record as the database returned it after (its own rules included) */
  private async changed(back: CrmRecordRow, before: Record<string, unknown>): Promise<ActionItem['changes']> {
    const m = (await this.allModules()).find((x) => x.id === back?.moduleId)
    if (!m || !back.data) return []
    const ids = fieldsOf(m).map((f) => f.id).filter((id) => !sameJson(before[id] ?? null, back.data[id] ?? null))
    return this.changesOf(m, before, Object.fromEntries(ids.map((id) => [id, back.data[id]])))
  }

  /** an email or a meeting: the same rule as a record write. It goes out only when it is exactly what a person approved */
  private async reachOut(name: string, a: Record<string, any>, approved?: ActionItem): Promise<ToolOutcome> {
    const out = this.outreach
    if (!out) throw new ToolError('setup_required', 'Email and meetings are not available here. Nothing was sent.')
    const row = (label: string, after: string) => ({ label, before: '', after })
    const about = a.recordId ? await this.record(a.recordId) : null
    const who = about ? [row('For', `${this.label(about.m, about.r)} (${about.m.name})`)] : []
    let item: Omit<ActionItem, 'id'>
    let go: () => ReturnType<Outreach['sendEmail']>
    if (name === 'send_email') {
      const blank = /\[(?:your|my|name|company|recipient|date|time|insert)[^\]]{0,40}\]|\{\{[^}]*\}\}/i.exec(`${a.subject}\n${a.body}`)
      if (blank) throw new ToolError('validation_failed', `The email still has a blank to fill in: ${blank[0]}. Write the real text, or leave that part out.`)
      const s = await out.emailStatus(a.provider)
      if (!s.ok) throw new ToolError(s.code, s.message)
      item = { tool: name, summary: `Send an email to ${a.to}`, destructive: false, external: true, changes: [...who, row('From', s.from), row('To', a.to), row('Subject', a.subject), row('Message', a.body), row('Sent with', `Native integration · ${s.via}`)], ...(s.connectionRef ? { connectionRef: s.connectionRef } : {}) }
      go = () => out.sendEmail({ to: a.to, subject: a.subject, body: a.body, recordId: about?.r.id, moduleId: about?.m.id, provider: s.provider ?? a.provider, connectionRef: s.connectionRef })
    } else {
      if (!isValidTimeZone(a.timezone)) throw new Clarify('Which time zone is the meeting in, for example Asia/Karachi?')
      const [ymd, hm] = String(a.startLocal).split('T')
      const start = zonedWallToUtc(ymd, hm, a.timezone)
      const wall = Number.isNaN(start.getTime()) ? null : wallParts(start, a.timezone)
      if (!wall || wall.ymd !== ymd || wall.hm !== hm) throw new ToolError('validation_failed', `${a.startLocal} is not a real time in ${a.timezone}.`)
      if (start.getTime() <= Date.now()) throw new ToolError('validation_failed', `${formatInZone(start, a.timezone)} (${a.timezone}) is in the past.`)
      const s = await out.meetingStatus(a.provider)
      if (!s.ok) throw new ToolError(s.code, s.message)
      const minutes = a.durationMinutes ?? 30
      item = { tool: name, summary: `Book “${a.title}”`, destructive: false, external: true, changes: [...who, row('Title', a.title), row('When', formatInZone(start, a.timezone)), row('Time zone', a.timezone), row('Duration', `${minutes} minutes`), row('Invite', a.attendeeEmail ?? 'Nobody: no email address was given'), ...(a.description ? [row('Description', a.description)] : []), row('With', s.label), ...(s.account ? [row('Native account', s.account)] : [])], ...(s.connectionRef ? { connectionRef: s.connectionRef } : {}) }
      go = () => out.createMeeting({ provider: s.provider, title: a.title, description: a.description ?? '', start, durationMinutes: minutes, timezone: a.timezone, attendee: a.attendeeEmail, connectionRef: s.connectionRef, link: about ? { moduleId: about.m.id, recordId: about.r.id, label: this.label(about.m, about.r) } : undefined })
    }
    if (!approved) return { status: 'needs_confirmation', summary: item.summary, item: { id: 's1', ...item } }
    if (approved.tool !== name || approved.summary !== item.summary || approved.connectionRef !== item.connectionRef || !sameJson(approved.changes, item.changes)) throw new ToolError('approval_stale', 'This changed after you reviewed it, so it was not done.')
    const r = await go()
    return r.ok ? { status: 'ok', result: { report: r.report } } : { status: 'error', code: r.unsure ? 'outcome_unknown' : 'not_done', message: r.message }
  }

  /** runs a read; a write runs only with the item a person approved, and otherwise only describes itself */
  async run(name: string, args: Record<string, unknown>, o: { approved?: ActionItem } = {}): Promise<ToolOutcome> {
    try {
      return await this.exec(name, args, o)
    } catch (e) {
      if (e instanceof Clarify) return { status: 'needs_clarification', question: e.question, candidates: e.candidates }
      if (e instanceof ToolError) return { status: 'error', code: e.code, message: e.message, details: e.details }
      if (e instanceof ApiError) return { status: 'error', code: e.code, message: e.message, details: (e.extra.details as Record<string, unknown>) ?? {} }
      throw e
    }
  }

  private async exec(name: string, a: Record<string, any>, o: { approved?: ActionItem }): Promise<ToolOutcome> {
    const ws = this.workspaceId
    switch (name) {
      case 'list_modules': {
        const mods = (await this.allModules()).slice(0, 40)
        const counts = await Promise.all(mods.map(async (m) => ((await this.repo.aggregate(ws, m.id, 'count')) as { count: number }[])[0]?.count ?? 0))
        return { status: 'ok', result: mods.map((m, i) => ({ id: m.id, name: m.name, records: counts[i], fields: fieldsOf(m).slice(0, 40).map((f) => ({ label: f.label, type: f.type })) })) }
      }
      case 'describe_module': {
        const m = await this.module(a.module)
        return {
          status: 'ok',
          result: { id: m.id, name: m.name, fields: fieldsOf(m).map((f) => ({ label: f.label, name: f.name, type: f.type, options: f.options?.map((x) => x.label), pipeline: !!f.pipeline, linksTo: f.relation?.moduleId })) },
        }
      }
      case 'find_records': {
        const m = a.module ? await this.module(a.module) : null
        if (a.sortBy || a.top || a.order) return { status: 'ok', result: await this.ranked(m, a) }
        const res = await this.repo.queryRecords(ws, m?.id ?? null, { search: a.query || undefined, where: m ? this.mapWhere(m, a.where) : undefined, limit: a.limit ?? 10 })
        if (!res.total && a.query) {
          // nothing under the words as typed: the same name written differently, a slip, or a record in another module
          let hit = await this.named(a.query, m ?? undefined)
          const elsewhere = !!m && !hit.exact.length && !hit.close.length
          if (elsewhere) hit = await this.named(a.query)
          const keep = m && a.where?.length ? [] : (hit.exact.length ? hit.exact : hit.close).slice(0, a.limit ?? 10)
          if (keep.length) return { status: 'ok', result: { total: keep.length, records: await Promise.all(keep.map((r) => this.candidate(r))), note: `${hit.exact.length ? 'Found under a different spelling' : `Nothing is called exactly “${a.query}”; these are close. Ask the user whether one of them is meant before changing anything`}${elsewhere ? ` (not in ${m!.name})` : ''}.` } }
        }
        const candidates = await Promise.all(res.records.map((r) => this.candidate(r)))
        return { status: 'ok', result: { total: res.total, records: candidates, ...(a.query && res.total > 1 ? { note: 'Several records match. If the user meant one of them, ask which before changing anything.' } : {}) } }
      }
      case 'get_record': {
        const { r, m } = await this.record(a.recordId)
        const links = (await this.repo.related(ws, r.id)) as { direction: string; fieldId: string; recordId: string }[]
        return { status: 'ok', result: { id: r.id, module: m.name, version: r.version, values: this.present(m, r, 60), archived: r.archived, updatedAt: r.updatedAt, links: links.slice(0, 30) } }
      }
      case 'aggregate_records': {
        const m = await this.module(a.module)
        const field = a.field ? this.field(m, a.field) : null
        const group = a.groupBy ? this.field(m, a.groupBy) : null
        const rows = (await this.repo.aggregate(ws, m.id, a.metric, field?.id, group?.id, this.mapWhere(m, a.where))) as { group: string | null; value: number; count: number }[]
        return { status: 'ok', result: rows.map((x) => ({ group: group?.options?.find((op) => op.id === x.group)?.label ?? x.group, value: x.value, count: x.count })) }
      }
      case 'summarize_module': {
        const m = await this.module(a.module)
        const fs = fieldsOf(m)
        const total = ((await this.repo.aggregate(ws, m.id, 'count')) as { count: number }[])[0]?.count ?? 0
        const stage = fs.find((f) => f.pipeline) ?? fs.find((f) => f.options?.length && /stage|status/i.test(f.label))
        const byStage = stage ? ((await this.repo.aggregate(ws, m.id, 'count', null, stage.id)) as { group: string; count: number }[]).map((x) => ({ [stage.label]: stage.options?.find((op) => op.id === x.group)?.label ?? (x.group || '(none)'), count: x.count })) : undefined
        const totals: Record<string, unknown> = {}
        for (const f of fs.filter((x) => x.type === 'currency' || x.type === 'number').slice(0, 3)) totals[f.label] = ((await this.repo.aggregate(ws, m.id, 'sum', f.id)) as { value: number }[])[0]?.value ?? 0
        const latest = await this.repo.queryRecords(ws, m.id, { limit: 5, orderBy: 'updatedAt', desc: true })
        return { status: 'ok', result: { module: m.name, records: total, byStage, totals, recentlyChanged: await Promise.all(latest.records.map((r) => this.candidate(r))) } }
      }
      case 'create_record': case 'update_record': case 'link_records': case 'move_stage': case 'delete_record':
        return this.write(name, a, o.approved)
      case 'send_email': case 'schedule_meeting':
        return this.reachOut(name, a, o.approved)
      case 'get_credit_balance':
        return { status: 'ok', result: await this.accountTools().creditBalance() }
      case 'get_storage_usage':
        return { status: 'ok', result: await this.accountTools().storageUsage() }
      case 'list_files':
        return { status: 'ok', result: await this.accountTools().listFiles() }
      case 'catalog_objects': case 'catalog_fields': case 'catalog_relationships': case 'catalog_flows': case 'field_impact': case 'dataflow_runs': case 'test_dataflow':
        try {
          return { status: 'ok', result: await new SchemaCatalogTools(this.repo, ws).run(name, a) }
        } catch (e) {
          if (e instanceof ApiError) throw e
          throw new ToolError(String((e as { code?: string }).code ?? 'catalog_error'), e instanceof Error ? e.message : String(e))
        }
      default:
        throw new ToolError('unknown_tool', 'Genius does not have that ability.')
    }
  }
}
