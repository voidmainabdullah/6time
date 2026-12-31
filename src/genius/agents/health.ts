import type { Snapshot } from './contracts'
import { ACTIVE_STATES } from './lifecycle'

/** Heartbeat and health. An active agent beats every HEARTBEAT_S; missing beats make it stale, then dead. */
export const HEARTBEAT_S = 30
export const STALE_AFTER_S = 3 * HEARTBEAT_S
export const DEAD_AFTER_S = 10 * HEARTBEAT_S
/** mail that sits unread this long, while the agent is healthy, is a backlog */
export const BACKLOG_AFTER_S = 600

export type Health = 'healthy' | 'degraded' | 'stale' | 'dead' | 'inactive'
export interface HealthReport { health: Health; reasons: string[]; heartbeatAgeS: number | null }

export function evaluateHealth(s: Snapshot, now: number): HealthReport {
  const a = s.agent
  const reasons: string[] = []
  if (!ACTIVE_STATES.includes(a.state)) return { health: 'inactive', reasons: [`state is ${a.state}`], heartbeatAgeS: null }
  const age = a.last_heartbeat_at ? Math.max(0, Math.floor((now - Date.parse(a.last_heartbeat_at)) / 1000)) : null
  // an idle agent is only beaten by the supervisor tick, so it is judged against the tick interval, not the busy one
  const dead = age === null || age > DEAD_AFTER_S, stale = age !== null && age > STALE_AFTER_S
  if (dead) return { health: 'dead', reasons: [age === null ? 'never sent a heartbeat' : `no heartbeat for ${age}s`], heartbeatAgeS: age }
  if (stale) return { health: 'stale', reasons: [`no heartbeat for ${age}s`], heartbeatAgeS: age }
  if (s.failures_last_hour >= 3) reasons.push(`${s.failures_last_hour} failed runs in the last hour`)
  if (s.dead_letters > 0) reasons.push(`${s.dead_letters} undeliverable message(s)`)
  if (s.oldest_queued_s > BACKLOG_AFTER_S) reasons.push(`oldest message has waited ${Math.round(s.oldest_queued_s / 60)} min`)
  return { health: reasons.length ? 'degraded' : 'healthy', reasons, heartbeatAgeS: age }
}
