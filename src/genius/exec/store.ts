import type { RpcLike } from '#/server/execution/grants'
import { LEASE_S, canMove, type ExecKind, type ExecState, type Execution, type JournalEntry } from './contracts'

export interface BeginInput { workspaceId: string; kind: ExecKind; ref: string; parentId?: string | null; deadlineS?: number | null; maxAttempts?: number }
export interface SweepResult { timed_out: string[]; recovered: string[]; failed: string[] }

export interface ExecStore {
  /** begin or resume: the same (kind, ref) is the same execution */
  begin(i: BeginInput): Promise<{ created: boolean; execution: Execution }>
  get(id: string): Promise<Execution | null>
  event(id: string, type: string, detail?: unknown): Promise<number | null>
  /** compare-and-set; entering `running` counts an attempt and takes a lease */
  move(id: string, from: ExecState[], to: ExecState, error?: string | null): Promise<boolean>
  checkpoint(id: string, data: unknown): Promise<boolean>
  request(id: string, what: 'pause' | 'cancel'): Promise<string | null>
  events(id: string, afterSeq?: number, limit?: number): Promise<JournalEntry[]>
  /** extend the lease without a journal entry (a long step heartbeats this way) */
  touch(id: string): Promise<boolean>
  /** a time slice ended: back to queued without spending an attempt */
  yield(id: string): Promise<boolean>
  sweep(): Promise<SweepResult>
  resumable(kind: ExecKind | null, limit: number): Promise<Execution[]>
  list(workspaceId: string, limit: number): Promise<Execution[]>
}

const iso = (t: number) => new Date(t).toISOString()

export class MemoryExecs implements ExecStore {
  readonly rows = new Map<string, Execution>()
  readonly journal = new Map<string, JournalEntry[]>()
  constructor(private readonly now: () => number = Date.now) {}
  private find(kind: string, ref: string) { return [...this.rows.values()].find((r) => r.kind === kind && r.ref_id === ref) }
  async begin(i: BeginInput) {
    const hit = this.find(i.kind, i.ref)
    if (hit) return { created: false, execution: { ...hit } }
    const t = this.now()
    const e: Execution = { id: `x${this.rows.size + 1}`, workspace_id: i.workspaceId, kind: i.kind, ref_id: i.ref, parent_id: i.parentId ?? null, state: 'queued', requested: 'none', attempts: 0, max_attempts: i.maxAttempts ?? 3, deadline_at: i.deadlineS ? iso(t + i.deadlineS * 1000) : null, lease_until: null, checkpoint: null, error: null, seq: 0, created_at: iso(t), updated_at: iso(t), finished_at: null }
    this.rows.set(e.id, e); this.journal.set(e.id, [])
    await this.event(e.id, 'begin', { kind: i.kind, ref: i.ref })
    return { created: true, execution: { ...this.rows.get(e.id)! } }
  }
  async get(id: string) { const e = this.rows.get(id); return e ? { ...e } : null }
  async event(id: string, type: string, detail?: unknown) {
    const e = this.rows.get(id)
    if (!e) return null
    e.seq++; e.updated_at = iso(this.now())
    if (e.state === 'running') e.lease_until = iso(this.now() + LEASE_S * 1000)
    this.journal.get(id)!.push({ execution_id: id, seq: e.seq, type, detail: detail ?? null, at: iso(this.now()) })
    return e.seq
  }
  async move(id: string, from: ExecState[], to: ExecState, error?: string | null) {
    const e = this.rows.get(id)
    if (!e || !from.includes(e.state) || !canMove(e.state, to)) return false
    e.state = to; e.updated_at = iso(this.now())
    if (error) e.error = error.slice(0, 500)
    if (to === 'running') { e.attempts++; e.lease_until = iso(this.now() + LEASE_S * 1000) } else e.lease_until = null
    if (to !== 'queued' && to !== 'running') e.requested = 'none'
    e.finished_at = ['succeeded', 'failed', 'cancelled', 'timed_out'].includes(to) ? iso(this.now()) : null
    return true
  }
  async checkpoint(id: string, data: unknown) {
    const e = this.rows.get(id)
    if (!e || !['running', 'paused'].includes(e.state)) return false
    e.checkpoint = structuredClone(data); e.updated_at = iso(this.now())
    return true
  }
  async request(id: string, what: 'pause' | 'cancel') {
    const e = this.rows.get(id)
    if (!e) return null
    if (e.state === 'queued' || e.state === 'paused') { e.state = what === 'cancel' ? 'cancelled' : 'paused'; e.requested = 'none'; e.lease_until = null; if (what === 'cancel') e.finished_at = iso(this.now()); return e.state }
    if (e.state === 'running') { e.requested = what; return 'requested' }
    return e.state
  }
  async events(id: string, afterSeq = 0, limit = 200) { return (this.journal.get(id) ?? []).filter((x) => x.seq > afterSeq).slice(0, limit) }
  async touch(id: string) { const e = this.rows.get(id); if (!e || e.state !== 'running') return false; e.lease_until = iso(this.now() + LEASE_S * 1000); e.updated_at = iso(this.now()); return true }
  async yield(id: string) { const e = this.rows.get(id); if (!e || e.state !== 'running') return false; e.state = 'queued'; e.attempts = Math.max(0, e.attempts - 1); e.lease_until = null; e.updated_at = iso(this.now()); return true }
  async sweep(): Promise<SweepResult> {
    const t = this.now(), out: SweepResult = { timed_out: [], recovered: [], failed: [] }
    for (const e of this.rows.values()) {
      if ((e.state === 'queued' || e.state === 'running') && e.deadline_at && Date.parse(e.deadline_at) < t) { e.state = 'timed_out'; e.error = 'deadline exceeded'; e.lease_until = null; e.finished_at = iso(t); out.timed_out.push(e.id); continue }
      if (e.state === 'running' && e.lease_until && Date.parse(e.lease_until) < t) {
        if (e.attempts >= e.max_attempts) { e.state = 'failed'; e.error = 'worker lost and attempts spent'; e.finished_at = iso(t); out.failed.push(e.id) } else { e.state = 'queued'; e.error = 'worker lost; recovered'; out.recovered.push(e.id) }
        e.lease_until = null
      }
    }
    return out
  }
  async resumable(kind: ExecKind | null, limit: number) { return [...this.rows.values()].filter((e) => e.state === 'queued' && e.seq > 1 && (kind === null || e.kind === kind)).slice(0, limit).map((e) => ({ ...e })) }
  async list(ws: string, limit: number) { return [...this.rows.values()].filter((e) => e.workspace_id === ws).slice(-limit).reverse().map((e) => ({ ...e, checkpoint: undefined }) as Execution) }
}

export class RpcExecs implements ExecStore {
  constructor(private readonly db: RpcLike) {}
  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc(fn, args)
    if (error) throw new Error('execution store unavailable')
    return data as T
  }
  async begin(i: BeginInput) { return this.rpc<{ created: boolean; execution: Execution }>('zedue_exec_begin', { p_ws: i.workspaceId, p_kind: i.kind, p_ref: i.ref, p_parent: i.parentId ?? null, p_deadline_s: i.deadlineS ?? null, p_max_attempts: i.maxAttempts ?? 3 }) }
  get(id: string) { return this.rpc<Execution | null>('zedue_exec_get', { p_id: id }) }
  event(id: string, type: string, detail?: unknown) { return this.rpc<number | null>('zedue_exec_event', { p_id: id, p_type: type, p_detail: detail ?? null, p_lease_s: LEASE_S }) }
  async move(id: string, from: ExecState[], to: ExecState, error?: string | null) {
    const legal = from.filter((f) => canMove(f, to))
    if (!legal.length) return false
    return (await this.rpc<boolean | null>('zedue_exec_set', { p_id: id, p_from: legal, p_to: to, p_error: error ?? null, p_lease_s: LEASE_S })) === true
  }
  async checkpoint(id: string, data: unknown) { return (await this.rpc<boolean | null>('zedue_exec_checkpoint', { p_id: id, p_checkpoint: data })) === true }
  request(id: string, what: 'pause' | 'cancel') { return this.rpc<string | null>('zedue_exec_request', { p_id: id, p_what: what }) }
  events(id: string, afterSeq = 0, limit = 200) { return this.rpc<JournalEntry[]>('zedue_exec_events', { p_id: id, p_after: afterSeq, p_limit: limit }) }
  async touch(id: string) { return (await this.rpc<boolean | null>('zedue_exec_touch', { p_id: id, p_lease_s: LEASE_S })) === true }
  async yield(id: string) { return (await this.rpc<boolean | null>('zedue_exec_yield', { p_id: id })) === true }
  sweep() { return this.rpc<SweepResult>('zedue_exec_sweep', {}) }
  resumable(kind: ExecKind | null, limit: number) { return this.rpc<Execution[]>('zedue_exec_resumable', { p_kind: kind, p_limit: limit }) }
  list(ws: string, limit: number) { return this.rpc<Execution[]>('zedue_exec_list', { p_ws: ws, p_limit: limit }) }
}

/** the whole journal, page by page (a long run writes thousands of entries) */
export async function readJournal(store: ExecStore, id: string, max = 20_000): Promise<JournalEntry[]> {
  const out: JournalEntry[] = []
  for (let after = 0; out.length < max; ) {
    const page = await store.events(id, after, 1000)
    if (!page.length) break
    out.push(...page)
    after = page[page.length - 1].seq
    if (page.length < 1000) break
  }
  return out
}
