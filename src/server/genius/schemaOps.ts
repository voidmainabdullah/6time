import { formCreateDoc, mergeFormDoc, validateFormFields, sectionFieldIds } from './formPlan'
import { formulaField } from './schemaConnections'
import { catalogFor, type ShapeModule } from './flowPlan'
import { dashboardModules, dashboardReviewMatches, engineRefs, normalizeDashboardWidgets, validateReviewedWidgets } from './dashboardWidgets'
import {approveDefinition,verifiedWorkflow} from './workflowApproval'
import { z } from 'zod'
import { limits } from '#/genius/limits'
import { chunk, mapLimit } from '#/lib/batch'
import { executePlan, report, validatePlan, type ActionResult, type LifecycleState, type PlannedAction } from '#/genius/plan/dag'
import { DataFlowInput, toDefinition, validateWithGraph } from '#/engine/dataflow'
import type { CrmRepository } from '#/server/crm/repository'
import { appObject } from '#/crm/sync/shape'
import { DataFlowService } from '#/server/dataflow/service'
import { ApiError } from '#/server/http'

/**
 * Structured schema operations: what the model PROPOSES. They become dependency-aware PlannedActions, and the only thing that
 * ever mutates is CrmRepository (database functions with membership, permission and version checks, each write read back).
 * Dependencies are derived from the operations themselves (relationship targets, dashboard sources, workflow modules), never
 * from the order the user wrote the request in.
 */
const Id = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/)
const FieldIn = z.object({ id: Id, name: z.string().max(120).optional(), label: z.string().min(1).max(200), type: z.string().min(1).max(40), options: z.array(z.record(z.string(), z.unknown())).max(limits().options).optional(), relation: z.object({ moduleId: Id, cardinality: z.string().max(20), lookupFieldId: Id.optional() }).passthrough().optional() }).passthrough()
const Widget = z.object({ id: Id, type: z.string().max(40), title: z.string().max(200), moduleId: Id.optional(), fieldId: Id.optional(), expenseFieldId: Id.optional(), filters: z.array(z.record(z.string(), z.unknown())).max(20).optional() }).passthrough()
/** set by the server only (pinToOneRecord): the name the data flow has now, for the cards */
const FlowName = z.string().max(200).optional()
const Base = { id: Id, dependsOn: z.array(Id).max(1000).optional() }

export const SchemaOp = z.discriminatedUnion('op', [
  z.object({ ...Base, op: z.literal('module.create'), module: z.object({ id: Id, name: z.string().min(1).max(200), fields: z.array(FieldIn).max(limits().fieldsPerModule) }).passthrough() }).strict(),
  z.object({ ...Base, op: z.literal('field.add'), moduleId: Id, field: FieldIn }).strict(),
  z.object({ ...Base, op: z.literal('dashboard.create'), dashboard: z.object({ id: Id, name: z.string().min(1).max(200), widgets: z.array(Widget).max(limits().componentsPerDashboard) }).passthrough() }).strict(),
  z.object({ ...Base, op: z.literal('workflow.create'), activateOnApproval:z.boolean().optional(), workflow: z.object({ id: Id, moduleId: Id, name: z.string().min(1).max(200), trigger: z.object({ type: z.string(), fieldId: Id.optional() }).passthrough(), actions: z.array(z.record(z.string(), z.unknown())).max(100) }).passthrough() }).strict(),
  // field-level data flows (src/engine/dataflow): created disabled; activation is its own, explicitly requested operation
  z.object({ ...Base, op: z.literal('dataflow.create'), flow: DataFlowInput }).strict(),
  z.object({ ...Base, op: z.literal('dataflow.activate'), flowId: Id, flowName: FlowName }).strict(),
  // forms, views, pipelines and formulas: parity with the Studio Builder. Each only references fields that must exist (checked in checkOps).
  z.object({ ...Base, op: z.literal('form.create'), form: z.object({ id: Id, moduleId: Id, name: z.string().min(1).max(200), fieldIds: z.array(Id).min(1).max(limits().fieldsPerModule) }).passthrough() }).strict(),
  z.object({ ...Base, op: z.literal('view.create'), view: z.object({ id: Id, moduleId: Id, name: z.string().min(1).max(200), type: z.enum(['table', 'kanban', 'calendar', 'gallery', 'list']).default('table'), fieldIds: z.array(Id).max(limits().fieldsPerModule).optional(), groupByFieldId: Id.optional(), filters: z.array(z.record(z.string(), z.unknown())).max(20).optional(), sort: z.array(z.record(z.string(), z.unknown())).max(5).optional() }).passthrough() }).strict(),
  z.object({ ...Base, op: z.literal('pipeline.create'), pipeline: z.object({ id: Id, moduleId: Id, name: z.string().min(1).max(200), stageFieldId: Id, fieldIds: z.array(Id).max(limits().fieldsPerModule).optional() }).passthrough() }).strict(),
  z.object({ ...Base, op: z.literal('formula.create'), moduleId: Id, field: z.object({ id: Id, label: z.string().min(1).max(200), expression: z.string().min(1).max(2000), resultType: z.enum(['number', 'currency', 'text', 'date', 'boolean']).default('number') }).strict() }).strict(),
  // structural change: the impact preview is shown before approval; the module is snapshotted so the change can be undone
  z.object({ ...Base, op: z.literal('field.delete'), moduleId: Id, fieldId: Id }).strict(),
  // data the user asked to add: records with their own ids (so running it again never adds a second copy), written in batches
  // changing what already exists: rename or archive a module, edit a field, edit or remove a form / view / dashboard / automation, switch an automation on or off
  z.object({ ...Base, op: z.literal('module.update'), moduleId: Id, patch: z.object({ name: z.string().min(1).max(200).optional(), icon: z.string().max(60).optional(), description: z.string().max(2000).optional(), archived: z.boolean().optional(), order: z.number().int().min(-100000).max(100000).optional() }).strict() }).strict(),
  z.object({ ...Base, op: z.literal('field.update'), moduleId: Id, fieldId: Id, patch: z.object({ order: z.number().int().min(-100000).max(100000).optional(), expression: z.string().min(1).max(2000).optional(), resultType: z.enum(['number', 'currency', 'text', 'date', 'boolean']).optional(), relation: z.object({ moduleId: Id, cardinality: z.enum(['one-to-one','many-to-one','one-to-many','many-to-many']).optional(), lookupFieldId: Id.optional(), deletePolicy: z.enum(['restrict','cascade','set_null']).optional() }).optional(), label: z.string().min(1).max(200).optional(), type: z.string().min(1).max(40).optional(), currency: z.string().regex(/^[A-Z]{3}$/).optional(), description: z.string().max(2000).optional(), required: z.boolean().optional(), options: z.array(z.record(z.string(), z.unknown())).max(limits().options).optional(), width: z.enum(['full', 'half', 'third']).optional() }).strict() }).strict(),
  z.object({ ...Base, op: z.literal('object.update'), formVersion:z.number().int().min(1).optional(),formModuleId:Id.optional(),dashboardVersion:z.number().int().min(1).optional(),reviewedDashboard:z.array(z.unknown()).max(200).optional(), workflowVersion:z.number().optional(),reviewedWorkflow:z.record(z.string(),z.unknown()).optional(), kind: z.enum(['form', 'view', 'dashboard', 'workflow']), objectId: Id, patch: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ...Base, op: z.literal('object.delete'), kind: z.enum(['form', 'view', 'dashboard', 'workflow']), objectId: Id }).strict(),
  // a data flow is edited as a whole (the new definition replaces the old one) and removed by id; an edited flow is switched off until it is activated again
  z.object({ ...Base, op: z.literal('dataflow.update'), flowId: Id, flowName: FlowName, /** only what changes: it is laid over the flow as it is saved now, so path, trigger and conditions the model did not mention are kept */ flow: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ...Base, op: z.literal('dataflow.delete'), flowId: Id, flowName: FlowName }).strict(),
  // copies: a form / view / dashboard / automation (an automation copy is switched off), or a module's structure (no records)
  z.object({ ...Base, op: z.literal('object.clone'), kind: z.enum(['form', 'view', 'dashboard', 'workflow']), objectId: Id, newId: Id, name: z.string().min(1).max(200) }).strict(),
  z.object({ ...Base, op: z.literal('module.clone'), moduleId: Id, newId: Id, name: z.string().min(1).max(200) }).strict(),
  // records chosen by a condition at the moment of applying (the plan cannot list ids it has not seen): update, find-and-replace in a text field, archive or bring back
  z.object({ ...Base, op: z.literal('records.bulk'), moduleId: Id, where: z.array(z.object({ field: Id, op: z.string().max(30), value: z.unknown().optional() }).strict()).max(10).default([]), action: z.enum(['update', 'archive', 'unarchive']), set: z.record(z.string(), z.unknown()).optional(), replace: z.object({ fieldId: Id, find: z.string().min(1).max(500), with: z.string().max(500) }).strict().optional(),
    /** set by the server only (pinToOneRecord): the single record this step is about, its name, and the values it had when the plan was made */
    recordId: Id.optional(), recordLabel: z.string().max(200).optional(), was: z.record(z.string(), z.unknown()).optional() }).strict(),
  // roll a data flow back to an earlier version; merge records that share a value into the oldest one
  z.object({ ...Base, op: z.literal('dataflow.restore'), flowId: Id, flowName: FlowName, version: z.number().int().min(1).optional() }).strict(),
  z.object({ ...Base, op: z.literal('records.dedupe'), moduleId: Id, matchFieldId: Id }).strict(),
  z.object({ ...Base, op: z.literal('workflow.enable'), workflowVersion:z.number().optional(),reviewedWorkflow:z.record(z.string(),z.unknown()).optional(), workflowId: Id, enabled: z.boolean() }).strict(),
  z.object({ ...Base, op: z.literal('records.create'), moduleId: Id, records: z.array(z.object({ id: Id, values: z.record(z.string(), z.unknown()) }).strict()).min(1).max(limits().recordsPerOp) }).strict(),
])
export type SchemaOp = z.infer<typeof SchemaOp>
export const SchemaOpsBody = z.array(SchemaOp).min(1).max(limits().opsPerPlan)

const workflowModuleRefs = (workflow: Record<string, unknown> | undefined): string[] => {
  if(!workflow)return []
  const source=typeof workflow.moduleId==='string'?[workflow.moduleId]:[]
  const targets=(Array.isArray(workflow.actions)?workflow.actions:[]).flatMap(a=>a?.type==='create_record'&&typeof a.moduleId==='string'?[a.moduleId]:[])
  return [...new Set([...source,...targets])]
}
export const moduleIdsOf = (o: SchemaOp): string[] => {
  switch (o.op) {
    case 'module.create': return o.module.fields.flatMap((f) => (f.relation ? [f.relation.moduleId] : []))
    case 'field.add': return [o.moduleId, ...(o.field.relation ? [o.field.relation.moduleId] : [])]
    case 'dashboard.create': return [...new Set(o.dashboard.widgets.flatMap((w) => [...(w.moduleId ? [w.moduleId] : []), ...engineRefs(w.engineWidget)]))]
    case 'workflow.create': return workflowModuleRefs(o.workflow)
    case 'dataflow.create': return [...new Set([o.flow.source.objectId, o.flow.target.objectId, ...(o.flow.path ?? []).map((s) => s.objectId)])]
    case 'dataflow.activate': return []
    case 'field.delete': return [o.moduleId]
    case 'module.update': return [o.moduleId]
    case 'field.update': return [o.moduleId, ...(o.patch.relation ? [o.patch.relation.moduleId] : [])]
    case 'module.clone': return [o.moduleId]
    case 'records.bulk': case 'records.dedupe': return [o.moduleId]
    case 'dataflow.restore': return []
    case 'object.clone': return []
    case 'dataflow.update': return []
    case 'dataflow.delete': return []
    case 'object.update': return o.kind==='dashboard' ? [...new Set((Array.isArray(o.patch.widgets)?o.patch.widgets:[]).flatMap((w)=>engineRefs(w?.engineWidget)))] : o.kind==='workflow' ? workflowModuleRefs(o.reviewedWorkflow) : o.kind==='form' && o.formModuleId ? [o.formModuleId] : []
    case 'object.delete': return []
    case 'workflow.enable': return workflowModuleRefs(o.reviewedWorkflow)
    case 'records.create': return [o.moduleId]
    case 'form.create': return [o.form.moduleId]
    case 'view.create': return [o.view.moduleId]
    case 'pipeline.create': return [o.pipeline.moduleId]
    case 'formula.create': return [o.moduleId]
  }
}

const targetOf = (o: SchemaOp): string => {
  switch (o.op) {
    case 'module.create': return o.module.id
    case 'field.add': return o.moduleId
    case 'dashboard.create': return o.dashboard.id
    case 'workflow.create': return o.workflow.id
    case 'dataflow.create': return o.flow.id
    case 'dataflow.activate': return o.flowId
    case 'field.delete': return `${o.moduleId}.${o.fieldId}`
    case 'module.update': return o.moduleId
    case 'field.update': return `${o.moduleId}.${o.fieldId}`
    case 'object.update': case 'object.delete': return `${o.kind}:${o.objectId}`
    case 'workflow.enable': return o.workflowId
    case 'object.clone': return `${o.kind}:${o.newId}`
    case 'module.clone': return o.newId
    case 'records.bulk': case 'records.dedupe': return o.moduleId
    case 'dataflow.restore': return o.flowId
    case 'dataflow.update': case 'dataflow.delete': return o.flowId
    case 'records.create': return o.moduleId
    case 'form.create': return o.form.id
    case 'view.create': return o.view.id
    case 'pipeline.create': return o.pipeline.id
    case 'formula.create': return `${o.moduleId}.${o.field.id}`
  }
}
export const permissionsOf = (o: SchemaOp): string[] =>
  (o.op==='workflow.create' && o.activateOnApproval) || ((o.op==='workflow.enable'||o.op==='object.update') && o.reviewedWorkflow) ? ['workflows.manage','records.update', ...((o.op==='workflow.create'?o.workflow.actions:(o.reviewedWorkflow?.actions as {type:string}[]|undefined))??[]).some(a=>['create_record','create_task','create_followup'].includes(String(a.type)))?['records.create']:[]] :
  o.op === 'records.bulk' || o.op === 'records.dedupe' ? ['records.update'] : o.op === 'dataflow.restore' ? ['workflows.manage'] : o.op === 'module.clone' ? ['schema.manage'] : o.op === 'object.update' || o.op === 'object.delete' || o.op === 'object.clone' ? [o.kind === 'workflow' ? 'workflows.manage' : o.kind === 'dashboard' ? 'dashboards.manage' : 'views.manage'] : o.op === 'workflow.enable' ? ['workflows.manage', 'records.update'] : o.op === 'dataflow.update' || o.op === 'dataflow.delete' ? ['workflows.manage'] : o.op === 'view.create' || o.op === 'pipeline.create' ? ['views.manage'] : o.op === 'records.create' ? ['records.create'] : o.op === 'dashboard.create' ? ['dashboards.manage'] : o.op === 'workflow.create' || o.op === 'dataflow.create' ? ['workflows.manage'] : o.op === 'dataflow.activate' ? ['workflows.manage', 'records.update'] : ['schema.manage']
export const riskOf = (o: SchemaOp): PlannedAction['risk'] => (o.op === 'records.bulk' && o.action === 'update' && o.recordId ? 'medium' : o.op === 'dataflow.activate' || o.op === 'field.delete' || o.op === 'object.delete' || o.op === 'dataflow.delete' || o.op === 'records.bulk' || o.op === 'records.dedupe' || o.op === 'workflow.enable' || (o.op === 'field.update' && o.patch.type !== undefined) || (o.op === 'module.update' && o.patch.archived === true) ? 'high' : o.op === 'module.update' || o.op === 'field.update' || o.op === 'object.update' || o.op === 'dataflow.update' || o.op === 'object.clone' || o.op === 'module.clone' || o.op === 'dataflow.restore' ? 'medium' : o.op === 'records.create' || o.op === 'workflow.create' || o.op === 'dataflow.create' ? 'medium' : 'low')

/** a field's type can change only inside a family whose stored values stay valid as they are (text stays text, numbers stay numbers...) */
const TYPE_FAMILIES: string[][] = [['shortText', 'longText', 'email', 'phone', 'website', 'color'], ['number', 'currency', 'percentage', 'rating'], ['date', 'datetime'], ['dropdown', 'radio'], ['multiSelect', 'checkboxes', 'tags']]
export const typeChangeAllowed = (from: string, to: string): boolean => from === to || TYPE_FAMILIES.some((f) => f.includes(from) && f.includes(to))

/**
 * What needs the Full access switch: removing or archiving, changing a field's type, and switching automations or data flows on or off.
 * Creating and editing (renaming, relabelling, rebuilding a view, replacing a data flow) never does.
 */
export const needsFullAccess = (o: SchemaOp): string | null =>
  o.op === 'object.delete' || o.op === 'dataflow.delete' || o.op === 'field.delete' ? 'removes something'
  : o.op === 'module.update' && o.patch.archived === true ? 'archives a module'
  : o.op === 'field.update' && o.patch.type !== undefined ? "changes a field's type"
  : o.op === 'workflow.enable' || o.op === 'dataflow.activate' ? 'switches an automation or data flow on or off'
  : o.op === 'field.update' && o.patch.relation !== undefined ? 'changes what a link points to'
  : o.op === 'object.update' && o.kind === 'form' && (o.patch.published === true || (o.patch.public as { enabled?: unknown } | undefined)?.enabled === true) ? 'makes a form public'
  // one named record is an ordinary edit: it is approved on its card like any other, without the switch
  : o.op === 'records.bulk' && o.action === 'update' && o.recordId ? null
  : o.op === 'records.bulk' || o.op === 'records.dedupe' ? 'changes or archives many records at once'
  : null

/** op list -> validated PlannedActions. A dependency is the op that creates a module the op refers to (plus explicit dependsOn). */
/** the name a person knows an operation's subject by ("Students", "Parent Phone"), for the cards that show what was done */
export function opLabel(o: SchemaOp | undefined): string | undefined {
  if (!o) return undefined
  const x = o as unknown as Record<string, any>
  return (x.module?.name ?? x.form?.name ?? x.view?.name ?? x.pipeline?.name ?? x.field?.label ?? x.dashboard?.name ?? x.workflow?.name ?? x.flow?.name ?? x.label ?? x.name) as string | undefined
}

export function compileSchemaOps(ops: SchemaOp[], workspaceId: string): PlannedAction[] {
  const creator = new Map<string, string>()
  const flowCreator = new Map<string, string>()
  for (const o of ops) if (o.op === 'module.create') creator.set(o.module.id, o.id)
  for (const o of ops) if (o.op === 'dataflow.create') flowCreator.set(o.flow.id, o.id)
  // an edit or a roll-back switches the flow off, so an activation of the same flow in the same plan has to come after it
  const flowEditors = new Map<string, string[]>()
  for (const o of ops) if (o.op === 'dataflow.update' || o.op === 'dataflow.restore') flowEditors.set(o.flowId, [...(flowEditors.get(o.flowId) ?? []), o.id])
  const fieldAdders = ops.flatMap((o) => (o.op === 'field.add' || o.op === 'formula.create' ? [{ id: o.id, moduleId: o.moduleId, fieldId: o.field.id }] : []))
  const actions = ops.map((o): PlannedAction => {
    const derived = moduleIdsOf(o).flatMap((m) => (creator.has(m) && creator.get(m) !== o.id ? [creator.get(m)!] : []))
    // activating a flow created in the same plan must come after its creation
    if (o.op === 'dataflow.activate' && flowCreator.has(o.flowId)) derived.push(flowCreator.get(o.flowId)!)
    if (o.op === 'dataflow.activate') derived.push(...(flowEditors.get(o.flowId) ?? []))
    // a form, view, pipeline, dashboard, workflow, flow or calculation that uses a field added in the same plan comes after that field
    if (o.op !== 'field.add') {
      const uses = moduleIdsOf(o)
      const text = JSON.stringify(o)
      // (deleting a field and adding one with the same id is a replacement: see orderSharedData)
      for (const x of fieldAdders) if (o.op !== 'field.delete' && x.id !== o.id && uses.includes(x.moduleId) && (text.includes(`"${x.fieldId}"`) || text.includes(`{${x.fieldId}}`))) derived.push(x.id)
    }
    // a field added to a module in the same plan must come after it, and a self reference needs no ordering
    return {
      id: o.id, type: o.op, workspaceId, target: targetOf(o),
      input: o as unknown as Record<string, unknown>, dependsOn: [...new Set([...(o.dependsOn ?? []), ...derived])],
      permissions: permissionsOf(o), risk: riskOf(o), sideEffects: 'internal', idempotencyKey: `${workspaceId}:${o.op}:${o.id}`,
    }
  })
  orderSharedData(ops, actions)
  validatePlan(actions)
  return actions
}

/**
 * Steps with no dependency run side by side. Where the order decides what is left in the workspace, the later step waits (and is
 * blocked when the earlier one fails): a field goes only after the steps that use it, and changes to the same records keep the plan's order.
 * An order the plan states itself is never reversed.
 */
function orderSharedData(ops: SchemaOp[], actions: PlannedAction[]) {
  const dangerous = ops.some((o) => o.op === 'field.delete' || o.op === 'records.bulk' || o.op === 'records.dedupe')
  if (!dangerous) return
  const byId = new Map(actions.map((a) => [a.id, a]))
  const waitsFor = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (from === to) return true
    if (seen.has(from)) return false
    seen.add(from)
    return (byId.get(from)?.dependsOn ?? []).some((d) => waitsFor(d, to, seen))
  }
  const after = (later: string, earlier: string) => {
    const a = byId.get(later)
    if (a && later !== earlier && !a.dependsOn.includes(earlier) && !waitsFor(earlier, later)) a.dependsOn.push(earlier)
  }
  const texts = new Map(ops.map((o) => [o, JSON.stringify(o)]))
  const mentions = (o: SchemaOp, field: string) => texts.get(o)!.includes(`"${field}"`) || texts.get(o)!.includes(`{${field}}`)
  for (const d of ops) {
    if (d.op !== 'field.delete') continue
    for (const o of ops) {
      if (o === d || o.op === 'field.delete') continue
      const on = moduleIdsOf(o)
      if ((on.length && !on.includes(d.moduleId)) || !mentions(o, d.fieldId)) continue
      if ((o.op === 'field.add' || o.op === 'formula.create') && o.moduleId === d.moduleId && o.field.id === d.fieldId) after(o.id, d.id)
      else after(d.id, o.id)
    }
  }
  const touching = new Map<string, SchemaOp[]>()
  for (const o of ops) {
    if (o.op !== 'records.bulk' && o.op !== 'records.dedupe' && o.op !== 'records.create' && o.op !== 'field.update') continue
    const earlier = touching.get(o.moduleId) ?? []
    for (const e of earlier) {
      const many = [e, o].filter((x) => x.op === 'records.bulk' || x.op === 'records.dedupe')
      if (!many.length) continue
      const edit = [e, o].find((x) => x.op === 'field.update')
      if (edit?.op === 'field.update' && !mentions(many[0], edit.fieldId)) continue
      if (e.op === 'records.bulk' && o.op === 'records.bulk' && e.recordId && o.recordId && e.recordId !== o.recordId) continue
      after(o.id, e.id)
    }
    touching.set(o.moduleId, [...earlier, o])
  }
}

type Row = { version: number; fields: Record<string, unknown>[]; [k: string]: unknown }
const withDefaults = (fields: z.infer<typeof FieldIn>[], from = 0) => fields.map((raw, i) => {
  const f=raw.type==='formula'?formulaField(raw):raw
  return { width: 'full', order: from + i, name: f.name ?? f.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''), ...f }
})
/** Re-check a requested link against the current, same-workspace database, not model claims. */
async function verifyLinkTarget(repo:CrmRepository,ws:string,owner:string,f:Record<string,any>,ownerFields:Record<string,unknown>[]) {
  if(f.type!=='relationship'&&!f.relation)return
  const rel=f.relation
  if(f.type!=='relationship'||!rel||!['one-to-one','many-to-one','one-to-many','many-to-many'].includes(rel.cardinality)||typeof rel.moduleId!=='string')
    throw new ApiError(422,'plan_invalid','A relationship needs a valid target object and cardinality.')
  const target=rel.moduleId===owner?{fields:ownerFields}:await repo.getModule(ws,rel.moduleId) as unknown as Row
  if('deletedAt' in target&&target.deletedAt || 'archived' in target&&target.archived)throw new ApiError(422,'plan_invalid','The linked object is no longer active.')
  if(rel.lookupFieldId&&!target.fields.some(x=>x.id===rel.lookupFieldId))throw new ApiError(422,'plan_invalid','The selected lookup field no longer exists.')
}
function matchesRequestedField(saved:Record<string,unknown>,asked:Record<string,any>):boolean {
  const expected=asked.type==='formula'?formulaField(asked as any):asked
  const {label, ...rest}=expected
  // Compare all explicitly requested config (relations, options, formulas, required flags); database adds defaults.
  return sameLabel(saved,{label})&&holds(saved,rest)
}

const missing = <T,>(p: Promise<T>) => p.catch((e) => (e instanceof ApiError && e.status === 404 ? null : Promise.reject(e)))

/** forms, views and pipelines are generic objects; an existing one with the same id is never overwritten */
async function saveObject(repo: CrmRepository, ws: string, kind: 'form' | 'view', id: string, moduleId: string, name: string, body: Record<string, unknown>) {
  const had = await missing(repo.getObject(ws, kind, id))
  if (had) return had
  const now = new Date().toISOString()
  return (await repo.upsertObject(ws, { kind, id, moduleId, name, doc: { ...body, workspaceId: ws, createdAt: now, updatedAt: now } })).value
}

type BulkOp = Extract<SchemaOp, { op: 'records.bulk' }>
type RecRow = { id: string; version: number; data?: Record<string, unknown>; archived?: boolean }
const replaceIn = (v: unknown, r: { find: string; with: string }) => (typeof v === 'string' && v.includes(r.find) ? v.split(r.find).join(r.with) : v)

/** the most one query of the database returns, whatever is asked for (crm_records_query) */
const DB_PAGE = 500
/** Every record that fits, page by page, oldest first (a record added meanwhile lands behind). More than `max` is refused before anything is touched. */
async function everyRecord(repo: CrmRepository, ws: string, moduleId: string, where: unknown[], max: number): Promise<RecRow[]> {
  const page = (offset: number) => repo.queryRecords(ws, moduleId, { where, limit: DB_PAGE, offset, orderBy: 'createdAt', desc: false })
  const first = await page(0)
  if (first.total > max) throw new ApiError(422, 'too_many_records', `${first.total} records fit this, and one step can change at most ${max}. Narrow it down (for example by city, date or status) and do it in parts. Nothing was changed.`, { details: { total: first.total, max } })
  const byId = new Map((first.records as unknown as RecRow[]).map((r) => [r.id, r]))
  if (first.records.length < first.total) {
    const offsets = Array.from({ length: Math.ceil(first.total / DB_PAGE) - 1 }, (_, i) => (i + 1) * DB_PAGE)
    for (const x of await mapLimit(offsets, 4, (n) => page(n))) {
      if (x.status === 'rejected') throw x.reason
      for (const r of x.value.records as unknown as RecRow[]) byId.set(r.id, r)
    }
  }
  return [...byId.values()]
}

async function oneRecord(repo: CrmRepository, ws: string, moduleId: string, id: string): Promise<RecRow | null> {
  const r = (await missing(repo.getRecord(ws, id))) as unknown as (RecRow & { moduleId?: string; deletedAt?: string | null }) | null
  return r && !r.deletedAt && r.moduleId === moduleId ? r : null
}

async function bulkMatches(repo: CrmRepository, ws: string, o: BulkOp): Promise<RecRow[]> {
  if (o.recordId) {
    const r = await oneRecord(repo, ws, o.moduleId, o.recordId)
    if (!r) throw new ApiError(404, 'record_not_found', `${o.recordLabel ?? 'That record'} is no longer there. Nothing was changed.`, { details: { id: o.recordId } })
    return [r]
  }
  return (await everyRecord(repo, ws, o.moduleId, o.where, limits().recordsPerOp)).filter((r) => (o.action === 'unarchive' ? !!r.archived : !r.archived))
}

/**
 * A step written as a condition that fits exactly one record is tied to that record while it is being planned: the card names it with its
 * present values, and only it is changed. What a plan says about itself is not believed: every id is looked up here.
 */
export async function pinToOneRecord(repo: CrmRepository, ws: string, ops: SchemaOp[]): Promise<SchemaOp[]> {
  const created = new Set(ops.flatMap((o) => (o.op === 'module.create' ? [o.module.id] : [])))
  return Promise.all(ops.map(async (o): Promise<SchemaOp> => {
    // data flows are kept in the database only: the card can name one just by what is looked up here
    if (o.op === 'dataflow.activate' || o.op === 'dataflow.update' || o.op === 'dataflow.delete' || o.op === 'dataflow.restore') {
      const { flowName: _n, ...plain } = o
      const f = await new DataFlowService(repo, ws).get(o.flowId).catch(() => null)
      return f?.name ? { ...plain, flowName: f.name.slice(0, 200) } : plain
    }
    if (o.op !== 'records.bulk') return o
    const { recordId, recordLabel: _l, was: _w, ...plain } = o
    if (o.action !== 'update' || created.has(o.moduleId) || (!o.where.length && !recordId)) return plain
    let row: RecRow | null = null
    if (recordId) row = await oneRecord(repo, ws, o.moduleId, recordId)
    else {
      const r = await repo.queryRecords(ws, o.moduleId, { where: o.where, limit: 2 }).catch(() => null)
      if (r?.total === 1) row = r.records[0] as unknown as RecRow
    }
    if (!row || row.archived) return plain
    const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
    const title = String(row.data?.[String(m.fields[0]?.id)] ?? '') || row.id
    const keys = [...Object.keys(o.set ?? {}), ...(o.replace ? [o.replace.fieldId] : [])]
    return { ...plain, recordId: row.id, recordLabel: title.slice(0, 200), was: Object.fromEntries(keys.map((k) => [k, row.data?.[k] ?? null])) }
  }))
}

/** the records that match RIGHT NOW are changed, each with its own version check; a record that already has the end state is left alone */
async function runRecordsBulk(repo: CrmRepository, ws: string, o: BulkOp) {
  const rows = await bulkMatches(repo, ws, o)
  let changed = 0
  for (const batch of chunk(rows, limits().writeBatch)) {
    const res = await mapLimit(batch, limits().concurrency, async (r) => {
      if (o.action === 'archive') { await repo.writeRecord(ws, { op: 'archive', id: r.id, expectedVersion: r.version }); return true }
      if (o.action === 'unarchive') { await repo.writeRecord(ws, { op: 'unarchive', id: r.id, expectedVersion: r.version }); return true }
      const data: Record<string, unknown> = { ...(o.set ?? {}) }
      if (o.replace) { const cur = r.data?.[o.replace.fieldId]; const next = replaceIn(cur, o.replace); if (next !== cur) data[o.replace.fieldId] = next }
      if (!Object.keys(data).length || Object.entries(data).every(([k, v]) => JSON.stringify(r.data?.[k] ?? null) === JSON.stringify(v ?? null))) return false
      await repo.writeRecord(ws, { op: 'update', id: r.id, data, expectedVersion: r.version })
      return true
    })
    for (const x of res) { if (x.status === 'rejected') throw x.reason; if (x.value) changed++ }
  }
  return { matched: rows.length, changed }
}

/** a merge has to compare every record with every other, so a larger module is refused rather than half merged */
const DEDUPE_MAX = 20_000
type DedupeOp = Extract<SchemaOp, { op: 'records.dedupe' }>
const keyOf = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : v === null || v === undefined ? '' : JSON.stringify(v))

/** records that share a value in one field are merged into the oldest one: it keeps its values and fills its empty fields from the others, which are archived */
async function runRecordsDedupe(repo: CrmRepository, ws: string, o: DedupeOp) {
  const rows = ((await everyRecord(repo, ws, o.moduleId, [], DEDUPE_MAX)) as (RecRow & { createdAt?: string })[]).filter((r) => !r.archived && keyOf(r.data?.[o.matchFieldId]) !== '')
  const groups = new Map<string, typeof rows>()
  for (const r of rows) groups.set(keyOf(r.data?.[o.matchFieldId]), [...(groups.get(keyOf(r.data?.[o.matchFieldId])) ?? []), r])
  let merged = 0
  for (const g of groups.values()) {
    if (g.length < 2) continue
    const [keep, ...rest] = [...g].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    const fill: Record<string, unknown> = {}
    for (const r of rest) for (const [k, v] of Object.entries(r.data ?? {})) if ((keep.data?.[k] === undefined || keep.data?.[k] === null || keep.data?.[k] === '') && fill[k] === undefined && v !== undefined && v !== null && v !== '') fill[k] = v
    let version = keep.version
    if (Object.keys(fill).length) version = ((await repo.writeRecord(ws, { op: 'update', id: keep.id, data: fill, expectedVersion: keep.version })).value as unknown as { version: number }).version
    for (const r of rest) { await repo.writeRecord(ws, { op: 'archive', id: r.id, expectedVersion: r.version }); merged++ }
    void version
  }
  return { groups: [...groups.values()].filter((g) => g.length > 1).length, merged }
}

/** operations that read a module, change their own part of it and write the whole module back: a conflict only means someone else wrote in between */
const MODULE_REWRITES = new Set(['field.add', 'formula.create', 'module.update', 'field.update'])
const CONFLICT_TRIES = 12

/** steps that rewrite the same module, one after another in plan order (fields keep the order they were asked for); everything else on its own */
export function rewriteChains(actions: PlannedAction[]): PlannedAction[][] {
  const chains = new Map<string, PlannedAction[]>()
  for (const a of actions) {
    const key = MODULE_REWRITES.has(a.type) ? `module:${String(a.input.moduleId)}` : `step:${a.id}`
    chains.set(key, [...(chains.get(key) ?? []), a])
  }
  return [...chains.values()]
}

/**
 * Performs one action through the repository. Idempotent: re-running a module/field/object that already matches changes nothing.
 * Steps of one plan run at the same time, so several may rewrite the same module at once: a refused write reads the module again and
 * applies its own part on top, which keeps both changes. Nothing is ever overwritten.
 */
export async function runSchemaAction(repo: CrmRepository, ws: string, a: PlannedAction, actor?:string): Promise<unknown> {
  for (let n = 1; ; n++) {
    try { return await performSchemaAction(repo, ws, a, actor) } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'version_conflict' || !MODULE_REWRITES.has(a.type) || n >= CONFLICT_TRIES) throw e
      await new Promise((r) => setTimeout(r, Math.random() * 25 * n))
    }
  }
}

async function performSchemaAction(repo: CrmRepository, ws: string, a: PlannedAction, actor?:string): Promise<unknown> {
  const o = a.input as unknown as SchemaOp
  switch (o.op) {
    case 'module.create': {
      const existing = await missing(repo.getModule(ws, o.module.id))
      if (existing) return existing
      for(const f of o.module.fields)await verifyLinkTarget(repo,ws,o.module.id,f,o.module.fields)
      return (await repo.upsertModule(ws, { ...o.module, fields: withDefaults(o.module.fields) }, null)).value
    }
    case 'field.add': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      if (m.fields.some((f) => f.id === o.field.id)) return m
      await verifyLinkTarget(repo,ws,o.moduleId,o.field,[...m.fields,o.field])
      return (await repo.upsertModule(ws, { ...m, fields: [...m.fields, ...withDefaults([o.field], m.fields.length)] }, m.version)).value
    }
    case 'dashboard.create': {
      const had = await missing(repo.getObject(ws, 'dashboard', o.dashboard.id))
      if (had) return had
      const now = new Date().toISOString()
      const widgets = normalizeDashboardWidgets(o.dashboard.widgets,await dashboardModules(repo,ws,await repo.snapshot(ws,null,1)))
      return (await repo.upsertObject(ws, { kind: 'dashboard', id: o.dashboard.id, name: o.dashboard.name, doc: { ...o.dashboard, widgets, workspaceId: ws, createdAt: now, updatedAt: now } })).value
    }
    case 'workflow.create': {
      const had = await missing(repo.getObject(ws, 'workflow', o.workflow.id))
      if (had) return had // never overwrite (or re-enable) an automation that already exists
      const now = new Date().toISOString()
      // A new chat approval covers the definition that was presented. Legacy cards stay disabled.
      const wf = { ...o.workflow, approval:undefined, workspaceId: ws, enabled: false, origin: 'ai', consequential: true, conditions: Array.isArray(((o.workflow as unknown) as { conditions?: unknown }).conditions) ? ((o.workflow as unknown) as { conditions: unknown[] }).conditions : [], createdAt: now, updatedAt: now }
      return (await repo.upsertObject(ws, { kind: 'workflow', id: o.workflow.id, moduleId: o.workflow.moduleId, name: o.workflow.name, doc: o.activateOnApproval?approveDefinition(wf,actor,o.workflow):wf })).value
    }
    case 'dataflow.create': {
      const s = new DataFlowService(repo, ws)
      const had = await s.get(o.flow.id).catch((e) => (e instanceof ApiError && e.status === 404 ? null : Promise.reject(e)))
      if (had) return had // never overwrite (or deactivate) a flow that already exists
      return (await s.save(o.flow, null)).flow
    }
    case 'dataflow.activate': {
      const s = new DataFlowService(repo, ws)
      const f = await s.get(o.flowId)
      return f.enabled ? f : s.setEnabled(o.flowId, true, f.version)
    }
    case 'dataflow.update': {
      const s = new DataFlowService(repo, ws)
      const cur = await s.get(o.flowId)
      // the saved definition, with only the stated parts replaced
      const KEEP = ['name', 'description', 'source', 'target', 'path', 'trigger', 'conditions', 'value', 'nullHandling', 'conflictPolicy', 'onMissingTarget', 'onMultipleTargets']
      const base = Object.fromEntries(Object.entries(cur as unknown as Record<string, unknown>).filter(([k, v]) => KEEP.includes(k) && v !== undefined && v !== null))
      const { id: _id, ...patch } = o.flow
      return (await s.save({ ...base, ...patch, id: o.flowId } as never, cur.version)).flow
    }
    case 'dataflow.delete': {
      const s = new DataFlowService(repo, ws)
      const cur = await flowMissing(s, o.flowId)
      return cur ? s.remove(o.flowId, cur.version) : { alreadyGone: true }
    }
    case 'records.create': {
      // in batches, a few at a time; a record that already exists (same id) is left as it is, so a re-run adds nothing twice
      let created = 0
      const refused: unknown[] = []
      for (const batch of chunk(o.records, limits().writeBatch)) {
        const res = await mapLimit(batch, limits().concurrency, async (r) => (await repo.createRecord(ws, { id: r.id, moduleId: o.moduleId, data: r.values })).created)
        // one record the database refuses does not hold back the others; the step still counts as failed and names how many
        for (const x of res) { if (x.status === 'rejected') refused.push(x.reason); else if (x.value) created++ }
      }
      if (refused.length === 1 && o.records.length === 1) throw refused[0]
      if (refused.length) {
        const why = refused[0] as Error
        throw new ApiError(why instanceof ApiError ? why.status : 500, why instanceof ApiError ? why.code : 'records_refused', `${refused.length} of ${o.records.length} records could not be added: ${why.message}`, { details: { refused: refused.length } })
      }
      return { created, total: o.records.length }
    }
    case 'module.update': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      const p = o.patch
      return (await repo.upsertModule(ws, { ...m, ...(p.name !== undefined ? { name: p.name } : {}), ...(p.icon !== undefined ? { icon: p.icon } : {}), ...(p.description !== undefined ? { description: p.description } : {}), ...(p.archived !== undefined ? { archived: p.archived } : {}), ...(p.order !== undefined ? { order: p.order } : {}) }, m.version)).value
    }
    case 'field.update': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      if (!m.fields.some((f) => f.id === o.fieldId)) throw new ApiError(404, 'field_not_found', 'That field does not exist.', { details: { fieldId: o.fieldId } })
      const cur = m.fields.find((f) => f.id === o.fieldId)!
      if ((o.patch.expression !== undefined || o.patch.resultType !== undefined) && cur.type !== 'formula') throw new ApiError(422, 'plan_invalid', 'Only a calculation (formula) field has an expression.', { details: { fieldId: o.fieldId } })
      if (o.patch.relation !== undefined && cur.type !== 'relationship') throw new ApiError(422, 'plan_invalid', 'Only a link (relationship) field can point to another module.', { details: { fieldId: o.fieldId } })
      if (o.patch.relation) {
        const prior=cur.relation as Record<string,unknown>|undefined
        const next={...prior,...o.patch.relation}
        await verifyLinkTarget(repo,ws,o.moduleId,{...cur,relation:next},m.fields)
        if(prior&&(prior.moduleId!==next.moduleId||prior.cardinality!==next.cardinality)){
          const used=await repo.queryRecords(ws,o.moduleId,{where:[{field:o.fieldId,op:'not_empty'}],limit:1,includeArchived:true,includeDeleted:true})
          if(used.total>0)throw new ApiError(409,'relationship_in_use','This relationship already contains linked records. Move or clear those links through a reviewed migration before changing its target or cardinality.')
        }
      }
      const { relation: rel, ...plainPatch } = o.patch
      const patch = { ...plainPatch, ...(rel ? { relation: { ...((cur.relation as Record<string, unknown> | undefined) ?? {}), ...rel } } : {}) }
      if(cur.type==='formula'&&(o.patch.expression!==undefined||o.patch.resultType!==undefined)){
        const canonical=formulaField({...cur,...patch} as any,cur as any)
        Object.assign(patch,{formula:canonical.formula,formulaSpec:canonical.formulaSpec,expression:canonical.expression,resultType:canonical.resultType,readOnly:true})
      }
      if (o.patch.type && !typeChangeAllowed(String(cur.type), o.patch.type)) throw new ApiError(422, 'type_change_unsupported', `A ${String(cur.type)} field cannot be changed to ${o.patch.type} without losing its data. Nothing was changed.`, { details: { fieldId: o.fieldId } })
      return (await repo.upsertModule(ws, { ...m, fields: m.fields.map((f) => (f.id === o.fieldId ? { ...f, ...patch } : f)) }, m.version)).value
    }
    case 'object.update': {
      const ob = (await repo.getObject(ws, o.kind, o.objectId)) as unknown as { version: number; doc: Record<string, unknown>; name?: string | null; moduleId?: string | null }
      if(o.kind==='dashboard' && (o.reviewedDashboard!==undefined || o.patch.widgetChanges!==undefined || Array.isArray(o.patch.widgets))){
        if(!o.reviewedDashboard || !o.dashboardVersion || o.patch.widgetChanges!==undefined) throw new ApiError(409,'approval_required','Review the dashboard widget changes in chat first.')
        const current=Array.isArray(ob.doc.widgets)?ob.doc.widgets:[]
        if(ob.version!==o.dashboardVersion){if(dashboardReviewMatches(current,o.reviewedDashboard)&&(!o.patch.name||o.patch.name===ob.name))return ob;throw new ApiError(409,'plan_changed','The dashboard changed after review. Ask Genius for a fresh plan.') }
        if(Array.isArray(o.patch.widgets) && !dashboardReviewMatches(o.patch.widgets,o.reviewedDashboard))throw new ApiError(409,'plan_changed','The dashboard widget changes do not match the approval.')
        if(Array.isArray(o.patch.widgets))validateReviewedWidgets(current,o.patch.widgets,await dashboardModules(repo,ws,await repo.snapshot(ws,null,1)))
      }
      if(o.kind==='form'){
        if(o.formVersion!==undefined&&o.formVersion!==ob.version)throw new ApiError(409,'plan_changed','The form changed since review. Ask Genius for a fresh plan.')
        if(!ob.moduleId||o.formModuleId&&o.formModuleId!==ob.moduleId)throw new ApiError(409,'plan_changed','The form is no longer attached to its reviewed module.')
        const doc=mergeFormDoc(ob.doc,o.patch)
        const mod=await repo.getModule(ws,ob.moduleId)
        validateFormFields(doc,mod.fields as never)
        return (await repo.upsertObject(ws,{kind:'form',id:o.objectId,moduleId:ob.moduleId,name:String(doc.name??ob.name),doc:{...doc,updatedAt:new Date().toISOString()},expectedVersion:ob.version})).value
      }
      // identity and the on/off switch are not editable through a patch (switching an automation on has its own operation)
      const { id: _i, workspaceId: _w, enabled: _e, approval:_a, origin:_o, consequential:_c, ...safe } = o.patch
      const name = typeof safe.name === 'string' ? safe.name : (ob.name ?? undefined)
      // read the way the screens read it, so settings saved by an earlier plan and by hand are laid over in the order they were made
      const was = o.kind==='dashboard'&&o.reviewedDashboard ? ob.doc : appObject(o.kind, ob.doc)
      // a widget keeps every setting the plan does not mention (its period, size and colour)
      if (Array.isArray(safe.widgets)&&!(o.kind==='dashboard'&&o.reviewedDashboard)) { const old = (was.widgets as Record<string, unknown>[] | undefined) ?? []; safe.widgets = (safe.widgets as Record<string, unknown>[]).map((w, order) => ({ ...old.find((x) => x.id === w.id), ...w, order })) }
      let reviewedDoc: Record<string,unknown> = { ...was, ...safe, updatedAt:new Date().toISOString() }
      if(o.kind==='workflow'){
        if(o.workflowVersion!==ob.version)throw new ApiError(409,'plan_changed','Review the latest workflow in chat.')
        reviewedDoc=was.enabled?approveDefinition(reviewedDoc,actor,o.reviewedWorkflow):{...reviewedDoc,approval:undefined,enabled:false}
      }
      return (await repo.upsertObject(ws, { kind: o.kind, id: o.objectId, doc: reviewedDoc, expectedVersion: ob.version, moduleId: ob.moduleId ?? null, name })).value
    }
    case 'object.delete': {
      const ob = await missing(repo.getObject(ws, o.kind, o.objectId)) as unknown as { version: number; deletedAt?: string | null } | null
      if (!ob || ob.deletedAt) return { alreadyGone: true }
      return (await repo.deleteObject(ws, o.kind, o.objectId, ob.version)).value
    }
    case 'object.clone': {
      const had = await missing(repo.getObject(ws, o.kind, o.newId))
      if (had) return had
      const src = (await repo.getObject(ws, o.kind, o.objectId)) as unknown as { doc: Record<string, unknown>; moduleId?: string | null }
      const now = new Date().toISOString()
      const copy = { ...appObject(o.kind, src.doc), id: o.newId, name: o.name, workspaceId: ws, createdAt: now, updatedAt: now, ...(o.kind === 'workflow' ? { enabled: false, approval:undefined } : {}), ...(o.kind === 'form' ? { published: false, public:{...(appObject('form',src.doc).public as object ?? {}),enabled:false} } : {}) }
      return (await repo.upsertObject(ws, { kind: o.kind, id: o.newId, moduleId: src.moduleId ?? null, name: o.name, doc: copy })).value
    }
    case 'module.clone': {
      const had = await missing(repo.getModule(ws, o.newId))
      if (had) return had
      const src = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      const { version: _v, createdAt: _c, updatedAt: _u, deletedAt: _d, workspaceId: _w, ...rest } = src as Record<string, unknown>
      return (await repo.upsertModule(ws, { ...rest, id: o.newId, name: o.name, fields: (src.fields as Record<string, unknown>[]).map((f) => ({ ...f })), archived: false } as never, null)).value
    }
    case 'records.bulk': return runRecordsBulk(repo, ws, o)
    case 'records.dedupe': return runRecordsDedupe(repo, ws, o)
    case 'dataflow.restore': {
      const s = new DataFlowService(repo, ws)
      const cur = await s.get(o.flowId)
      const versions = (await s.versions(o.flowId)) as unknown as { version: number }[]
      const target = o.version ?? [...versions].map((v) => v.version).filter((v) => v < cur.version).sort((a, b) => b - a)[0]
      if (!target) throw new ApiError(422, 'nothing_to_restore', 'This data flow has no earlier version to go back to. Nothing was changed.', { details: {} })
      return s.restore(o.flowId, target, cur.version)
    }
    case 'workflow.enable': {
      const ob = (await repo.getObject(ws, 'workflow', o.workflowId)) as unknown as { version: number; doc: Record<string, unknown>; name?: string | null; moduleId?: string | null }
      if(!o.enabled && !ob.doc.enabled)return ob
      if(o.enabled && o.workflowVersion !==ob.version)throw new ApiError(409,'plan_changed','Please review the latest workflow in chat.')
      const selected=o.enabled?approveDefinition(ob.doc,actor,o.reviewedWorkflow):ob.doc
      return (await repo.upsertObject(ws, { kind: 'workflow', id: o.workflowId, doc: { ...selected, enabled: o.enabled, updatedAt: new Date().toISOString() }, expectedVersion: ob.version, moduleId: ob.moduleId ?? null, name: ob.name ?? undefined })).value
    }
    case 'form.create': {
      const doc=formCreateDoc(o.form)
      const mod=await repo.getModule(ws,o.form.moduleId)
      validateFormFields(doc,mod.fields as never)
      const had=await missing(repo.getObject(ws,'form',o.form.id))
      if(had && !formMatches(had,o.form))throw new ApiError(409,'plan_changed','A different form already exists with the reviewed ID.')
      return saveObject(repo,ws,'form',o.form.id,o.form.moduleId,o.form.name,doc)
    }
    case 'view.create': return saveObject(repo, ws, 'view', o.view.id, o.view.moduleId, o.view.name, { ...o.view, filters: o.view.filters ?? [], sort: o.view.sort ?? [] })
    case 'pipeline.create': return saveObject(repo, ws, 'view', o.pipeline.id, o.pipeline.moduleId, o.pipeline.name, { ...o.pipeline, type: 'kanban', pipeline: true, groupByFieldId: o.pipeline.stageFieldId, filters: [], sort: [] })
    case 'formula.create': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      if (m.fields.some((f) => f.id === o.field.id)) return m
      const f = { id: o.field.id, label: o.field.label, type: 'formula', expression: o.field.expression, resultType: o.field.resultType, readOnly: true }
      return (await repo.upsertModule(ws, { ...m, fields: [...m.fields, ...withDefaults([f as never], m.fields.length)] }, m.version)).value
    }
    case 'field.delete': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      if (!m.fields.some((f) => f.id === o.fieldId)) return { applied: false, alreadyGone: true }
      return new DataFlowService(repo, ws).deleteField({ objectId: o.moduleId, fieldId: o.fieldId }, true)
    }
  }
}

/** a removed data flow is still returned by the database, with the time it was removed */
const flowMissing = async (s: DataFlowService, id: string) => {
  const f = await s.get(id).catch((e) => (e instanceof ApiError && e.status === 404 ? null : Promise.reject(e)))
  return f && !(f as { deletedAt?: string | null }).deletedAt ? f : null
}

/** the saved value has everything that was asked for. The database returns keys in its own order and may keep settings the plan left out */
export function holds(saved: unknown, asked: unknown): boolean {
  if (Array.isArray(asked)) return Array.isArray(saved) && saved.length === asked.length && asked.every((x, i) => holds(saved[i], x))
  if (asked && typeof asked === 'object') return !!saved && typeof saved === 'object' && Object.entries(asked).every(([k, v]) => holds((saved as Record<string, unknown>)[k], v))
  return (saved ?? null) === (asked ?? null)
}

/** Independent read-back: the persisted rows must actually contain what the action promised. */
const sameLabel = (have: { label?: unknown }, want: { label?: unknown }) => want.label === undefined || String(have.label ?? '').trim() === String(want.label).trim()
function formMatches(raw:unknown,form:Extract<SchemaOp,{op:'form.create'}>['form']):boolean {
  const ob=raw as {moduleId?:string;name?:string;deletedAt?:string|null;doc:Record<string,unknown>}
  if(ob.deletedAt||ob.moduleId!==form.moduleId||ob.name!==form.name)return false
  const asked=appObject('form',formCreateDoc(form)),saved=appObject('form',ob.doc)
  return holds(saved,asked) && JSON.stringify(sectionFieldIds(saved))===JSON.stringify(sectionFieldIds(asked))
}
export async function verifySchemaAction(repo: CrmRepository, ws: string, a: PlannedAction): Promise<boolean> {
  const o = a.input as unknown as SchemaOp
  switch (o.op) {
    case 'module.create': {
      const m = (await repo.getModule(ws, o.module.id)) as unknown as Row
      return (m.name===undefined||String(m.name).trim()===o.module.name.trim()) && o.module.fields.every((f) => m.fields.some((x) => x.id === f.id && matchesRequestedField(x,f)))
    }
    case 'field.add': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      return m.fields.some((x) => x.id === o.field.id && matchesRequestedField(x,o.field))
    }
    case 'dashboard.create': {
      const d = await repo.getObject(ws, 'dashboard', o.dashboard.id)
      const saved = ((d.doc as { widgets?: { id: string;engineWidget?:unknown }[] }).widgets ?? [])
      const ws_ = saved.map(w=>w.id)
      // every widget must reference a field that exists in the persisted source module
      for (const w of o.dashboard.widgets) {
        if (!w.moduleId || !w.fieldId) continue
        const m = (await repo.getModule(ws, w.moduleId)) as unknown as Row
        if (!m.fields.some((f) => f.id === w.fieldId)) return false
      }
      return o.dashboard.widgets.every((w) => ws_.includes(w.id) && (!w.engineWidget || holds(saved.find(x=>x.id===w.id)?.engineWidget,w.engineWidget)))
    }
    case 'workflow.create': {
      const w = await repo.getObject(ws, 'workflow', o.workflow.id)
      const doc = w.doc as { enabled?: boolean; actions?: unknown[] }
      const m = (await repo.getModule(ws, o.workflow.moduleId)) as unknown as Row
      const f = o.workflow.trigger.fieldId
      return (o.activateOnApproval?verifiedWorkflow(w.doc,o.workflow):doc.enabled===false) && (doc.actions ?? []).length === o.workflow.actions.length && (!f || m.fields.some((x) => x.id === f))
    }
    case 'dataflow.create': {
      const f = await new DataFlowService(repo, ws).get(o.flow.id)
      const {version: _v, enabled: _e, activatedBy: _a, ...expected}=toDefinition(o.flow,ws)
      return holds(f,expected)
    }
    case 'dataflow.activate':
      return (await new DataFlowService(repo, ws).get(o.flowId)).enabled === true
    case 'form.create': case 'view.create': case 'pipeline.create': {
      const [kind, id, moduleId, refs] = o.op === 'form.create' ? ['form', o.form.id, o.form.moduleId, o.form.fieldIds] as const : o.op === 'view.create' ? ['view', o.view.id, o.view.moduleId, [...(o.view.fieldIds ?? []), ...(o.view.groupByFieldId ? [o.view.groupByFieldId] : [])]] as const : ['view', o.pipeline.id, o.pipeline.moduleId, [o.pipeline.stageFieldId, ...(o.pipeline.fieldIds ?? [])]] as const
      const saved = await repo.getObject(ws, kind, id)
      if(o.op==='form.create'&&!formMatches(saved,o.form))return false
      const m = (await repo.getModule(ws, moduleId)) as unknown as Row
      return refs.every((r) => m.fields.some((f) => f.id === r))
    }
    case 'formula.create': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      return m.fields.some((x) => x.id === o.field.id && matchesRequestedField(x,{...o.field,type:'formula'}))
    }
    case 'field.delete': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      return !m.fields.some((x) => x.id === o.fieldId)
    }
    case 'module.update': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      return Object.entries(o.patch).every(([k, v]) => v === undefined || holds(m[k] ?? (k === 'archived' ? false : null), v))
    }
    case 'field.update': {
      const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row
      const f = m.fields.find((x) => x.id === o.fieldId)
      if(!f||!Object.entries(o.patch).every(([k,v])=>v===undefined||holds(f[k],v)))return false
      if(o.patch.expression!==undefined&&f.type==='formula')return f.formula===o.patch.expression && (f.formulaSpec as any)?.expression===o.patch.expression
      return true
    }
    case 'object.update': {
      const ob = (await repo.getObject(ws, o.kind, o.objectId)) as unknown as { doc: Record<string, unknown> }
      if(o.kind==='form'){
        const normalized=appObject('form',ob.doc)
        const expected=mergeFormDoc(normalized,o.patch)
        // Verify the actual field layout and merged settings, not obsolete fieldIds/published aliases.
        return holds(normalized,expected)
      }
      if(o.kind==='dashboard' && o.reviewedDashboard && !dashboardReviewMatches(ob.doc.widgets,o.reviewedDashboard))return false
      return Object.entries(o.patch).every(([k, v]) => ['id', 'workspaceId', 'enabled'].includes(k) || holds(ob.doc[k], v))
    }
    case 'object.delete': {
      const ob = (await missing(repo.getObject(ws, o.kind, o.objectId))) as unknown as { deletedAt?: string | null } | null
      return !ob || !!ob.deletedAt
    }
    case 'workflow.enable': {
      const ob = (await repo.getObject(ws, 'workflow', o.workflowId)) as unknown as { doc: Record<string, unknown> }
      return o.enabled?verifiedWorkflow(ob.doc,o.reviewedWorkflow):!ob.doc.enabled
    }
    case 'dataflow.restore': { const f = await new DataFlowService(repo, ws).get(o.flowId); return !f.enabled }
    case 'records.dedupe': {
      const seen = new Set<string>()
      for (const r of await everyRecord(repo, ws, o.moduleId, [], DEDUPE_MAX)) { if (r.archived) continue; const k = keyOf(r.data?.[o.matchFieldId]); if (!k) continue; if (seen.has(k)) return false; seen.add(k) }
      return true
    }
    case 'object.clone': { const c = (await missing(repo.getObject(ws, o.kind, o.newId))) as unknown as { name?: string } | null; return !!c && c.name === o.name }
    case 'module.clone': { const c = (await missing(repo.getModule(ws, o.newId))) as unknown as { name?: string } | null; return !!c && c.name === o.name }
    case 'records.bulk': {
      // nothing that still matches may be left in a state the action should have changed
      const left = await bulkMatches(repo, ws, o)
      if (o.action === 'archive' || o.action === 'unarchive') return left.length === 0
      return left.every((r) => Object.entries(o.set ?? {}).every(([k, v]) => JSON.stringify(r.data?.[k] ?? null) === JSON.stringify(v ?? null)) && (!o.replace || !(typeof r.data?.[o.replace.fieldId] === 'string' && (r.data[o.replace.fieldId] as string).includes(o.replace.find))))
    }
    case 'dataflow.update': {
      const f = await new DataFlowService(repo, ws).get(o.flowId)
      const fo = o.flow as { name?: string; source?: { fieldId?: string }; target?: { fieldId?: string } }
      return (fo.name === undefined || f.name === fo.name) && (fo.source?.fieldId === undefined || f.source.fieldId === fo.source.fieldId) && (fo.target?.fieldId === undefined || f.target.fieldId === fo.target.fieldId)
    }
    case 'dataflow.delete': return !(await flowMissing(new DataFlowService(repo, ws), o.flowId))
    case 'records.create': {
      // every record must be read back from the database with the values that were asked for
      const back = await repo.readRecords(ws, o.moduleId, o.records.map((r) => r.id))
      return o.records.every((r) => { const row = back.get(r.id) as unknown as { data?: Record<string, unknown> } | undefined; return !!row && Object.entries(r.values).every(([k, v]) => JSON.stringify(row.data?.[k] ?? null) === JSON.stringify(v ?? null)) })
    }
  }
}

/** what a structural op will affect, shown on the approval card before anything changes */
export async function previewSchemaOps(repo: CrmRepository, ws: string, ops: SchemaOp[]): Promise<string[]> {
  const notes: string[] = []
  const s = new DataFlowService(repo, ws)
  const loadProjected=async()=>{
    const [snap,others]=await Promise.all([repo.snapshot(ws,null,1),s.list()])
    const cat=catalogFor((snap.modules??[]).filter(m=>!m.deletedAt) as unknown as ShapeModule[],ops)
    return {cat,others}
  }
  let projected:ReturnType<typeof loadProjected>|undefined
  for (const o of ops) {
    if (o.op === 'field.delete') {
      const i = await s.impact({ objectId: o.moduleId, fieldId: o.fieldId }).catch(() => null)
      if (!i) { notes.push(`${o.moduleId}.${o.fieldId}: field not found`); continue }
      const parts = [['data flows', i.flows.map((x) => `${x.name}${x.enabled ? ' (active, will be deactivated)' : ''}`)], ['forms', i.forms.map((x) => x.name)], ['views', i.views.map((x) => x.name)], ['formulas', i.formulas.map((x) => x.name)], ['automations', i.automations.map((x) => x.name)], ['dashboards', i.dashboards.map((x) => x.name)]] as const
      const used = parts.filter(([, xs]) => xs.length).map(([k, xs]) => `${k}: ${xs.join(', ')}`)
      notes.push(`Deleting ${o.moduleId}.${o.fieldId} affects ${i.total ? used.join('; ') : 'nothing else'}. Stored values are kept and the change can be undone.`)
    }
    if (o.op === 'field.update' && o.patch.type) {
      const i = await s.impact({ objectId: o.moduleId, fieldId: o.fieldId }).catch(() => null)
      notes.push(`Changing the type of ${o.moduleId}.${o.fieldId} to ${o.patch.type}: stored values are kept as they are. ${i && i.total ? `It is used by ${i.flows.map((x) => x.name).join(', ') || 'other parts'}; check them afterwards.` : 'Nothing else uses it.'}`)
    }
    if (o.op === 'records.bulk' && o.recordId) notes.push(`Update: only ${o.recordLabel ?? 'this record'} in ${o.moduleId}.`)
    else if (o.op === 'records.bulk') {
      const n = await bulkMatches(repo, ws, o).then((r) => r.length).catch((e: unknown) => (e instanceof ApiError ? Number((e.extra.details as { total?: number } | undefined)?.total ?? -1) : -1))
      notes.push(`${o.action === 'update' ? 'Update' : o.action === 'archive' ? 'Archive' : 'Bring back'}: ${n < 0 ? 'the matching records could not be counted' : `${n} record${n === 1 ? '' : 's'} in ${o.moduleId} match right now`}. The records that match at the moment you press Apply are the ones changed.`)
    }
    if (o.op === 'records.dedupe') notes.push(`Records in ${o.moduleId} that share the same ${o.matchFieldId} are merged into the oldest one (it keeps its values and fills empty fields from the others); the others are archived, not deleted.`)
    if (o.op === 'dataflow.restore') notes.push(`Data flow ${o.flowId} goes back to ${o.version ? `version ${o.version}` : 'its previous version'} and stays switched OFF until it is activated again.`)
    if (o.op === 'dataflow.update') notes.push(`Data flow ${o.flowId} is replaced by the new definition and stays switched OFF until it is activated again.`)
    if (o.op === 'dataflow.delete') notes.push(`Data flow ${o.flowId} is removed. Its earlier versions are kept, so it can be restored.`)
    if (o.op === 'dataflow.create') {
      // The reviewed plan can declare both the objects and the link; validate the projected schema,
      // then the service validates once again against the real database at execution.
      const v = await (async()=>{
        const {cat,others}=await(projected??=loadProjected())
        const planned=ops.flatMap(x=>x.op==='dataflow.create'&&x.id!==o.id?[toDefinition(x.flow,ws)]:[])
        return validateWithGraph(toDefinition(o.flow,ws),[...others,...planned],cat)
      })().catch(e=>({ok:false,errors:[String((e as Error).message)],warnings:[]}))
      notes.push(`Data flow ${o.flow.id}: ${v.ok ? 'valid' : `INVALID (${v.errors.join('; ')})`}${v.warnings.length ? `; ${v.warnings.join('; ')}` : ''}. It is created disabled.`)
    }
    if (o.op === 'dataflow.activate') notes.push(`Data flow ${o.flowId} will be ACTIVATED and will start changing records when its source changes.`)
  }
  return notes
}

export interface SchemaRunResult { results: ActionResult[]; lifecycle: LifecycleState; partial: boolean; summary: string }

/** Permission gate that fails closed: the user must hold every permission the action names in this workspace. */
export async function runSchemaPlan(repo: CrmRepository, ws: string, actions: PlannedAction[]): Promise<SchemaRunResult> {
  const w = (await repo.listWorkspaces()).find((x) => x.id === ws)
  if (!w) throw new ApiError(404, 'workspace_not_found', 'That workspace does not exist or you are not a member.', { details: {} })
  const held = new Set(w.permissions ?? [])
  const results = await executePlan(actions, {
    authorize: (a) => a.workspaceId === ws && a.permissions.every((p) => (held as Set<string>).has(p)),
    run: (a) => runSchemaAction(repo, ws, a),
    verify: (a) => verifySchemaAction(repo, ws, a),
    concurrency: limits().concurrency,
  })
  const r = report(actions, results)
  return { results, lifecycle: r.state, partial: r.partial, summary: r.text }
}
