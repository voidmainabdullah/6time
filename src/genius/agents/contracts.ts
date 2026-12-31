import { z } from 'zod'

/** Independent agent identities. An agent is a named, owned, bounded actor: it has its own id, inbox, allow-list, limits and history. */
export const AGENT_STATES = ['created', 'idle', 'waking', 'running', 'sleeping', 'stopped', 'failed', 'quarantined'] as const
export type AgentState = (typeof AGENT_STATES)[number]

export interface AgentLimits { max_concurrent: number; max_turns_per_hour: number; max_restarts: number; idle_sleep_seconds: number }
export interface Agent extends AgentLimits {
  id: string; workspace_id: string; owner_user_id: string; name: string; role: string
  /** capability ids this agent may call; the gate refuses anything else */
  allow: string[]
  state: AgentState
  restarts: number
  last_heartbeat_at: string | null
  last_state_at: string
  last_error: string | null
}
export const DEFAULT_LIMITS: AgentLimits = { max_concurrent: 1, max_turns_per_hour: 60, max_restarts: 3, idle_sleep_seconds: 300 }

export const AgentId = z.string().regex(/^[a-z0-9_-]{3,40}$/)
export const NewAgent = z.object({
  id: AgentId, name: z.string().trim().min(1).max(80), role: z.string().trim().max(400).default(''),
  allow: z.array(z.string().regex(/^[a-z]+\.[A-Za-z]+$/)).min(1).max(20),
  limits: z.object({ max_concurrent: z.number().int().min(1).max(5), max_turns_per_hour: z.number().int().min(1).max(1000), max_restarts: z.number().int().min(0).max(10), idle_sleep_seconds: z.number().int().min(30).max(86_400) }).partial().default({}),
}).strict()
export type NewAgent = z.infer<typeof NewAgent>

export type MessageKind = 'task' | 'message' | 'result'
export interface AgentMessage { id: string; agent_id: string; workspace_id: string; sender: string; thread_id: string; kind: MessageKind; payload: unknown; status: 'queued' | 'leased' | 'retry' | 'done' | 'dead'; attempts: number; last_error?: string | null }
export interface AgentRun { id: string; agent_id: string; message_id: string | null; turn_id: string | null; capability: string | null; status: 'running' | 'done' | 'failed'; started_at: string; finished_at: string | null; error: string | null }

/** what the supervisor decides on, in one read */
export interface Snapshot { agent: Agent; queued: number; oldest_queued_s: number; running: number; runs_last_hour: number; failures_last_hour: number; dead_letters: number }

export const SendBody = z.object({ thread: z.string().max(80).default(''), kind: z.enum(['task', 'message', 'result']).default('task'), payload: z.unknown(), key: z.string().min(1).max(120) }).strict()
export const principalIdOf = (agentId: string) => `agent:${agentId}`
