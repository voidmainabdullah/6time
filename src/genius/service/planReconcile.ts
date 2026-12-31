import { ApiFailure } from '#/lib/api'
import type { PlanStatus } from './serverExec'

/**
 * What a card shows once the server has said what became of its plan. Used after a lost answer, by other tabs and after a reload, so
 * every surface ends on the same persisted state and nobody is asked to approve something that already ran.
 */
export interface RunPatch { lifecycle: string; response?: string; actions?: PlanStatus['actions']; report?: PlanStatus['report'] }

export function patchFor(s: PlanStatus): RunPatch {
  const seen = { ...(s.actions.length ? { actions: s.actions } : {}), ...(s.report ? { report: s.report } : {}) }
  switch (s.phase) {
    case 'awaiting_approval': return { lifecycle: 'awaiting_approval' }
    case 'applying': return { lifecycle: 'applying', response: 'The server is applying this plan. Nothing is published.' }
    // approving again continues the same run; steps that are done are not repeated
    case 'interrupted': return { lifecycle: 'awaiting_approval', response: s.response }
    case 'expired': case 'superseded': return { lifecycle: 'cancelled', response: s.response }
    case 'not_found': return { lifecycle: 'cancelled', response: 'This plan is no longer waiting on the server. Ask again to get a fresh one.' }
    default: return { lifecycle: s.phase, response: s.response, ...seen }
  }
}

const UNCERTAIN = new Set(['approval_already_used', 'approval_in_progress', 'turn_in_progress', 'approval_expired', 'plan_changed', 'approval_not_found', 'run_finished'])
/** a failed approval call that does not say whether the plan ran, or says someone else already decided it: the server's record settles it */
export function needsServerState(e: unknown): boolean {
  if (!(e instanceof ApiFailure)) return true
  return e.status === 0 || e.status >= 500 || UNCERTAIN.has(e.code)
}

type News = { ws: string; threadId: string }
let channel: BroadcastChannel | null | undefined
const line = () => (channel === undefined ? (channel = typeof BroadcastChannel === 'undefined' || typeof document === 'undefined' ? null : new BroadcastChannel('zedue-genius-plans')) : channel)
/** tells the person's other tabs that a plan was decided; they read its state from the server themselves */
export const announcePlan = (ws: string, threadId: string) => { try { line()?.postMessage({ ws, threadId } satisfies News) } catch { /* the other tabs catch up when they are looked at */ } }
export const onPlanNews = (f: (n: News) => void) => { const c = line(); if (c) c.onmessage = (e: MessageEvent) => { const n = e.data as Partial<News> | null; if (n && typeof n.ws === 'string' && typeof n.threadId === 'string') f(n as News) } }
