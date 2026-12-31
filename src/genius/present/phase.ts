/**
 * The one reading of "where is this work now". Every card and status line asks here, and it only looks at states the server (or the
 * read-back) reported, so nothing can be called finished while it is waiting, running or not yet on the screen.
 */
export const PHASES = ['connecting', 'understanding', 'writing', 'checking', 'planning', 'awaiting_clarification', 'awaiting_approval', 'executing', 'verifying', 'synchronizing', 'completed', 'partial', 'blocked', 'cancelled', 'failed'] as const
export type Phase = (typeof PHASES)[number]
export const PHASE_LABEL: Record<Phase, string> = {
  connecting: 'Connecting', understanding: 'Understanding', writing: 'Writing', checking: 'Checking workspace', planning: 'Planning', awaiting_clarification: 'Awaiting clarification', awaiting_approval: 'Awaiting approval',
  executing: 'Executing', verifying: 'Verifying', synchronizing: 'Synchronizing', completed: 'Completed', partial: 'Partially completed', blocked: 'Blocked', cancelled: 'Cancelled', failed: 'Failed',
}
export const FINISHED: ReadonlySet<Phase> = new Set(['completed', 'partial', 'blocked', 'cancelled', 'failed'])

/** a plan the server runs: its lifecycle, what each step reported, and whether this page shows the result yet */
export function runPhase(r: { lifecycle: string; actions: { status: string }[]; sync?: 'running' | 'done' | 'failed'; unverified?: boolean }): Phase {
  switch (r.lifecycle) {
    case 'needs_input': return 'awaiting_clarification'
    case 'planned': case 'draft_prepared': return 'planning'
    case 'awaiting_approval': return 'awaiting_approval'
    case 'applying': return r.actions.length > 0 && r.actions.every((a) => a.status === 'done') ? 'verifying' : 'executing'
    case 'applied': case 'published': return r.sync === 'running' ? 'synchronizing' : r.unverified ? 'partial' : 'completed'
    case 'cancelled': return 'cancelled'
    case 'blocked': return r.actions.some((a) => a.status === 'done') ? 'partial' : 'blocked'
    default: return r.actions.some((a) => a.status === 'done') ? 'partial' : 'failed'
  }
}

/** a draft confirmed on its own card (a record, a pasted list, a calculation, an instruction): what was read back decides, not the click */
export type DraftOutcome = 'SUCCESS' | 'PARTIAL_SUCCESS' | 'FAILURE'
export function draftPhase(d: { status: string; outcome?: DraftOutcome; results?: { ok: boolean; verified: boolean }[]; stuck?: boolean }, busy = false): Phase {
  if (d.status === 'draft') return busy ? 'executing' : d.stuck ? 'blocked' : 'awaiting_approval'
  if (d.results) {
    const good = d.results.filter((r) => r.ok && r.verified).length
    return good === d.results.length ? 'completed' : d.results.some((r) => r.ok) ? 'partial' : 'failed'
  }
  return d.outcome === 'FAILURE' ? 'failed' : d.outcome === 'PARTIAL_SUCCESS' ? 'partial' : 'completed'
}

const STEP_PHASE: Record<string, Phase> = { intake: 'connecting', reconnect: 'connecting', respond: 'writing', classify: 'understanding', handle: 'understanding', gate: 'checking', context: 'checking', find: 'checking', analyze: 'checking', execute: 'executing', apply: 'executing', verify: 'verifying', approval: 'awaiting_approval' }
/** one turn of the conversation: the step that is running, or how the turn ended. A turn that made a plan has not done the work yet */
export function turnPhase(t: { running: boolean; steps: { id: string; status: string }[]; outcome?: string; result?: string }): Phase {
  if (t.running) return STEP_PHASE[t.steps.filter((s) => s.status === 'running').at(-1)?.id ?? 'intake'] ?? 'planning'
  if (t.outcome === 'waiting') return 'awaiting_clarification'
  if (t.outcome === 'failed' || t.outcome === 'cancelled') return t.outcome
  return t.result === 'draft' ? 'awaiting_approval' : 'completed'
}

/** the colour a phase is shown in: green only when it is finished, checked and on the screen */
export const phaseTone = (p: Phase): 'good' | 'bad' | 'warn' | 'plain' => (p === 'completed' ? 'good' : p === 'failed' ? 'bad' : p === 'partial' || p === 'blocked' ? 'warn' : 'plain')

/** a signed change to records or an outside service */
export function approvalPhase(a: { state: string; sync?: 'running' | 'done' | 'failed'; unsure?: boolean; tally?: { verified: number; approved: number } }): Phase {
  switch (a.state) {
    case 'waiting': return 'awaiting_approval'
    case 'running': return 'executing'
    case 'applied': return a.sync === 'running' ? 'synchronizing' : 'completed'
    case 'cancelled': return 'cancelled'
    case 'expired': return 'blocked'
    default: return a.unsure || (a.tally && a.tally.verified > 0) ? 'partial' : 'failed'
  }
}
