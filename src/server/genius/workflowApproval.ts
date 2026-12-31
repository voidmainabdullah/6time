import { z } from 'zod'
import type { Workflow } from '#/types'
import type { CrmRepository } from '#/server/crm/repository'
import { ApiError } from '#/server/http'
import { workflowHash, approvalMatches } from '#/genius/workflow/definition'
import type { SchemaOp } from './schemaOps'
const id = z.string().trim().min(1).max(160)
const trigger = z
  .object({
    type: z.enum([
      'record_created',
      'record_updated',
      'record_deleted',
      'field_changed',
      'status_changed',
      'date_reached',
      'manual',
      'relation_created',
      'relation_updated',
      'scheduled',
    ]),
    fieldId: id.optional(),
    everyMinutes: z.number().int().min(5).optional(),
    offsetDays: z.number().int().optional(),
  })
  .passthrough()
  .refine((t) =>
    t.type === 'scheduled'
      ? !!t.everyMinutes
      : !['field_changed', 'status_changed', 'date_reached', 'relation_created', 'relation_updated'].includes(t.type) ||
        !!t.fieldId,
  )
const cond = z
  .object({
    id: id.optional(),
    fieldId: id,
    op: z.enum(['equals', 'not_equals', 'contains', 'not_contains', 'greater', 'less', 'empty', 'not_empty']),
  })
  .passthrough()
  .refine((c) => ['empty', 'not_empty'].includes(c.op) || c.value !== undefined)
const action = z
  .object({
    id: id.optional(),
    type: z.enum([
      'update_record',
      'change_status',
      'create_record',
      'create_task',
      'assign_user',
      'add_tag',
      'notify',
      'create_followup',
    ]),
    fieldId: id.optional(),
    moduleId: id.optional(),
    userId: id.optional(),
    title: z.string().optional(),
    message: z.string().optional(),
    days: z.number().int().optional(),
    values: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough()
  .refine((a) => {
    if (a.type === 'create_record') return !!a.moduleId && !!a.values && !!Object.keys(a.values).length
    if (a.type === 'assign_user') return !!a.fieldId && !!a.userId
    return !['update_record', 'change_status', 'add_tag'].includes(a.type) || (!!a.fieldId && a.value !== undefined)
  })
const definition = z.object({
  moduleId: id,
  trigger,
  conditions: z.array(cond).max(100).default([]),
  actions: z.array(action).min(1).max(100),
})
export function normalizedWorkflow(raw: Record<string, unknown>) {
  const result = definition.safeParse(raw)
  if (!result.success)
    throw new ApiError(
      422,
      'invalid_workflow',
      'Check triggers, conditions and actions. Only supported in-app actions can run.',
    )
  const d = result.data
  const actions = d.actions.map((a, i) => ({ ...a, id: a.id ?? 'step_' + i }))
  if (new Set(actions.map((a) => a.id)).size !== actions.length)
    throw new ApiError(422, 'invalid_workflow', 'Each action needs a unique ID.')
  return { ...d, actions, conditions: d.conditions.map((c, i) => ({ ...c, id: c.id ?? 'condition_' + i })) }
}
// Attach reviewed intent before hashing the plan, never during replay.
export async function prepareWorkflows(
  repo: CrmRepository,
  ws: string,
  ops: SchemaOp[],
  request: string,
): Promise<SchemaOp[]> {
  const off =
    /\b(disabled?|paused?|draft|inactive|off|do not (?:activate|enable|run)|don.t (?:activate|enable|run)|band rakho|abhi mat|mat chalao)\b/i.test(
      request,
    )
  const out: SchemaOp[] = []
  for (const o of ops) {
    if (o.op === 'workflow.create') {
      const { approval, origin, consequential, enabled, lastScheduledAt, ...base } = o.workflow
      const activateOnApproval = !off && o.activateOnApproval !== false && !!base.actions.length
      out.push({
        ...o,
        activateOnApproval,
        workflow: { ...base, ...(activateOnApproval ? normalizedWorkflow(base) : {}) },
      })
    } else if ((o.op === 'workflow.enable' && o.enabled) || (o.op === 'object.update' && o.kind === 'workflow')) {
      const ob = await repo.getObject(ws, 'workflow', o.op === 'workflow.enable' ? o.workflowId : o.objectId)
      const active = o.op === 'workflow.enable' || ob.doc.enabled === true
      const source = { ...ob.doc, ...(o.op === 'object.update' ? o.patch : {}) }
      out.push({ ...o, workflowVersion: ob.version, reviewedWorkflow: active ? normalizedWorkflow(source) : undefined })
    } else out.push(o)
  }
  return out
}
export function approveDefinition(doc: Record<string, unknown>, actor: string | undefined, reviewed: unknown) {
  if (!actor || !reviewed)
    throw new ApiError(409, 'approval_required', 'Ask Genius to enable this workflow and approve it in chat.')
  const d = normalizedWorkflow(doc)
  const hash = workflowHash(d as unknown as Workflow)
  if (hash !== workflowHash(reviewed as Workflow))
    throw new ApiError(409, 'plan_changed', 'Workflow changed. Review a fresh plan in chat.')
  return { ...doc, ...d, enabled: true, approval: { by: actor, at: new Date().toISOString(), hash } }
}
export function verifiedWorkflow(doc: Record<string, unknown>, reviewed: unknown) {
  const w = doc as unknown as Workflow
  return !!reviewed && w.enabled && approvalMatches(w) && w.approval?.hash === workflowHash(reviewed as Workflow)
}
