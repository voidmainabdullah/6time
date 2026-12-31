/** One lifecycle for every runtime. A turn, an intake delivery, an agent run, a graph run, a schedule tick and a saga are all Executions. */
export const EXEC_KINDS = ['turn', 'intake', 'agent', 'graph', 'schedule', 'saga'] as const
export type ExecKind = (typeof EXEC_KINDS)[number]
export const EXEC_STATES = ['queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled', 'timed_out'] as const
export type ExecState = (typeof EXEC_STATES)[number]
export const TERMINAL: readonly ExecState[] = ['succeeded', 'failed', 'cancelled', 'timed_out']

export interface Execution {
  id: string; workspace_id: string; kind: ExecKind; ref_id: string; parent_id: string | null
  state: ExecState; requested: 'none' | 'pause' | 'cancel'
  attempts: number; max_attempts: number
  deadline_at: string | null; lease_until: string | null
  checkpoint: unknown; error: string | null; seq: number
  created_at: string; updated_at: string; finished_at: string | null
}
export interface JournalEntry { execution_id: string; seq: number; type: string; detail: unknown; at: string }

/** which transitions exist; the store applies them as compare-and-set */
export const EXEC_TRANSITIONS: Record<ExecState, readonly ExecState[]> = {
  queued: ['running', 'cancelled', 'paused', 'timed_out'],
  running: ['succeeded', 'failed', 'queued', 'paused', 'cancelled', 'timed_out'],
  paused: ['queued', 'cancelled'],
  succeeded: [], failed: [], cancelled: [], timed_out: [],
}
export const canMove = (from: ExecState, to: ExecState) => EXEC_TRANSITIONS[from].includes(to)

/** default global deadlines by kind (seconds): nothing runs forever */
export const DEADLINE_S: Record<ExecKind, number> = { turn: 300, intake: 600, agent: 900, graph: 3600, schedule: 900, saga: 14_400 }
export const LEASE_S = 120

/** event types in the journal */
export const EV = { begin: 'begin', start: 'start', checkpoint: 'checkpoint', step: 'step', stepFailed: 'step.failed', compensated: 'step.compensated', retry: 'retry', replan: 'replan', pause: 'pause', resume: 'resume', cancel: 'cancel', succeeded: 'succeeded', failed: 'failed', timedOut: 'timed_out', recovered: 'recovered' } as const
