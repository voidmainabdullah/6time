import type { AgentState } from './contracts'

/**
 * The lifecycle state machine. Every change of state goes through `canTransition`, and the store applies it as a compare-and-set
 * (only if the agent is still in the `from` state), so two workers cannot both wake the same agent.
 *   created -> idle -> waking -> running -> idle -> sleeping -> waking ...
 *   running/waking may fail; failed may be restarted (counted) or quarantined; stopped and quarantined only a person can leave.
 */
export const TRANSITIONS: Record<AgentState, readonly AgentState[]> = {
  created: ['idle', 'stopped'],
  idle: ['waking', 'sleeping', 'stopped'],
  sleeping: ['waking', 'stopped'],
  waking: ['running', 'failed', 'stopped'],
  running: ['idle', 'failed', 'stopped'],
  failed: ['waking', 'quarantined', 'stopped'],
  quarantined: ['idle', 'stopped'], // a person releases it
  stopped: ['idle'], // a person starts it again
}
export const canTransition = (from: AgentState, to: AgentState) => TRANSITIONS[from].includes(to)
/** states in which the agent should be heartbeating */
export const ACTIVE_STATES: readonly AgentState[] = ['idle', 'waking', 'running']
