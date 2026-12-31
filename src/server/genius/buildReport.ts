import type { ActionResult } from '#/genius/plan/dag'
import type { CrmRepository } from '#/server/crm/repository'
import type { WorkspaceShape } from './propose'
import { compileSchemaOps, holds, opLabel, verifySchemaAction, type SchemaOp } from './schemaOps'

/**
 * After a build: every planned item is read back from the database, independently of what the run reported, and is either built, missing or
 * failed. Modules are checked field by field (type, options and link), so "the module exists" can never hide a field that does not.
 */
export type ItemStatus = 'built' | 'missing' | 'failed'
export interface BuildItem { opId: string; kind: string; name: string; status: ItemStatus; reason?: string; fieldId?: string }
export interface BuildCounts { planned: number; built: number; missing: number; failed: number }
export interface BuildReport { counts: BuildCounts; byKind: Record<string, BuildCounts>; items: BuildItem[] }

type Field = { id: string; label: string; type: string; required?: boolean; currency?: string; options?: { id?: unknown; label?: unknown }[]; relation?: { moduleId: string; cardinality?:string; lookupFieldId?:string; deletePolicy?:string } }
const same = (a: unknown, b: unknown) => String(a ?? '').trim() === String(b ?? '').trim()
const KIND: Partial<Record<SchemaOp['op'], string>> = { 'module.create': 'module', 'field.add': 'field', 'formula.create': 'calculation', 'form.create': 'form', 'view.create': 'view', 'pipeline.create': 'pipeline', 'dashboard.create': 'dashboard', 'workflow.create': 'workflow', 'dataflow.create': 'data flow', 'records.create': 'records' }
const kindOf = (o: SchemaOp) => KIND[o.op] ?? 'change'
const fieldGap = (want: Field, have?: Field): string | undefined => {
  if (!have) return 'it is not in the module'
  if (have.type !== want.type) return `it is a ${have.type} field, not ${want.type}`
  if (!same(have.label, want.label)) return `it is labelled "${String(have.label ?? '').slice(0, 80)}", not "${want.label.slice(0, 80)}"`
  const lost = (want.options ?? []).filter((o) => o.id !== undefined && !(have.options ?? []).some((x) => x.id === o.id))
  if (lost.length) return `${lost.length} of its options ${lost.length === 1 ? 'is' : 'are'} not there`
  const relabelled = (want.options ?? []).filter((o) => o.label !== undefined && (have.options ?? []).some((x) => x.id === o.id && !same(x.label, o.label)))
  if (relabelled.length) return `${relabelled.length} of its options ${relabelled.length === 1 ? 'has' : 'have'} a different label`
  if (want.required !== undefined && !!have.required !== !!want.required) return want.required ? 'it is not required' : 'it is required'
  if (want.currency && have.currency && want.currency !== have.currency) return `its currency is ${have.currency}, not ${want.currency}`
  if (want.relation && have.relation?.moduleId !== want.relation.moduleId) return 'it links to a different module'
  if(want.relation && !holds(have.relation,want.relation))return 'its relationship configuration differs from the approved link'
  return undefined
}
/** the approved details of a planned field, checked against what was read back from the database */
export const fieldMismatch = fieldGap
/** only "it does not exist" means missing; a read that failed for another reason says nothing about the item, so it stops the check */
const gone = <T>(value: T) => (e: unknown): T => { if ((e as { status?: number } | null)?.status === 404) return value; throw e }
/** many operations read the same module: each is fetched once */
function once(repo: CrmRepository): CrmRepository {
  const seen = new Map<string, unknown>()
  return new Proxy(repo, {
    get(t, k) {
      const v = (t as unknown as Record<PropertyKey, unknown>)[k]
      if (typeof v !== 'function') return v
      if (k !== 'getModule' && k !== 'getObject') return v.bind(t)
      return (...a: unknown[]) => { const key = `${String(k)}:${a.join('|')}`; if (!seen.has(key)) seen.set(key, v.apply(t, a)); return seen.get(key) }
    },
  })
}

export async function verifyBuild(repo0: CrmRepository, ws: string, ops: SchemaOp[], results: ActionResult[]): Promise<BuildReport> {
  const repo = once(repo0)
  const compiled = new Map(compileSchemaOps(ops, ws).map((a) => [a.id, a]))
  const resultOf = new Map(results.map((r) => [r.id, r]))
  const nameOf = (id: string) => { const o = ops.find((x) => x.id === id); return o ? opLabel(o) ?? id : id }
  // a field the same plan changes or removes later is judged by that later step
  const later = new Set(ops.flatMap((o) => (o.op === 'field.delete' || o.op === 'field.update' ? [`${o.moduleId}.${o.fieldId}`] : [])))
  const items: BuildItem[] = []
  for (const o of ops) {
    const r = resultOf.get(o.id)
    const kind = kindOf(o)
    const name = opLabel(o) ?? o.id
    const blockers = r?.status === 'blocked' ? compiled.get(o.id)!.dependsOn.filter((d) => resultOf.get(d)?.status !== 'done') : []
    const skipped = r?.status === 'blocked' ? (blockers.length ? `not attempted, because ${blockers.map(nameOf).join(', ')} did not finish` : r.error ?? 'not attempted') : undefined
    if (o.op === 'module.create') {
      const m = (await repo.getModule(ws, o.module.id).catch(gone(null))) as unknown as { name?: string; fields: Field[]; deletedAt?: string | null } | null
      const there = !!m && !m.deletedAt
      const renamed = there && m!.name !== undefined && !same(m!.name, o.module.name)
      const error = r?.status === 'failed' ? r.error : undefined
      items.push({ opId: o.id, kind, name, status: there && !renamed ? 'built' : error ? 'failed' : 'missing', ...(there && !renamed ? {} : { reason: renamed ? `it is named "${String(m!.name).slice(0, 80)}", not "${o.module.name.slice(0, 80)}"` : error ?? skipped ?? 'it was not found when read back' }) })
      for (const f of o.module.fields as Field[]) {
        if (later.has(`${o.module.id}.${f.id}`)) continue
        const gap = there ? fieldGap(f, m!.fields.find((x) => x.id === f.id)) : 'its module is not there'
        items.push({ opId: o.id, kind: 'field', name: `${name} › ${f.label}`, fieldId: f.id, status: gap ? 'missing' : 'built', ...(gap ? { reason: gap } : {}) })
      }
      continue
    }
    if (o.op === 'records.create') {
      // each record is its own item: a step that failed may still have saved most of them, and only the database knows which
      const back = r?.status === 'done' ? null : await repo.readRecords(ws, o.moduleId, o.records.map((x) => x.id))
      for (const x of o.records) {
        const there = !back || back.has(x.id)
        const label = Object.values(x.values).find((v) => typeof v === 'string' && v.trim()) as string | undefined
        items.push({ opId: o.id, kind: 'record', name: (label ?? x.id).slice(0, 120), status: there ? 'built' : r?.status === 'failed' ? 'failed' : 'missing', ...(there ? {} : { reason: skipped ?? r?.error ?? 'it was not found when read back' }) })
      }
      continue
    }
    if (r?.status === 'failed') { items.push({ opId: o.id, kind, name, status: 'failed', reason: r.error ?? 'it failed' }); continue }
    // record steps were already read back row by row when they ran; reading thousands again would add nothing
    const ok = o.op.startsWith('records.') ? r?.status === 'done' : await verifySchemaAction(repo, ws, compiled.get(o.id)!).catch(gone(false))
    items.push({ opId: o.id, kind, name, status: ok ? 'built' : 'missing', ...(ok ? {} : { reason: skipped ?? 'it was not found as planned when read back' }) })
  }
  const zero = (): BuildCounts => ({ planned: 0, built: 0, missing: 0, failed: 0 })
  const counts = zero()
  const byKind: Record<string, BuildCounts> = {}
  for (const i of items) for (const c of [counts, (byKind[i.kind] ??= zero())]) { c.planned++; c[i.status]++ }
  return { counts, byKind, items }
}

const plural = (n: number, k: string) => `${n} ${k}${n === 1 || k.endsWith('s') ? '' : 's'}`
/** the report in words, with every item that is not there named (up to a readable number) */
export function reportText(r: BuildReport): string {
  const kinds = Object.entries(r.byKind).filter(([, c]) => c.built).map(([k, c]) => plural(c.built, k)).join(', ')
  const lines = [`Read back: ${r.counts.built} of ${r.counts.planned} planned items are there${kinds ? ` (${kinds})` : ''}${r.counts.missing || r.counts.failed ? `; ${r.counts.missing} missing, ${r.counts.failed} failed` : ''}.`]
  const bad = r.items.filter((i) => i.status !== 'built')
  for (const i of bad.slice(0, 12)) lines.push(`- ${i.status === 'failed' ? 'Failed' : 'Missing'}: ${i.kind} ${i.name}${i.reason ? ` (${i.reason})` : ''}`)
  if (bad.length > 12) lines.push(`- and ${bad.length - 12} more`)
  return lines.join('\n')
}

/**
 * What it takes to finish the build: `corrected` are the failed operations after the specialists fixed them. Steps that never ran are taken
 * over as they were approved; a planned field that an existing module lacks becomes an addition to that module.
 */
export function repairOps(ops: SchemaOp[], report: BuildReport, corrected: SchemaOp[], shape: WorkspaceShape): SchemaOp[] {
  const have = new Map(shape.modules.map((m) => [m.id, new Set(m.fields.map((f) => f.id))]))
  const out: SchemaOp[] = [...corrected]
  const taken = new Set(corrected.map((o) => o.id))
  const push = (o: SchemaOp) => { if (!taken.has(o.id)) { taken.add(o.id); out.push(o) } }
  for (const o of ops) {
    const bad = report.items.filter((i) => i.opId === o.id && i.status !== 'built')
    if (!bad.length || taken.has(o.id)) continue
    if (o.op === 'module.create' && have.has(o.module.id)) {
      for (const f of o.module.fields) if (!have.get(o.module.id)!.has(f.id) && !corrected.some((c) => c.op === 'field.add' && c.moduleId === o.module.id && c.field.id === f.id)) push({ id: `${o.id}_${f.id}`.slice(0, 160), op: 'field.add', moduleId: o.module.id, field: f })
      continue
    }
    // only the records that are not there yet, exactly as they were approved
    if (o.op === 'records.create') { const lacking = o.records.filter((_, i) => bad.some((b) => b === report.items.filter((x) => x.opId === o.id)[i])); if (lacking.length) push({ ...o, records: lacking }); continue }
    push(o)
  }
  const ids = new Set(out.map((o) => o.id))
  return out.map((o) => { if (!o.dependsOn?.length) return o; const left = o.dependsOn.filter((d) => ids.has(d)); const { dependsOn: _d, ...rest } = o; return (left.length ? { ...rest, dependsOn: left } : rest) as SchemaOp })
}
