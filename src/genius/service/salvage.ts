import { blueprintToOps, type AnyOp } from '../compiler/apply'
import { pruneUnimplementable, type Issue, type ValidationOutcome } from '../validation'

/**
 * Salvage: when a design still has problems after the repair attempts, build everything that IS correct and say plainly what was left out.
 *
 * Errors surface in layers (a broken reference hides the formula and dashboard rules behind it), so two repair rounds rarely clear them all and the
 * whole request used to fail. Here each failing COMPONENT (one relationship, one formula, one dashboard widget, one workflow...) is set aside, the
 * rest is checked again with the full validator, and this repeats until it passes. Nothing invalid is ever kept: the result is validated by the same
 * rules as a design that needed no salvage. What was set aside is returned with the reason, so it can be shown and asked for again.
 */
export interface Omitted { kind: string; id: string; where?: string; reason: string }
export interface Rebound { from: string; to: string; where: string; module: string; why: string }
export interface Salvaged { raw: unknown; outcome: ValidationOutcome; omitted: Omitted[]; rounds: number; /** references to a field that does not exist, bound to the one real field they meant */ rebound?: Rebound[] }

type Obj = Record<string, any>
const ARRAYS = ['modules', 'relationships', 'forms', 'layouts', 'views', 'pipelines', 'workflows', 'formulas', 'dashboards', 'dataFlows', 'roles', 'permissions'] as const
const KIND: Record<string, string> = { modules: 'module', relationships: 'relationship', forms: 'form', layouts: 'layout', views: 'view', pipelines: 'pipeline', workflows: 'automation', formulas: 'calculation', dataFlows: 'data flow', dashboards: 'dashboard', roles: 'role', permissions: 'permission' }
const OP_ARRAY: Record<string, { arr: (typeof ARRAYS)[number]; key: string }> = {
  add_role: { arr: 'roles', key: 'role' }, add_module: { arr: 'modules', key: 'module' }, add_relationship: { arr: 'relationships', key: 'relationship' },
  add_pipeline: { arr: 'pipelines', key: 'pipeline' }, add_formula: { arr: 'formulas', key: 'formula' }, add_form: { arr: 'forms', key: 'form' },
  add_view: { arr: 'views', key: 'view' }, add_workflow: { arr: 'workflows', key: 'workflow' }, add_dashboard: { arr: 'dashboards', key: 'dashboard' },
  add_dataflow: { arr: 'dataFlows', key: 'dataFlow' }, update_permissions: { arr: 'permissions', key: 'rule' }, update_layout: { arr: 'layouts', key: 'layout' },
}

const idOf = (x: Obj | undefined) => (x && (x.id ?? x.moduleId)) as string | undefined
const name = (x: Obj | undefined, fallback: string) => String(x?.name ?? x?.label ?? x?.title ?? x?.singular ?? fallback)

/** which component of the design a problem is about, as something removable from the raw design (or null when it cannot be told) */
function target(path: string, bp: Obj, keptOps: AnyOp[]): { arr: (typeof ARRAYS)[number]; match: (x: Obj, i: number) => boolean; field?: string; sub?: string } | null {
  const ops = /^ops\[(\d+)\]$/.exec(path)
  if (ops) {
    const op = keptOps[Number(ops[1])] as Obj | undefined
    const m = op && OP_ARRAY[op.op]
    if (!op || !m) return null
    const comp = op[m.key] as Obj
    // the permission rules are compiled in the order they are listed, so the Nth such op is the Nth rule
    if (m.arr === 'permissions') { const i = keptOps.slice(0, Number(ops[1])).filter((o) => (o as Obj).op === 'update_permissions').length; return { arr: 'permissions', match: (_x, j) => j === i } }
    if (m.arr === 'layouts') return { arr: 'layouts', match: (x) => x.moduleId === comp.moduleId }
    return { arr: m.arr, match: (x) => x.id === comp.id }
  }
  // a bare id (the compiler names a formula by its id alone): the component with that id, calculations first
  if (/^[A-Za-z0-9_-]+$/.test(path)) {
    for (const arr of ['formulas', 'dataFlows', 'workflows', 'pipelines', 'views', 'forms', 'dashboards', 'relationships'] as const) if ((bp[arr] as Obj[] | undefined)?.some((x) => x.id === path)) return { arr, match: (x) => x.id === path }
    return null
  }
  const s = path.split('.')
  const [root, a, b, c] = s
  if (!(ARRAYS as readonly string[]).includes(root)) return null
  const arr = root as (typeof ARRAYS)[number]
  const num = (v?: string) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined)
  const byRef = (ref: string, i: number, x: Obj) => (num(a) !== undefined ? i === num(a) : x.id === ref)
  if (arr === 'modules' && b === 'fields' && c !== undefined) return { arr, match: (x, i) => byRef(a, i, x), field: c }
  if (arr === 'formulas' && b !== undefined && num(a) === undefined) return { arr, match: (x) => x.moduleId === a && x.id === b }
  if (arr === 'pipelines' && b !== undefined && num(a) === undefined) return { arr, match: (x) => x.moduleId === a }
  if (arr === 'dashboards' && b !== undefined) return { arr, match: (x, i) => byRef(a, i, x), sub: b }
  if (a === undefined) return null
  return { arr, match: (x, i) => byRef(a, i, x) }
}

// ---- reference binding ----------------------------------------------------------------------------------------------
// An agent that wrote "pipeline_stage" when the module's real field is "stage" is not wrong about what it wanted, only about the id.
// Before a component is thrown away for an unknown field, the reference is checked against the module's ACTUAL fields (the design's own
// registry) and, when exactly one real field is meant, rebound to it. Deterministic: no model is asked, nothing is invented, and an
// ambiguous or unmatched name still leaves the component out as before.
const STOP = new Set(['id', 'the', 'of', 'field'])
const stem = (w: string) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w)
const tokens = (x: string): string[] => x.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)).map(stem)
/** the one real field a wrong id means, or null when none or more than one could be meant */
const GENERIC = new Set(['pipeline', 'current', 'main', 'primary'])
/**
 * `context` is the name of the module the field belongs to. Words in the wrong id that are only the module's own name ("deal_stage" on Deals)
 * or a generic word ("pipeline_stage") may be ignored; any other extra word ("stage_typo", "status_old") means a different field, so no match.
 */
export function resolveField(bad: string, fields: Obj[], context = ''): { id: string; why: string } | null {
  const bt = tokens(bad)
  if (!bt.length) return null
  const exact = fields.filter((f) => tokens(String(f.id)).join(' ') === bt.join(' ') || tokens(String(f.label ?? f.name ?? '')).join(' ') === bt.join(' '))
  if (exact.length === 1) return { id: String(exact[0].id), why: `same name as "${exact[0].label ?? exact[0].id}"` }
  if (exact.length > 1) return null
  const ctx = new Set([...tokens(context), ...GENERIC])
  const scored = fields.map((f) => {
    const sets = [tokens(String(f.id)), tokens(String(f.label ?? f.name ?? ''))].filter((t) => t.length)
    let best = 0
    for (const ft of sets) {
      const overlap = ft.filter((t) => bt.includes(t)).length
      // every word of the real field appears in the wrong id ("pipeline_stage" -> Stage), or the other way round
      const extraBad = bt.filter((t) => !ft.includes(t) && !ctx.has(t))
      if (overlap && ((overlap === ft.length && !extraBad.length) || overlap === bt.length)) best = Math.max(best, overlap / Math.max(ft.length, bt.length) + overlap)
    }
    return { f, best }
  }).filter((x) => x.best > 0).sort((a, b) => b.best - a.best)
  if (!scored.length) return null
  if (scored.length > 1 && scored[0].best - scored[1].best < 0.25) return null
  return { id: String(scored[0].f.id), why: `"${bad}" matches the existing field "${scored[0].f.label ?? scored[0].f.id}"` }
}
const deepRename = (v: unknown, from: string, to: string): number => {
  let n = 0
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') { if (x === from) { n++; return to } return x.includes(`{{${from}}}`) ? (n++, x.split(`{{${from}}}`).join(`{{${to}}}`)) : x }
    if (Array.isArray(x)) { x.forEach((y, i) => { x[i] = walk(y) }); return x }
    if (x && typeof x === 'object') { for (const k of Object.keys(x)) (x as Obj)[k] = walk((x as Obj)[k]); return x }
    return x
  }
  walk(v)
  return n
}
const UNKNOWN = /unknown field "([^"]+)"(?: of "([^"]+)")?/i
/** bind one unknown-field problem to a real field; returns what was done, or null (the component is then set aside as before) */
function rebind(bp: Obj, issue: Issue, keptOps: AnyOp[]): Rebound | null {
  const m = UNKNOWN.exec(issue.message)
  if (!m) return null
  const t = target(issue.path, bp, keptOps)
  const list = t && (bp[t.arr] as Obj[] | undefined)
  if (!t || !Array.isArray(list)) return null
  const comp = list.find((x, j) => t.match(x, j))
  if (!comp) return null
  const modules = (bp.modules as Obj[] | undefined) ?? []
  const mod = m[2] ? modules.find((x) => x.name === m[2] || x.id === m[2] || x.singular === m[2]) : modules.find((x) => x.id === comp.moduleId)
  if (!mod || !Array.isArray(mod.fields)) return null
  const hit = resolveField(m[1], mod.fields as Obj[], name(mod, ''))
  if (!hit || hit.id === m[1]) return null
  let scope: unknown = comp
  if (t.sub !== undefined) { const parts = comp.components as Obj[] | undefined; scope = parts?.find((w, j) => (/^\d+$/.test(t.sub!) ? j === Number(t.sub) : w.id === t.sub)) }
  if (!scope || !deepRename(scope, m[1], hit.id)) return null
  return { from: m[1], to: hit.id, where: `${KIND[t.arr] ?? t.arr} ${name(comp, String(comp.id))}`, module: name(mod, String(mod.id)), why: hit.why }
}

/** remove the component a problem is about; returns what was removed, or null when nothing matched */
function setAside(bp: Obj, issue: Issue, keptOps: AnyOp[]): Omitted | null {
  const t = target(issue.path, bp, keptOps)
  if (!t) return null
  const list = bp[t.arr] as Obj[] | undefined
  if (!Array.isArray(list)) return null
  const i = list.findIndex((x, j) => t.match(x, j))
  if (i < 0) return null
  const comp = list[i]
  const reason = issue.message.replace(/\s+/g, ' ').slice(0, 220)
  if (t.field !== undefined) {
    const fields = comp.fields as Obj[]
    const k = fields.findIndex((f, j) => (/^\d+$/.test(t.field!) ? j === Number(t.field) : f.id === t.field))
    if (k < 0) return null
    const f = fields[k]
    fields.splice(k, 1)
    return { kind: 'field', id: String(f.id ?? t.field), where: name(comp, String(comp.id)), reason }
  }
  if (t.sub !== undefined) {
    const parts = comp.components as Obj[] | undefined
    const k = parts ? parts.findIndex((w, j) => (/^\d+$/.test(t.sub!) ? j === Number(t.sub) : w.id === t.sub)) : -1
    if (!parts || k < 0) return null
    const w = parts[k]
    parts.splice(k, 1)
    return { kind: 'dashboard widget', id: String(w.id ?? t.sub), where: name(comp, String(comp.id)), reason }
  }
  list.splice(i, 1)
  return { kind: KIND[t.arr] ?? t.arr, id: String(idOf(comp) ?? i), ...(t.arr === 'formulas' ? { where: String(comp.moduleId ?? '') } : {}), reason }
}

export function salvageBlueprint(raw: unknown, validate: (r: unknown) => ValidationOutcome, opts: { maxRounds?: number } = {}): Salvaged | null {
  if (!raw || typeof raw !== 'object') return null
  const work = structuredClone(raw) as Obj
  const omitted: Omitted[] = []
  const rebound: Rebound[] = []
  let outcome = validate(work)
  for (let round = 1; round <= (opts.maxRounds ?? 8); round++) {
    if (outcome.report.ok) return Array.isArray(work.modules) && work.modules.length ? { raw: work, outcome, omitted, rounds: round - 1, ...(rebound.length ? { rebound } : {}) } : null
    const keptOps = outcome.blueprint ? pruneUnimplementable(blueprintToOps(outcome.blueprint)).ops : []
    let progress = 0
    // remove from the back so earlier indexes stay valid within one round
    for (const e of [...outcome.report.errors].reverse()) {
      const rb = rebind(work, e, keptOps)
      if (rb) { rebound.push(rb); progress++; continue }
      const o = setAside(work, e, keptOps)
      if (o) { omitted.push(o); progress++ }
    }
    if (!progress) return null
    outcome = validate(work)
  }
  return outcome.report.ok && Array.isArray(work.modules) && work.modules.length ? { raw: work, outcome, omitted, rounds: opts.maxRounds ?? 8, ...(rebound.length ? { rebound } : {}) } : null
}

/** a short sentence per kind: "2 calculations, 1 dashboard widget" */
export function describeOmitted(o: Omitted[]): string {
  const n = new Map<string, number>()
  for (const x of o) n.set(x.kind, (n.get(x.kind) ?? 0) + 1)
  return [...n].map(([k, c]) => `${c} ${k}${c === 1 ? '' : k.endsWith('y') ? '' : 's'}`.replace(/(\d+) (\w+)y$/, (_m, a, b) => `${a} ${b}${Number(a) === 1 ? 'y' : 'ies'}`)).join(', ')
}
