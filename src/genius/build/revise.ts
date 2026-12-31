import type { SchemaOp } from '#/server/genius/schemaOps'
import type { WorkspaceShape } from '#/server/genius/propose'
import { toCanonical } from '../ai/multilingual'
import { actionRequest } from '../intelligence/chatAction'
import { classifyTurn } from '../intelligence/conversationGate'
import { amendmentOf } from '../intelligence/speechAct'
import { isCrmBuild } from './discovery'
import { planNames, type PlanView } from './planView'

/**
 * Changing a plan that is still waiting. The planner is asked only for the CHANGE; it is folded into the operations here, by rules, so the
 * parts nobody mentioned stay exactly as they were. The result is a new plan with its own hash and its own approval.
 */
type Any = Record<string, any>
type Of<K extends SchemaOp['op']> = Extract<SchemaOp, { op: K }>

/** the workspace as it would look with the plan applied: what the planner may refer to when it changes the plan */
export function plannedShape(shape: WorkspaceShape, ops: SchemaOp[]): WorkspaceShape {
  const modules = shape.modules.map((m) => ({ ...m, fields: [...m.fields] }))
  const objects = [...(shape.objects ?? [])]
  const dataflows = [...(shape.dataflows ?? [])]
  for (const o of ops) {
    if (o.op === 'module.create') modules.push({ id: o.module.id, name: o.module.name, fields: o.module.fields.map((f) => f as never) })
    if (o.op === 'field.add') modules.find((m) => m.id === o.moduleId)?.fields.push(o.field as never)
    if (o.op === 'formula.create') modules.find((m) => m.id === o.moduleId)?.fields.push({ id: o.field.id, label: o.field.label, type: 'formula' })
    if (o.op === 'form.create') objects.push({ kind: 'form', id: o.form.id, name: o.form.name, moduleId: o.form.moduleId, fieldIds:o.form.fieldIds,sections:Array.isArray(o.form.sections)?o.form.sections:undefined })
    if (o.op === 'view.create') objects.push({ kind: 'view', id: o.view.id, name: o.view.name, moduleId: o.view.moduleId })
    if (o.op === 'pipeline.create') objects.push({ kind: 'view', id: o.pipeline.id, name: o.pipeline.name, moduleId: o.pipeline.moduleId })
    if (o.op === 'dashboard.create') objects.push({ kind: 'dashboard', id: o.dashboard.id, name: o.dashboard.name })
    if (o.op === 'workflow.create') objects.push({ kind: 'workflow', id: o.workflow.id, name: o.workflow.name, moduleId: o.workflow.moduleId, enabled: false })
    if (o.op === 'dataflow.create') dataflows.push({ id: o.flow.id, name: o.flow.name ?? o.flow.id, enabled: false })
  }
  return { modules, objects, dataflows }
}

const BODY: Partial<Record<SchemaOp['op'], [key: string, kind: string]>> = { 'form.create': ['form', 'form'], 'view.create': ['view', 'view'], 'pipeline.create': ['pipeline', 'view'], 'dashboard.create': ['dashboard', 'dashboard'], 'workflow.create': ['workflow', 'workflow'], 'dataflow.create': ['flow', 'dataflow'] }
const bodyOf = (o: SchemaOp): Any | undefined => { const b = BODY[o.op]; return b ? (o as Any)[b[0]] : undefined }
const nameOf = (o: SchemaOp) => String(bodyOf(o)?.name ?? (o as Any).module?.name ?? (o as Any).field?.label ?? o.id)

export function foldOps(base: SchemaOp[], delta: SchemaOp[]): { ops: SchemaOp[]; notes: string[]; changed: boolean } {
  let ops = structuredClone(base) as SchemaOp[]
  const before = JSON.stringify(base)
  const notes: string[] = []
  const drop = (o: SchemaOp, why: string) => { ops = ops.filter((x) => x !== o); notes.push(`${nameOf(o)} was dropped from the plan: ${why}.`) }
  const planned = (id: string) => ops.find((o): o is Of<'module.create'> => o.op === 'module.create' && o.module.id === id)
  const object = (kind: string, id: string) => ops.find((o) => BODY[o.op]?.[1] === kind && bodyOf(o)?.id === id)

  const removeField = (moduleId: string, fieldId: string, label: string) => {
    const why = `it used ${label}, which was removed`
    for (const o of [...ops]) {
      const b = bodyOf(o)
      if (o.op === 'form.create' && o.form.moduleId === moduleId) { o.form.fieldIds = o.form.fieldIds.filter((x) => x !== fieldId); if(Array.isArray(o.form.sections))o.form.sections=o.form.sections.map((section:Any)=>({...section,items:(section.items??[]).filter((item:Any)=>item.fieldId!==fieldId)})); if (!o.form.fieldIds.length) drop(o, why) }
      else if (o.op === 'view.create' && o.view.moduleId === moduleId) {
        if (o.view.fieldIds) o.view.fieldIds = o.view.fieldIds.filter((x) => x !== fieldId)
        if (o.view.groupByFieldId === fieldId) drop(o, why)
      } else if (o.op === 'pipeline.create' && o.pipeline.moduleId === moduleId) {
        if (o.pipeline.stageFieldId === fieldId) drop(o, why)
        else if (o.pipeline.fieldIds) o.pipeline.fieldIds = o.pipeline.fieldIds.filter((x) => x !== fieldId)
      } else if (o.op === 'dashboard.create') o.dashboard.widgets = o.dashboard.widgets.filter((w) => !(w.moduleId === moduleId && (w.fieldId === fieldId || w.expenseFieldId === fieldId)))
      else if (o.op === 'workflow.create' && o.workflow.moduleId === moduleId && JSON.stringify([b!.trigger, b!.conditions, b!.actions]).includes(`"${fieldId}"`)) drop(o, why)
      else if (o.op === 'dataflow.create' && [o.flow.source, o.flow.target].some((x) => x.objectId === moduleId && x.fieldId === fieldId)) drop(o, why)
      else if (o.op === 'formula.create' && o.moduleId === moduleId && o.field.expression.includes(`{${fieldId}}`)) drop(o, why)
      else if (o.op === 'records.create' && o.moduleId === moduleId) for (const r of o.records) delete r.values[fieldId]
    }
  }
  const removeModule = (m: Of<'module.create'>) => {
    const id = m.module.id
    const why = `it belonged to ${m.module.name}, which was removed`
    ops = ops.filter((x) => x !== m)
    for (const o of [...ops]) {
      if (o.op === 'module.create') { for (const f of o.module.fields.filter((x) => x.relation?.moduleId === id)) { o.module.fields = o.module.fields.filter((x) => x !== f); removeField(o.module.id, f.id, f.label) } continue }
      if (o.op === 'dashboard.create') { o.dashboard.widgets = o.dashboard.widgets.filter((w) => w.moduleId !== id); if (!o.dashboard.widgets.length) drop(o, why); continue }
      if (o.op === 'dataflow.create') { if (o.flow.source.objectId === id || o.flow.target.objectId === id || o.flow.path?.some((p) => p.objectId === id)) drop(o, why); continue }
      if (o.op === 'field.add' && o.field.relation?.moduleId === id) { drop(o, why); continue }
      const owner = bodyOf(o)?.moduleId ?? (o as Any).moduleId
      if (owner === id || (o.op === 'workflow.create' && JSON.stringify(o.workflow.actions).includes(`"moduleId":"${id}"`))) drop(o, why)
    }
  }

  for (const d0 of structuredClone(delta) as SchemaOp[]) {
    const d = d0
    switch (d.op) {
      case 'module.create': {
        const m = planned(d.module.id)
        if (m) { for (const f of d.module.fields) if (!m.module.fields.some((x) => x.id === f.id)) m.module.fields.push(f); m.module.name = d.module.name; continue }
        break
      }
      case 'field.add': {
        const m = planned(d.moduleId)
        if (m) { const i = m.module.fields.findIndex((x) => x.id === d.field.id); if (i >= 0) m.module.fields[i] = d.field; else m.module.fields.push(d.field); continue }
        break
      }
      case 'field.update': {
        const f = planned(d.moduleId)?.module.fields.find((x) => x.id === d.fieldId)
          ?? ops.find((o): o is Of<'field.add'> => o.op === 'field.add' && o.moduleId === d.moduleId && o.field.id === d.fieldId)?.field
          ?? ops.find((o): o is Of<'formula.create'> => o.op === 'formula.create' && o.moduleId === d.moduleId && o.field.id === d.fieldId)?.field
        if (f) { const { relation, ...rest } = d.patch; Object.assign(f, rest, relation ? { relation: { cardinality: 'many-to-one', ...((f as Any).relation ?? {}), ...relation } } : {}); continue }
        break
      }
      case 'field.delete': {
        const m = planned(d.moduleId)
        const f = m?.module.fields.find((x) => x.id === d.fieldId)
        if (m && f) { m.module.fields = m.module.fields.filter((x) => x !== f); removeField(d.moduleId, d.fieldId, f.label); continue }
        const add = ops.find((o) => (o.op === 'field.add' || o.op === 'formula.create') && o.moduleId === d.moduleId && o.field.id === d.fieldId)
        if (add) { ops = ops.filter((x) => x !== add); removeField(d.moduleId, d.fieldId, nameOf(add)); continue }
        break
      }
      case 'module.update': {
        const m = planned(d.moduleId)
        if (m) { if (d.patch.archived) removeModule(m); else Object.assign(m.module, d.patch); continue }
        break
      }
      case 'object.update': {
        const o = object(d.kind, d.objectId)
        if (o) {
          const { id: _i, enabled: _e, moduleId: _m, ...patch } = d.patch as Any
          if(o.op==='form.create') {
            // The layout and compatibility alias are one definition, not two competing plans.
            if(Array.isArray(patch.sections))patch.fieldIds=patch.sections.flatMap((s:Any)=>(s.items??[]).map((i:Any)=>i.fieldId))
            else if(Array.isArray(patch.fieldIds))delete o.form.sections
            if(patch.public)patch.public={...(o.form.public as Any??{}),...patch.public}
          }
          Object.assign(bodyOf(o)!, patch); continue
        }
        break
      }
      case 'object.delete': { const o = object(d.kind, d.objectId); if (o) { ops = ops.filter((x) => x !== o); continue } break }
      case 'workflow.enable': { const o = object('workflow', d.workflowId); if(o?.op==='workflow.create'){o.activateOnApproval=d.enabled;continue} break }
      case 'dataflow.update': { const o = object('dataflow', d.flowId); if (o) { const { id: _i, ...patch } = d.flow as Any; Object.assign(bodyOf(o)!, patch); continue } break }
      case 'dataflow.delete': { const o = object('dataflow', d.flowId); if (o) { ops = ops.filter((x) => x !== o && !(x.op === 'dataflow.activate' && x.flowId === d.flowId)); continue } break }
      default: {
        // the same form, view, dashboard or workflow again is its new version
        const b = BODY[d.op]
        const same = b ? object(b[1], bodyOf(d)!.id) : undefined
        if (same && same.op === d.op) { ops = ops.map((o) => (o === same ? ({ ...d, id: same.id } as SchemaOp) : o)); continue }
      }
    }
    let id = d.id
    for (let n = 2; ops.some((o) => o.id === id); n++) id = `${d.id}_${n}`
    ops.push({ ...d, id } as SchemaOp)
  }
  const ids = new Set(ops.map((o) => o.id))
  ops = ops.map((o) => { if (!o.dependsOn?.length) return o; const left = o.dependsOn.filter((x) => ids.has(x)); const { dependsOn: _d, ...rest } = o; return (left.length ? { ...rest, dependsOn: left } : rest) as SchemaOp })
  return { ops, notes, changed: JSON.stringify(ops) !== before }
}

const norm = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
const CHANGE = /\b(add|remove|delete|drop|rename|change|make|replace|swap|move|leave out|without|skip|include|put|use|also|instead|set)\b/i
const ABOUT_PLAN = /\b(plan|also|too|as well|instead|bhi|it|this|that)\b/i

/** is this message a change to the plan that is waiting? A question, a record or email action, or a different CRM is not. */
export function isPlanEdit(message: string, view: PlanView): boolean {
  const m = message.trim()
  // "rename Leads to Prospects" reads like a record action, but the thing it names is still only a plan
  if (!m || isCrmBuild(m) || (actionRequest(m) && !/\brename\b/i.test(m))) return false
  if (/\?\s*$/.test(m) || /^\s*(what|why|how|when|who|which|show|explain|is|are|does|kya|kaise|kyun)\b/i.test(m)) return false
  const canonical = toCanonical(m)
  if (amendmentOf(canonical.toLowerCase()) || amendmentOf(m.toLowerCase())) return true
  if (!CHANGE.test(canonical) && !classifyTurn(m, { hasModules: true }).mutating) return false
  const text = norm(m)
  const named = planNames(view).some((n) => { const x = norm(n).trim(); return x.length > 2 && (text.includes(` ${x} `) || text.includes(` ${x.replace(/s$/, '')} `)) })
  // a plan that builds a CRM is the subject of the conversation: any design change said now is meant for it
  return named || ABOUT_PLAN.test(m) || (view.modules.filter((x) => x.isNew).length >= 2 && classifyTurn(m, { hasModules: true }).mutating)
}
