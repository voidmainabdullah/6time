import type { Agent } from './contracts'
import type { Health } from './health'
import type { Decision } from './supervisor'

/** What the Agents page shows, kept out of the component so it is testable. */
export const HEALTH_COLOR: Record<Health, string> = { healthy: '#34a853', degraded: '#f9ab00', stale: '#f9ab00', dead: '#ea4335', inactive: '#9aa0a6' }
export const STATE_LABEL: Record<Agent['state'], string> = { created: 'Created', idle: 'Idle', waking: 'Waking', running: 'Running', sleeping: 'Sleeping', stopped: 'Stopped', failed: 'Failed', quarantined: 'Quarantined' }

/** capabilities a person may give an agent from the page: reads and plans only (an agent can never write anyway) */
export const GRANTABLE = [
  { id: 'studio.propose', label: 'Plan changes and answer questions' },
  { id: 'specialist.run', label: 'Run analytics, report or verify' },
  { id: 'specialist.list', label: 'List the specialists' },
  { id: 'mcp.tools', label: 'List external tools' },
] as const

export const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)

export interface StatusView {
  agent: Agent
  health: { health: Health; reasons: string[]; heartbeatAgeS: number | null }
  next: Decision & { health: Health }
  counts: { queued: number; running: number; runsLastHour: number; failuresLastHour: number; deadLetters: number }
  history: { id: string; status: string; started_at: string; finished_at: string | null; capability: string | null; turn_id: string | null; error: string | null }[]
}

export const heartbeatText = (s: number | null) => (s === null ? 'no heartbeat yet' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`)
/** what the person can do next from this state */
export const actionsFor = (state: Agent['state']): ('stop' | 'start')[] => (state === 'stopped' || state === 'quarantined' ? ['start'] : ['stop'])
/** the supervisor's next step, in words */
export const nextText = (d: Decision) => ({ none: d.why, wake: `Will wake: ${d.why}`, sleep: `Will sleep: ${d.why}`, restart: `Will restart: ${d.why}`, fail: `Will mark failed: ${d.why}`, quarantine: `Will quarantine: ${d.why}` }[d.do])
