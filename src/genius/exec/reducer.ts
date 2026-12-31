import { EV, canMove, type ExecState, type Execution, type JournalEntry } from './contracts'

/**
 * Cross-runtime event replay: the journal is append-only, so the state of ANY execution can be re-derived by folding its events.
 * `verifyJournal` compares that with the stored row and names every disagreement; a clean result is what makes the journal trustworthy.
 */
export interface Derived { state: ExecState | 'unknown'; attempts: number; steps: { done: string[]; failed: string[]; compensated: string[] }; lastSeq: number; gaps: number[]; illegal: string[] }

const STATE_OF: Record<string, ExecState | undefined> = { [EV.start]: 'running', [EV.succeeded]: 'succeeded', [EV.failed]: 'failed', [EV.timedOut]: 'timed_out', [EV.cancel]: 'cancelled', [EV.pause]: 'paused', [EV.resume]: 'queued', [EV.recovered]: 'queued', [EV.retry]: 'queued', yield: 'queued' }

export function replay(events: JournalEntry[]): Derived {
  const d: Derived = { state: 'unknown', attempts: 0, steps: { done: [], failed: [], compensated: [] }, lastSeq: 0, gaps: [], illegal: [] }
  let state: ExecState = 'queued'
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (e.seq !== d.lastSeq + 1) for (let s = d.lastSeq + 1; s < e.seq; s++) d.gaps.push(s)
    d.lastSeq = e.seq
    const to = STATE_OF[e.type]
    if (e.type === EV.begin) { d.state = 'queued'; state = 'queued'; continue }
    if (to) {
      if (!canMove(state, to)) d.illegal.push(`seq ${e.seq}: ${state} -> ${to} (${e.type})`)
      state = to; d.state = to
      if (to === 'running') d.attempts++
      if (e.type === 'yield') d.attempts = Math.max(0, d.attempts - 1) // a time slice does not spend an attempt
    }
    const step = (e.detail as { step?: string } | null)?.step
    if (step && e.type === EV.step) d.steps.done.push(step)
    if (step && e.type === EV.stepFailed) d.steps.failed.push(step)
    if (step && e.type === EV.compensated) d.steps.compensated.push(step)
  }
  return d
}

export function verifyJournal(x: Execution, events: JournalEntry[]): string[] {
  const d = replay(events)
  const out: string[] = []
  if (d.gaps.length) out.push(`missing journal entries: ${d.gaps.join(', ')}`)
  out.push(...d.illegal)
  if (d.state !== 'unknown' && d.state !== x.state) out.push(`journal says ${d.state}, row says ${x.state}`)
  if (d.attempts !== x.attempts) out.push(`journal counts ${d.attempts} attempt(s), row says ${x.attempts}`)
  if (d.lastSeq !== x.seq) out.push(`journal ends at ${d.lastSeq}, row says ${x.seq}`)
  return out
}
