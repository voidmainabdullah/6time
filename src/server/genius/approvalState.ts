import type { BaseCheckpointSaver } from '@langchain/langgraph'
import { isLeaseStore } from '#/genius/core/core'
import type { ActionResult, PlannedAction } from '#/genius/plan/dag'
import { buildGenius, type PlanRef } from '#/genius/plan/graph'
import type { CrmRepository } from '#/server/crm/repository'
import { ApiError } from '#/server/http'
import { reportText, verifyBuild, type BuildReport } from './buildReport'
import { opLabel, type SchemaOp } from './schemaOps'

/**
 * What really became of a plan, read from its checkpointed thread. Every surface (this tab after a dropped connection, another tab, a
 * reloaded page) asks this instead of trusting its own copy. It only reads: it can never approve, start or repeat anything.
 */
export type ApprovalPhase = 'awaiting_approval' | 'applying' | 'interrupted' | 'applied' | 'failed' | 'blocked' | 'cancelled' | 'expired' | 'superseded' | 'not_found'
export interface ApprovalStatus {
  ok: true
  threadId: string
  phase: ApprovalPhase
  planHash?: string
  planVersion?: number
  response?: string
  actions: { id: string; type: string; label?: string; dependsOn: string[]; status: string; error?: string }[]
  report?: BuildReport
}

export async function approvalStatus(d: { repo: CrmRepository; userId: string; checkpointer?: BaseCheckpointSaver }, a: { workspaceId: string; threadId: string; planHash: string }): Promise<ApprovalStatus> {
  const none = { ok: true as const, threadId: a.threadId, actions: [] }
  if (!d.checkpointer) return { ...none, phase: 'not_found' }
  const key = `${a.workspaceId}:${a.threadId}`
  const st = await buildGenius({ interruptApproval: true, plan: async () => [], read: async () => '' } as never, d.checkpointer)
    .getState({ configurable: { thread_id: key, workspace_id: a.workspaceId } })
    .catch(() => { throw new ApiError(503, 'approval_store_unavailable', 'The state of this plan could not be read right now.', { details: {} }) })
  const ref = st.values?.plan as PlanRef | undefined
  // another person's plan is answered like one that does not exist
  if (!ref || ref.userId !== d.userId) return { ...none, phase: 'not_found' }
  const ops = ref.ops as SchemaOp[]
  const results = (st.values.results ?? []) as ActionResult[]
  const actions = ((st.values.actions ?? []) as PlannedAction[]).map((x) => {
    const r = results.find((y) => y.id === x.id)
    const label = opLabel(ops.find((o) => o.id === x.id))
    return { id: x.id, type: x.type, ...(label ? { label } : {}), dependsOn: x.dependsOn, status: r?.status ?? 'planned', ...(r?.error ? { error: r.error } : {}) }
  })
  const base = { ...none, planHash: ref.hash, planVersion: ref.version, actions }
  if (ref.hash !== a.planHash) return { ...base, phase: 'superseded', response: 'The plan changed after this version was shown. Nothing in this version was applied.' }
  const waiting = st.next.includes('await_approval')
  if (waiting || st.next.length) {
    // a worker that is applying the plan holds its lease; a lease nobody holds on a started plan means the worker went away
    if (isLeaseStore(d.checkpointer)) {
      const probe = `probe_${crypto.randomUUID()}`
      if (!(await d.checkpointer.claim(key, probe, 5, a.workspaceId))) return { ...base, phase: 'applying' }
      await d.checkpointer.release(key, probe).catch(() => undefined)
    }
    if (!waiting) return { ...base, phase: 'interrupted', response: 'Applying this plan was interrupted. What was finished is saved. Approve it again to continue where it stopped: nothing is done twice.' }
    if (Date.parse(ref.expiresAt) < Date.now()) return { ...base, phase: 'expired', response: 'This approval expired. Nothing was changed. Ask again to get a fresh plan.' }
    return { ...base, phase: 'awaiting_approval' }
  }
  const lifecycle = st.values.lifecycle as string
  if (lifecycle === 'cancelled') return { ...base, phase: 'cancelled', response: String(st.values.response || 'Cancelled. Nothing was changed.') }
  if (lifecycle === 'applying') return { ...base, phase: 'applying' }
  if (!results.length) return { ...base, phase: 'blocked', response: String(st.values.response || 'This plan was not applied. Nothing was changed.') }
  // finished: the saved workspace is read back again, so the answer is what is there now and not what the run once said
  const report = await verifyBuild(d.repo, a.workspaceId, ops, results).catch(() => undefined)
  const done = results.filter((r) => r.status === 'done').length
  const gaps = report ? report.counts.missing + report.counts.failed : results.length - done
  const phase = lifecycle === 'applied' && !gaps ? 'applied' : lifecycle === 'blocked' && !done ? 'blocked' : 'failed'
  const head = phase === 'applied' ? `Applied ${done} change${done === 1 ? '' : 's'}${report ? ' and confirmed each by reading it back' : ''}. Nothing is published or sent.` : `${done ? 'Partly applied' : 'Not applied'} (${done} of ${results.length} done). Nothing is published.`
  return { ...base, phase, response: [head, ...(report ? [reportText(report)] : [])].join('\n\n'), ...(report ? { report } : {}) }
}
