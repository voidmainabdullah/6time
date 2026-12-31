import { projectedModules } from './schemaConnections'
import { DataFlowInput, SchemaCatalog, toDefinition, validateFlow, type CatalogField, type ModuleLike } from '#/engine/dataflow'
import { resolveField } from '#/genius/service/salvage'
import type { SchemaOp } from './schemaOps'

/**
 * Data flows proposed by the model, made right BEFORE anything is saved. The model names the fields it wants connected; this code
 * (deterministic, no model) finds the real fields, works out the relationship path between two modules from the links that exist, turns
 * option labels into option ids, and then runs the Data Flow engine's own validator on the result. What cannot be made right is returned
 * as a precise problem (which step, which candidates) so the agent can be asked once more with the facts, not guesses.
 */
type FlowOp = Extract<SchemaOp, { op: 'dataflow.create' }>
export interface ShapeModule { id: string; name: string; fields: { id: string; label: string; type: string; relation?: { moduleId: string; cardinality?: string }; options?: { id: string; label?: string }[]; [k: string]: unknown }[] }
export interface FlowReport { opId: string; notes: string[]; errors: string[]; warnings: string[] }

/** the workspace as the Data Flow engine sees it: the existing modules plus the modules and fields this same plan creates */
export function catalogFor(modules: ShapeModule[], ops: SchemaOp[]): SchemaCatalog {
  const mods: ModuleLike[] = projectedModules(modules, ops)
  return new SchemaCatalog(mods)
}

/** shortest chain of link fields from one module to another (forward = this module's link field, reverse = a link field pointing back), up to 3 hops */
export function findPath(catalog: SchemaCatalog, from: string, to: string): { path: { fieldId: string; objectId: string; direction: 'forward' | 'reverse' }[] } | { ambiguous: string[] } | null {
  type Step = { fieldId: string; objectId: string; direction: 'forward' | 'reverse' }
  let frontier: { at: string; path: Step[] }[] = [{ at: from, path: [] }]
  for (let depth = 0; depth < 3; depth++) {
    const next: { at: string; path: Step[] }[] = []
    for (const { at, path } of frontier) {
      for (const o of catalog.objects) for (const f of o.fields as CatalogField[]) {
        if (!f.relation) continue
        if (o.id === at && !(path.length && path[path.length - 1].direction === 'reverse' && path[path.length - 1].fieldId === f.id)) next.push({ at: f.relation.objectId, path: [...path, { fieldId: f.id, objectId: f.relation.objectId, direction: 'forward' }] })
        if (f.relation.objectId === at && o.id !== at) next.push({ at: o.id, path: [...path, { fieldId: f.id, objectId: o.id, direction: 'reverse' }] })
      }
    }
    const hits = next.filter((n) => n.at === to)
    if (hits.length === 1) return { path: hits[0].path }
    if (hits.length > 1) return { ambiguous: hits.map((h) => h.path.map((s) => `${s.direction === 'forward' ? '' : 'back via '}${s.objectId}.${s.fieldId}`.replace(/^back via (.*)$/, 'back via $1')).join(' -> ')) }
    frontier = next.slice(0, 200)
  }
  return null
}

const labelToId = (v: unknown, opts?: { id: string; label: string }[]) => (typeof v === 'string' && opts ? (opts.find((o) => o.id === v) ?? opts.find((o) => o.label.toLowerCase() === v.toLowerCase()))?.id ?? v : v)

/** make one proposed flow right where that is certain; returns what changed and what is still wrong */
export function normalizeFlow(op: FlowOp, catalog: SchemaCatalog): { op: FlowOp; report: FlowReport } {
  const notes: string[] = []
  const flow = structuredClone(op.flow) as FlowOp['flow'] & { path: NonNullable<FlowOp['flow']['path']> }
  flow.path = flow.path ?? []
  // 1. a field id that does not exist, but clearly means exactly one that does
  for (const side of ['source', 'target'] as const) {
    const ref = flow[side]
    const obj = catalog.object(ref.objectId)
    if (obj && !catalog.field(ref)) {
      const hit = resolveField(ref.fieldId, obj.fields as unknown as Record<string, unknown>[], obj.name)
      if (hit) { notes.push(`${side} field "${ref.fieldId}" is the existing field "${hit.id}" of ${obj.name}`); flow[side] = { objectId: ref.objectId, fieldId: hit.id } }
    }
  }
  // 2. the relationship path between two different modules
  const errors: string[] = []
  const walks = (p: typeof flow.path) => {
    let cur = flow.source.objectId
    for (const s of p) {
      if (s.direction === 'forward') { const f = catalog.field({ objectId: cur, fieldId: s.fieldId }); if (f?.relation?.objectId !== s.objectId) return false }
      else { const f = catalog.field({ objectId: s.objectId, fieldId: s.fieldId }); if (f?.relation?.objectId !== cur) return false }
      cur = s.objectId
    }
    return cur === flow.target.objectId
  }
  if (flow.source.objectId !== flow.target.objectId && !walks(flow.path)) {
    const found = findPath(catalog, flow.source.objectId, flow.target.objectId)
    if (found && 'path' in found) { flow.path = found.path; notes.push(`the records are connected through ${found.path.map((s) => `${s.objectId}.${s.fieldId}`).join(' -> ')}`) }
    else if (found) errors.push(`${flow.source.objectId} and ${flow.target.objectId} are connected in more than one way (${found.ambiguous.join(' | ')}); say which relationship the flow should follow`)
    else errors.push(`${flow.source.objectId} and ${flow.target.objectId} are not linked by any relationship field, so a flow cannot find the record to update; add a relationship between them first`)
  }
  // 3. option labels -> option ids in a value map and in structured conditions
  const src = catalog.field(flow.source)
  const tgt = catalog.field(flow.target)
  if (flow.value && 'kind' in flow.value && flow.value.kind === 'map') {
    flow.value = { ...flow.value, map: flow.value.map.map((m) => ({ from: labelToId(m.from, src?.options) as never, to: labelToId(m.to, tgt?.options) as never })) }
  }
  flow.conditions = (flow.conditions ?? []).map((c) => {
    if (!('fieldId' in c)) return c
    const f = catalog.field({ objectId: flow.source.objectId, fieldId: c.fieldId })
    return { ...c, ...(c.value !== undefined ? { value: Array.isArray(c.value) ? c.value.map((x) => labelToId(x, f?.options) as never) : (labelToId(c.value, f?.options) as never) } : {}) }
  })
  // 4. a field.changed trigger watches the source field unless told otherwise
  if (flow.trigger && flow.trigger.type === 'field.changed' && !flow.trigger.fields?.length) flow.trigger = { ...flow.trigger, fields: [flow.source.fieldId] }
  // 5. the engine's own validator has the last word
  let warnings: string[] = []
  if (!errors.length) {
    try {
      const v = validateFlow(toDefinition(DataFlowInput.parse(flow), 'plan'), catalog)
      errors.push(...v.errors)
      warnings = v.warnings
    } catch (e) { errors.push(e instanceof Error ? e.message.slice(0, 300) : 'the flow definition is not valid') }
  }
  return { op: { ...op, flow }, report: { opId: op.id, notes, errors, warnings } }
}

/** every data flow in a plan, normalised against the workspace the plan will run on */
export function normalizeFlowOps(ops: SchemaOp[], modules: ShapeModule[]): { ops: SchemaOp[]; reports: FlowReport[] } {
  const catalog = catalogFor(modules, ops)
  const reports: FlowReport[] = []
  const out = ops.map((o) => { if (o.op !== 'dataflow.create') return o; const r = normalizeFlow(o, catalog); reports.push(r.report); return r.op })
  return { ops: out, reports }
}
