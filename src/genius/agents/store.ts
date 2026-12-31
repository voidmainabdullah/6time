import type { RpcLike } from '#/server/execution/grants'
import { DEFAULT_LIMITS, type Agent, type AgentLimits, type AgentMessage, type AgentRun, type AgentState, type MessageKind, type Snapshot } from './contracts'
import { canTransition } from './lifecycle'

export interface AgentStore {
  create(a: { id: string; workspaceId: string; ownerUserId: string; name: string; role: string; allow: string[]; limits: Partial<AgentLimits> }): Promise<Agent | null>
  get(id: string): Promise<Agent | null>
  list(workspaceId: string): Promise<Agent[]>
  send(agentId: string, m: { sender: string; thread: string; kind: MessageKind; payload: unknown; key: string }): Promise<{ queued: boolean; id?: string; duplicate?: boolean; reason?: string }>
  receive(agentId: string, limit: number): Promise<AgentMessage[]>
  ack(messageId: string, ok: boolean, error: string | null): Promise<AgentMessage['status'] | null>
  beat(agentId: string): Promise<void>
  /** compare-and-set: moves only when the agent is still in `from` */
  setState(agentId: string, from: AgentState, to: AgentState, error?: string | null): Promise<boolean>
  runStart(agentId: string, messageId: string, turnId: string | null, capability: string | null): Promise<string>
  runFinish(runId: string, ok: boolean, error: string | null, meta?: { turnId?: string; capability?: string }): Promise<void>
  history(agentId: string, limit: number): Promise<AgentRun[]>
  snapshots(workspaceId: string | null): Promise<Snapshot[]>
}

const iso = (t: number) => new Date(t).toISOString()
const MAX_ATTEMPTS = 5

export class MemoryAgents implements AgentStore {
  readonly agents = new Map<string, Agent>()
  readonly messages: (AgentMessage & { due: number; lease?: number; at: number; key: string })[] = []
  readonly runs: AgentRun[] = []
  constructor(private readonly now: () => number = Date.now) {}
  async create(a: Parameters<AgentStore['create']>[0]) {
    if (this.agents.has(a.id)) return null
    const x: Agent = { ...DEFAULT_LIMITS, ...a.limits, id: a.id, workspace_id: a.workspaceId, owner_user_id: a.ownerUserId, name: a.name, role: a.role, allow: a.allow, state: 'idle', restarts: 0, last_heartbeat_at: iso(this.now()), last_state_at: iso(this.now()), last_error: null }
    this.agents.set(a.id, x)
    return { ...x }
  }
  async get(id: string) { const a = this.agents.get(id); return a ? { ...a } : null }
  async list(ws: string) { return [...this.agents.values()].filter((a) => a.workspace_id === ws).map((a) => ({ ...a })) }
  async send(agentId: string, m: { sender: string; thread: string; kind: MessageKind; payload: unknown; key: string }) {
    const a = this.agents.get(agentId)
    if (!a) return { queued: false, reason: 'no_such_agent' }
    if (a.state === 'stopped' || a.state === 'quarantined') return { queued: false, reason: a.state }
    const dup = this.messages.find((x) => x.agent_id === agentId && x.key === m.key)
    if (dup) return { queued: false, duplicate: true, id: dup.id }
    const id = `m${this.messages.length + 1}`
    this.messages.push({ id, agent_id: agentId, workspace_id: a.workspace_id, sender: m.sender, thread_id: m.thread, kind: m.kind, payload: m.payload, status: 'queued', attempts: 0, due: this.now(), at: this.now(), key: m.key })
    return { queued: true, id }
  }
  async receive(agentId: string, limit: number) {
    const t = this.now()
    const got = this.messages.filter((m) => m.agent_id === agentId && ((['queued', 'retry'].includes(m.status) && m.due <= t) || (m.status === 'leased' && (m.lease ?? 0) < t))).slice(0, Math.max(1, Math.min(limit, 10)))
    for (const m of got) { m.status = 'leased'; m.attempts++; m.lease = t + 120_000 }
    return got.map((m) => ({ ...m }))
  }
  async ack(id: string, ok: boolean, error: string | null) {
    const m = this.messages.find((x) => x.id === id)
    if (!m) return null
    m.status = ok ? 'done' : m.attempts >= MAX_ATTEMPTS ? 'dead' : 'retry'
    m.last_error = error
    if (m.status === 'retry') m.due = this.now() + 2 ** m.attempts * 60_000
    return m.status
  }
  async beat(id: string) { const a = this.agents.get(id); if (a) a.last_heartbeat_at = iso(this.now()) }
  async setState(id: string, from: AgentState, to: AgentState, error?: string | null) {
    const a = this.agents.get(id)
    if (!a || a.state !== from || !canTransition(from, to)) return false
    if (from === 'failed' && to === 'waking') a.restarts++
    a.state = to; a.last_state_at = iso(this.now())
    if (error) a.last_error = error
    if (to === 'waking' || to === 'running' || to === 'idle') a.last_heartbeat_at = iso(this.now())
    return true
  }
  async runStart(agentId: string, messageId: string, turnId: string | null, capability: string | null) {
    const id = `r${this.runs.length + 1}`
    this.runs.unshift({ id, agent_id: agentId, message_id: messageId, turn_id: turnId, capability, status: 'running', started_at: iso(this.now()), finished_at: null, error: null })
    return id
  }
  async runFinish(id: string, ok: boolean, error: string | null, meta?: { turnId?: string; capability?: string }) {
    const r = this.runs.find((x) => x.id === id)
    if (r) { r.status = ok ? 'done' : 'failed'; r.finished_at = iso(this.now()); r.error = error; r.turn_id = meta?.turnId ?? r.turn_id; r.capability = meta?.capability ?? r.capability }
  }
  async history(agentId: string, limit: number) { return this.runs.filter((r) => r.agent_id === agentId).slice(0, limit) }
  async snapshots(ws: string | null) {
    const t = this.now()
    return [...this.agents.values()].filter((a) => ws === null || a.workspace_id === ws).map((a): Snapshot => {
      const due = this.messages.filter((m) => m.agent_id === a.id && ((['queued', 'retry'].includes(m.status) && m.due <= t) || (m.status === 'leased' && (m.lease ?? 0) < t)))
      const mine = this.runs.filter((r) => r.agent_id === a.id)
      const hour = mine.filter((r) => t - Date.parse(r.started_at) < 3_600_000)
      const waiting = this.messages.filter((m) => m.agent_id === a.id && ['queued', 'retry'].includes(m.status))
      return { agent: { ...a }, queued: due.length, oldest_queued_s: waiting.length ? Math.floor((t - Math.min(...waiting.map((m) => m.at))) / 1000) : 0, running: mine.filter((r) => r.status === 'running' && t - Date.parse(r.started_at) < 300_000).length, runs_last_hour: hour.length, failures_last_hour: hour.filter((r) => r.status === 'failed').length, dead_letters: this.messages.filter((m) => m.agent_id === a.id && m.status === 'dead').length }
    })
  }
}

export class RpcAgents implements AgentStore {
  constructor(private readonly db: RpcLike) {}
  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc(fn, args)
    if (error) throw new Error('agent store unavailable')
    return data as T
  }
  async create(a: Parameters<AgentStore['create']>[0]) {
    const r = await this.rpc<{ created: boolean; agent?: Agent }>('zedue_agent_create', { p_id: a.id, p_ws: a.workspaceId, p_owner: a.ownerUserId, p_name: a.name, p_role: a.role, p_allow: a.allow, p_limits: a.limits })
    return r.created ? r.agent ?? null : null
  }
  get(id: string) { return this.rpc<Agent | null>('zedue_agent_get', { p_id: id }) }
  list(ws: string) { return this.rpc<Agent[]>('zedue_agent_list', { p_ws: ws }) }
  send(agentId: string, m: { sender: string; thread: string; kind: MessageKind; payload: unknown; key: string }) { return this.rpc<{ queued: boolean; id?: string; duplicate?: boolean; reason?: string }>('zedue_agent_send', { p_agent: agentId, p_sender: m.sender, p_thread: m.thread, p_kind: m.kind, p_payload: m.payload, p_key: m.key }) }
  async receive(agentId: string, limit: number) { return (await this.rpc<AgentMessage[] | null>('zedue_agent_receive', { p_agent: agentId, p_limit: limit })) ?? [] }
  ack(id: string, ok: boolean, error: string | null) { return this.rpc<AgentMessage['status'] | null>('zedue_agent_ack', { p_msg: id, p_ok: ok, p_error: error }) }
  async beat(id: string) { await this.rpc('zedue_agent_beat', { p_agent: id }) }
  async setState(id: string, from: AgentState, to: AgentState, error?: string | null) {
    if (!canTransition(from, to)) return false
    return (await this.rpc<boolean | null>('zedue_agent_set_state', { p_agent: id, p_from: from, p_to: to, p_error: error ?? null })) === true
  }
  runStart(agentId: string, messageId: string, turnId: string | null, capability: string | null) { return this.rpc<string>('zedue_agent_run_start', { p_agent: agentId, p_msg: messageId, p_turn: turnId, p_cap: capability }) }
  async runFinish(id: string, ok: boolean, error: string | null, meta?: { turnId?: string; capability?: string }) { await this.rpc('zedue_agent_run_finish', { p_run: id, p_ok: ok, p_error: error, p_turn: meta?.turnId ?? null, p_cap: meta?.capability ?? null }) }
  history(agentId: string, limit: number) { return this.rpc<AgentRun[]>('zedue_agent_history', { p_agent: agentId, p_limit: limit }) }
  snapshots(ws: string | null) { return this.rpc<Snapshot[]>('zedue_agent_snapshots', { p_ws: ws }) }
}
