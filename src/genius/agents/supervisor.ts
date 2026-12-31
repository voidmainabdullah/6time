import type { Snapshot } from './contracts'
import { evaluateHealth, type Health } from './health'

/**
 * The supervisor: a pure decision over one snapshot, so it is testable without a database. It never acts itself; the runtime applies
 * the decision through compare-and-set transitions. Resource management: a per-hour turn budget, a concurrency cap, a restart
 * budget with backoff, and quarantine when the budget is spent.
 */
export type Decision =
  | { do: 'none'; why: string }
  | { do: 'wake'; why: string; batch: number }
  | { do: 'sleep'; why: string }
  | { do: 'restart'; why: string }
  | { do: 'fail'; why: string }
  | { do: 'quarantine'; why: string }

export const restartBackoffS = (restarts: number) => Math.min(30 * 2 ** restarts, 1800)

export function decide(s: Snapshot, now: number): Decision & { health: Health } {
  const a = s.agent
  const { health } = evaluateHealth(s, now)
  const out = (d: Decision) => ({ ...d, health })
  if (a.state === 'stopped' || a.state === 'quarantined') return out({ do: 'none', why: `${a.state}: only a person can start it again` })

  const sinceStateS = Math.floor((now - Date.parse(a.last_state_at)) / 1000)
  if (a.state === 'failed') {
    if (a.restarts >= a.max_restarts) return out({ do: 'quarantine', why: `restart budget spent (${a.restarts}/${a.max_restarts})` })
    return sinceStateS >= restartBackoffS(a.restarts) ? out({ do: 'restart', why: `restart ${a.restarts + 1} of ${a.max_restarts}` }) : out({ do: 'none', why: `backing off ${restartBackoffS(a.restarts) - sinceStateS}s before restart` })
  }
  // a worker that vanished: its agent never reports again
  if ((a.state === 'running' || a.state === 'waking') && health === 'dead') return out({ do: 'fail', why: 'heartbeat lost while working' })

  const budgetLeft = Math.max(0, a.max_turns_per_hour - s.runs_last_hour)
  const slots = Math.max(0, a.max_concurrent - s.running)
  const batch = Math.min(budgetLeft, slots, s.queued)
  if (s.queued > 0 && (a.state === 'idle' || a.state === 'sleeping' || a.state === 'created')) {
    if (budgetLeft === 0) return out({ do: 'none', why: `hourly turn budget spent (${a.max_turns_per_hour}); ${s.queued} message(s) wait` })
    if (a.state === 'created') return out({ do: 'none', why: 'created: not started yet' })
    return out({ do: 'wake', why: `${s.queued} message(s) waiting`, batch: Math.max(1, batch) })
  }
  if (a.state === 'idle' && s.queued === 0 && sinceStateS >= a.idle_sleep_seconds) return out({ do: 'sleep', why: `idle for ${sinceStateS}s` })
  return out({ do: 'none', why: 'nothing to do' })
}
