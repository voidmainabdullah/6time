import { formulaDependencyModules } from './schemaConnections'
import type { WorkspaceShape } from './propose'
import { moduleIdsOf, opLabel, riskOf, permissionsOf, type SchemaOp } from './schemaOps'
import type { ApprovalDecision, PlanRef } from '#/genius/plan/graph'

/**
 * Review & Apply, as data. The payload is what a person sees while the graph is paused at the approval node: what will change, to which
 * modules and fields, how risky it is, and exactly which plan (hash and version) an approval would apply to. It is small and JSON-safe:
 * names and ids only, never the workspace schema, never credentials.
 */
export interface ApprovalPayload {
  approvalId: string
  threadId: string
  planHash: string
  planVersion: number
  summary: string
  risk: 'low' | 'medium' | 'high'
  operations: { id: string; op: string; label: string; risk: string }[]
  modules: { created: string[]; touched: string[] }
  fields: string[]
  relationships: string[]
  workflows: string[]
  dataFlows: string[]
  expectedOutcome: string[]
  permissions: string[]
  expiresAt: string
}

/** The approval card and the executor derive permissions from the same exact operations. */
export const permissionsFor = (ops: readonly SchemaOp[]): string[] => [...new Set(ops.flatMap(permissionsOf))]
const RANK = { low: 0, medium: 1, high: 2 } as const

const THING: Record<string, string> = { module: 'module', field: 'field', formula: 'calculation', form: 'form', view: 'view', pipeline: 'pipeline', dashboard: 'dashboard', workflow: 'automation', dataflow: 'data flow', object: 'form, view or dashboard', records: 'record step' }
/** "2 new fields, 1 changed module": the plan in a person's words, never the names of the operations */
function inWords(ops: readonly SchemaOp[]): string {
  const by = new Map<string, number>()
  let records = 0
  for (const o of ops) {
    if (o.op === 'records.create') { records += o.records.length; continue }
    const [kind, verb] = o.op.split('.')
    const how = ['create', 'add', 'clone'].includes(verb) ? 'new' : verb === 'delete' ? 'removed' : 'changed'
    by.set(`${how}|${THING[kind] ?? kind}`, (by.get(`${how}|${THING[kind] ?? kind}`) ?? 0) + 1)
  }
  if (records) by.set('new|record', records)
  return [...by].map(([k, n]) => { const [how, what] = k.split('|'); return `${n} ${how} ${what}${n === 1 ? '' : 's'}` }).join(', ')
}

export function approvalPayloadFor(plan: PlanRef, threadId: string): ApprovalPayload {
  const ops = plan.ops as SchemaOp[]
  const created = new Set<string>()
  const touched = new Set<string>()
  const fields: string[] = []
  const relationships: string[] = []
  const workflows: string[] = []
  const dataFlows: string[] = []
  const outcome: string[] = []
  let risk: 'low' | 'medium' | 'high' = 'low'
  for (const o of ops) {
    const r = riskOf(o) as 'low' | 'medium' | 'high'
    if (RANK[r] > RANK[risk]) risk = r
    if (o.op === 'module.create') { created.add(o.module.id); for (const f of o.module.fields) { fields.push(`${o.module.id}.${f.id}`); if (f.relation) relationships.push(`${o.module.id}.${f.id} -> ${f.relation.moduleId}`) } }
    else for (const m of moduleIdsOf(o)) touched.add(m)
    if (o.op === 'field.add') { fields.push(`${o.moduleId}.${o.field.id}`); if (o.field.relation) relationships.push(`${o.moduleId}.${o.field.id} -> ${o.field.relation.moduleId}`) }
    if (o.op === 'field.delete') fields.push(`${o.moduleId}.${o.fieldId} (deleted)`)
    if (o.op === 'workflow.create') { workflows.push(o.workflow.name); outcome.push(`Automation "${o.workflow.name}" ${o.activateOnApproval?'runs on matching events after chat approval while this app is open':'is created switched off'}.`) }
    if (o.op === 'dataflow.create') { dataFlows.push(`${o.flow.source.objectId}.${o.flow.source.fieldId} -> ${o.flow.target.objectId}.${o.flow.target.fieldId}`); outcome.push(`Data flow "${o.flow.name}" is created switched off.`) }
    if (o.op === 'records.dedupe') outcome.push(`Records in ${o.moduleId} with the same ${o.matchFieldId} are merged into the oldest; the rest are archived.`)
    if (o.op === 'dataflow.restore') outcome.push(`Data flow ${o.flowName ?? o.flowId} is rolled back and stays switched off until activated.`)
    if (o.op === 'records.bulk') outcome.push(o.recordId ? `${o.recordLabel ?? 'One record'} in ${o.moduleId} is changed.` : `Records in ${o.moduleId} that match the condition when you press Apply are ${o.action === 'update' ? 'changed' : o.action === 'archive' ? 'archived' : 'brought back'}.`)
    if (o.op === 'dataflow.update') outcome.push(`Data flow ${o.flowName ?? o.flowId} is replaced and stays switched off until activated.`)
    if (o.op === 'dataflow.delete') outcome.push(`Data flow ${o.flowName ?? o.flowId} is removed (earlier versions are kept).`)
    if (o.op === 'workflow.enable') outcome.push(`Automation ${o.workflowId} is switched ${o.enabled ? 'ON and starts running' : 'off'}.`)
    if(o.op==='object.update'&&o.kind==='dashboard'&&Array.isArray(o.patch.widgets))outcome.push(`Dashboard ${o.objectId}: ${o.patch.widgets.length} reviewed widgets, including ${o.patch.widgets.filter((w:any)=>w?.engineWidget).length} analytics widgets.`)
    if (o.op === 'object.delete') outcome.push(`${o.kind} ${o.objectId} is removed.`)
    if (o.op === 'dataflow.activate') outcome.push(`Data flow ${o.flowName ?? o.flowId} is switched ON and starts changing records.`)
    if (o.op === 'records.create') outcome.push(`${o.records.length} record${o.records.length === 1 ? '' : 's'} added to ${o.moduleId}.`)
  }
  for (const m of created) touched.delete(m)
  const operations = ops.map((o) => ({ id: o.id, op: o.op, label: opLabel(o) ?? o.op, risk: riskOf(o) }))
  return {
    approvalId: `${threadId}#v${plan.version}`,
    threadId, planHash: plan.hash, planVersion: plan.version,
    summary: `${ops.length} change${ops.length === 1 ? '' : 's'}: ${inWords(ops)}`,
    risk, operations,
    modules: { created: [...created], touched: [...touched] },
    fields: fields.slice(0, 200), relationships: relationships.slice(0, 100), workflows: workflows.slice(0, 50), dataFlows: dataFlows.slice(0, 50),
    expectedOutcome: outcome.slice(0, 50),
    permissions: permissionsFor(ops),
    expiresAt: plan.expiresAt,
  }
}

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000

/** the existing modules a plan touches, with the version each had when the plan was made */
export async function touchedVersions(repo: { snapshot: (ws: string) => Promise<{ modules?: { id: string; name?: string; fields?: unknown[]; version?: number; deletedAt?: string | null }[] | null; objects?: {id:string;kind:string;version?:number;deletedAt?:string|null}[] | null }> }, ws: string, ops: SchemaOp[]): Promise<Record<string, number | null>> {
  const snap = await repo.snapshot(ws)
  const byId = new Map((snap.modules ?? []).filter((m) => !m.deletedAt).map((m) => [m.id, m.version ?? 0]))
  const created = ops.flatMap(o=>o.op==='module.create'?[o.module.id]:[])
  const modules:WorkspaceShape['modules']=(snap.modules??[]).filter(m=>!m.deletedAt).map(m=>({id:m.id,name:m.name??m.id,fields:(m.fields??[]) as WorkspaceShape['modules'][number]['fields']}))
  const out: Record<string, number | null> = {}
  // Pin absent IDs as well: a concurrent creation must not acquire our approved deferred links.
  for (const id of new Set([...created,...ops.flatMap(o=>moduleIdsOf(o)),...formulaDependencyModules(ops,modules)]))out[id]=byId.get(id)??null
  // A form-only edit still has a schema footprint and its own version. Pin absent IDs too.
  const forms = new Map((snap.objects??[]).filter(o=>o.kind==='form'&&!o.deletedAt).map(o=>[o.id,o.version??0]))
  for(const o of ops){
    if(o.op==='form.create')out['form:'+o.form.id]=forms.get(o.form.id)??null
    if((o.op==='object.update'||o.op==='object.delete'||o.op==='object.clone')&&o.kind==='form'){
      out['form:'+o.objectId]=forms.get(o.objectId)??null
      if(o.op==='object.clone')out['form:'+o.newId]=forms.get(o.newId)??null
    }
  }
  return out
}

/** a problem with an approved plan's footing, or undefined when the modules it touches are as they were when it was planned */
export async function staleReason(repo: Parameters<typeof touchedVersions>[0], ws: string, plan: PlanRef): Promise<string | undefined> {
  const now = await touchedVersions(repo, ws, plan.ops as SchemaOp[])
  const changed = Object.entries(plan.touched).filter(([id, v]) => now[id] !== v).map(([id]) => id)
  return changed.length ? `${changed.join(', ')} changed after this plan was made, so the approval no longer matches what is there.` : undefined
}

export type { ApprovalDecision, PlanRef }
