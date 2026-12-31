import type { PlannedAction } from '#/genius/plan/dag'
import type { ExecutionManager, RunOutcome } from '#/genius/exec/manager'
import { runSaga, type SagaState, type SagaStep } from '#/genius/exec/saga'
import { limits } from '#/genius/limits'
import { mapLimit } from '#/lib/batch'
import type { CrmRepository } from '#/server/crm/repository'
import { DataFlowService } from '#/server/dataflow/service'
import { claimRun, finishRun, runApprovedAction, signBootstrapToken, type GrantDeps, type RunRow } from '#/server/execution/grants'
import { ApiError } from '#/server/http'
import { compileSchemaOps, type SchemaOp } from './schemaOps'

/**
 * Atomic plans: the approved operations of a run executed as a SAGA over the real CRM. Every step goes through the same grant path as
 * before (token claim, per-action permission check, read-back); what the saga adds is that a plan which cannot finish is rolled back,
 * in reverse order, touching only what THIS run created. Progress is checkpointed after each step, so a crash, a deploy or a time
 * slice never repeats a write; a long plan advances a slice per scheduler tick instead of needing one long request.
 *
 * Nothing here executes an operation the person did not approve: replacements are never invented. A failed plan gets the existing
 * repair PROPOSAL, which needs its own approval.
 */
const missing = <T,>(p: Promise<T>) => p.catch((e) => (e instanceof ApiError && e.status === 404 ? null : Promise.reject(e)))
type Row = { version: number; fields: Record<string, unknown>[]; [k: string]: unknown }

/** the error is worth retrying (a conflict or a hiccup), as opposed to one that will fail the same way again */
export const isTransient = (msg: string) => /conflict|version|timeout|timed out|temporar|unavailable|network|fetch failed|ECONN|\b5\d\d\b|rate.?limit|deadlock|serialization/i.test(msg)

export interface Done { created: boolean; /** records.create: only the ids this run added */ ids?: string[]; wasEnabled?: boolean }
type ObjKind = 'dashboard' | 'workflow' | 'form' | 'view'
const objectKind = (o: SchemaOp): ObjKind | null => (o.op === 'dashboard.create' ? 'dashboard' : o.op === 'workflow.create' ? 'workflow' : o.op === 'form.create' ? 'form' : o.op === 'view.create' || o.op === 'pipeline.create' ? 'view' : null)
const objectId = (o: SchemaOp): string => (o.op === 'dashboard.create' ? o.dashboard.id : o.op === 'workflow.create' ? o.workflow.id : o.op === 'form.create' ? o.form.id : o.op === 'view.create' ? o.view.id : o.op === 'pipeline.create' ? o.pipeline.id : '')
const flowOrNull = (s: DataFlowService, id: string) => s.get(id).catch((e) => (e instanceof ApiError && e.status === 404 ? null : Promise.reject(e)))

/** what already exists BEFORE the step runs, so the saga only ever undoes what it created */
export async function before(repo: CrmRepository, ws: string, o: SchemaOp): Promise<Done> {
  switch (o.op) {
    case 'module.create': return { created: !(await missing(repo.getModule(ws, o.module.id))) }
    case 'field.add': case 'formula.create': { const m = (await repo.getModule(ws, o.moduleId)) as unknown as Row; return { created: !m.fields.some((f) => f.id === o.field.id) } }
    case 'dashboard.create': case 'workflow.create': case 'form.create': case 'view.create': case 'pipeline.create': return { created: !(await missing(repo.getObject(ws, objectKind(o)!, objectId(o)))) }
    case 'dataflow.create': return { created: !(await flowOrNull(new DataFlowService(repo, ws), o.flow.id)) }
    case 'dataflow.activate': { const f = await new DataFlowService(repo, ws).get(o.flowId); return { created: !f.enabled, wasEnabled: f.enabled } }
    case 'records.create': {
      const had = await mapLimit(o.records, limits().concurrency, async (r) => !!(await missing(repo.getRecord(ws, r.id))))
      return { created: true, ids: o.records.filter((_, i) => { const x = had[i]; return !(x.status === 'fulfilled' && x.value) }).map((r) => r.id) }
    }
    case 'field.delete': throw new ApiError(422, 'not_atomic', 'Deleting a field cannot be rolled back here, so this plan cannot run all-or-nothing.', { details: {} })
    case 'module.update': case 'field.update': case 'object.update': case 'object.delete': case 'workflow.enable': case 'dataflow.update': case 'dataflow.delete': case 'object.clone': case 'module.clone': case 'records.bulk': case 'records.dedupe': case 'dataflow.restore': throw new ApiError(422, 'not_atomic', 'Changing or removing something that already exists cannot be rolled back here, so this plan cannot run all-or-nothing.', { details: {} })
  }
}

/** the inverse of one step. Idempotent: something already gone is already undone. */
export async function undo(repo: CrmRepository, ws: string, o: SchemaOp, d: Done): Promise<void> {
  const gone = <T,>(p: Promise<T>) => p.catch((e) => (e instanceof ApiError && e.status === 404 ? undefined : Promise.reject(e)))
  if (!d.created) return
  switch (o.op) {
    case 'module.create': { const m = (await missing(repo.getModule(ws, o.module.id))) as unknown as (Row & { deletedAt?: string | null }) | null; if (m && !m.deletedAt) await gone(repo.deleteModule(ws, o.module.id, m.version)); return }
    case 'field.add': case 'formula.create': {
      const m = (await missing(repo.getModule(ws, o.moduleId))) as unknown as Row | null
      if (m?.fields.some((f) => f.id === o.field.id)) await repo.upsertModule(ws, { ...m, fields: m.fields.filter((f) => f.id !== o.field.id) }, m.version)
      return
    }
    case 'dashboard.create': case 'workflow.create': case 'form.create': case 'view.create': case 'pipeline.create': { const ob = await missing(repo.getObject(ws, objectKind(o)!, objectId(o))); if (ob) await gone(repo.deleteObject(ws, objectKind(o)!, objectId(o), (ob as { version: number }).version)); return }
    case 'dataflow.create': { const s = new DataFlowService(repo, ws); const f = await flowOrNull(s, o.flow.id); if (f) await s.remove(o.flow.id, f.version); return }
    case 'dataflow.activate': { const s = new DataFlowService(repo, ws); const f = await flowOrNull(s, o.flowId); if (f?.enabled && d.wasEnabled === false) await s.setEnabled(o.flowId, false, f.version); return }
    case 'records.create': for (const id of d.ids ?? []) { const r = await missing(repo.getRecord(ws, id)); if (r && !(r as { deletedAt?: unknown }).deletedAt) await gone(repo.writeRecord(ws, { op: 'delete', id })) } return
    case 'field.delete': case 'module.update': case 'field.update': case 'object.update': case 'object.delete': case 'workflow.enable': case 'dataflow.update': case 'dataflow.delete': case 'object.clone': case 'module.clone': case 'records.bulk': case 'records.dedupe': case 'dataflow.restore': return
  }
}

export interface AtomicDeps { grants: GrantDeps; secret: string; manager: ExecutionManager; budgetMs?: number; sleep?: (ms: number) => Promise<void>; repo?: CrmRepository }
export interface AtomicResult { run: RunRow; state: RunOutcome<unknown>['state']; /** the run is not finished: a time slice, a retry or a pause waits for the next tick */ pending: boolean; rolledBack: string[] }

export const sagaRef = (runId: string) => `run:${runId}`

export function stepsFor(d: AtomicDeps, run: RunRow, repo: CrmRepository, actions: PlannedAction[]): SagaStep<Done>[] {
  const ws = run.workspace_id
  return actions.map((a) => ({
    id: a.id, dependsOn: a.dependsOn,
    retries: 2,
    run: async ({ attempt, intent, remember }) => {
      const op = a.input as unknown as SchemaOp
      // a retry must be able to run the action again: clear its recorded failure first (the grant check itself is unchanged)
      if (attempt > 1) await d.grants.store.recordAction(run.execution_id, a.id, { status: 'planned' })
      // write-ahead: what existed before is recorded BEFORE the effect, so a run that dies right after the effect still knows it created it
      const pre = (intent as Done | undefined) ?? (await before(repo, ws, op))
      if (!intent) await remember(pre)
      const r = await runApprovedAction(d.grants, { runId: run.execution_id, actionId: a.id, planHash: run.plan_hash })
      if (r.status !== 'done') {
        const err = new Error(r.error ?? r.status)
        // a failure that will fail the same way again is not retried
        throw isTransient(err.message) ? err : Object.assign(err, { permanent: true })
      }
      return pre
    },
    compensate: async (done) => { await undo(repo, ws, a.input as unknown as SchemaOp, done) },
  }))
}

/** Run an approved plan all-or-nothing. Safe to call again for the same run: it continues from its checkpoint. */
export async function runInlineAtomic(d: AtomicDeps, run0: RunRow): Promise<AtomicResult> {
  const actions = compileSchemaOps(run0.plan, run0.workspace_id)
  // refuse before anything is claimed or written
  if (actions.some((a) => ['field.delete', 'module.update', 'field.update', 'object.update', 'object.delete', 'workflow.enable', 'dataflow.update', 'dataflow.delete', 'object.clone', 'module.clone', 'records.bulk', 'records.dedupe', 'dataflow.restore'].includes((a.input as unknown as SchemaOp).op))) throw new ApiError(422, 'not_atomic', 'This plan deletes a field, which cannot be rolled back here, so it cannot run all-or-nothing. Approve it as a normal plan instead.', { details: {} })
  const fresh = (await d.grants.store.get(run0.execution_id)) ?? run0
  if (!fresh.claimed_at) await claimRun(d.grants, d.secret, await signBootstrapToken(d.secret, { id: fresh.execution_id, ws: fresh.workspace_id, user: fresh.user_id, hash: fresh.plan_hash }, Date.now()))
  const repo = d.repo ?? (await d.grants.repoFor(fresh.user_id))
  const steps = stepsFor(d, fresh, repo, actions)
  const out = await d.manager.run({ workspaceId: fresh.workspace_id, kind: 'saga', ref: sagaRef(fresh.execution_id), maxAttempts: 20, deadlineS: 8 * 3600 }, async (c) => {
    await c.event('atomic', { runId: fresh.execution_id, actions: actions.length })
    return runSaga(c, steps, { sleep: d.sleep, budgetMs: d.budgetMs })
  })
  if (out.state === 'queued' || out.state === 'paused' || out.state === 'running') return { run: (await d.grants.store.get(fresh.execution_id)) ?? fresh, state: out.state, pending: true, rolledBack: [] }

  // finished one way or another: record what was rolled back so the run reports the truth, then close it like any other run
  const rolledBack: string[] = []
  if (out.state !== 'succeeded') {
    const x = await d.manager.store.get(out.id).catch(() => null)
    const st = (x?.checkpoint ?? null) as Partial<SagaState> | null
    for (const id of st?.compensated ?? []) { await d.grants.store.recordAction(fresh.execution_id, id, { status: 'failed', error: 'rolled back because a later step failed' }); rolledBack.push(id) }
  }
  return { run: await finishRun(d.grants, { runId: fresh.execution_id, planHash: fresh.plan_hash }), state: out.state, pending: false, rolledBack }
}
