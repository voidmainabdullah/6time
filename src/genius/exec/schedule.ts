import type { RpcLike } from '#/server/execution/grants'
import type { IntakeStore } from '#/genius/turn/intake'

/**
 * Durable scheduled workflows. A schedule is an envelope plus an interval, owned by an intake source (so it runs as that owner's
 * system principal: read and propose only). Claiming a due schedule moves `next_run_at` forward in the same statement, so a missed
 * period runs ONCE and two ticks never both fire it; the delivery id carries the slot, so even a repeated claim is queued once.
 */
export interface Schedule { id: string; workspace_id: string; source_id: string; interval_seconds: number; payload: unknown; next_run_at: string; enabled: boolean; last_slot: number | null }
export interface ScheduleStore {
  /** Production stores implement an atomic schedule claim + outbox insertion. */
  dispatchDue?(limit: number): Promise<{ claimed: number; queued: number; duplicates: number }>
  create(s: { id: string; workspaceId: string; sourceId: string; intervalSeconds: number; payload: unknown; firstInSeconds?: number }): Promise<Schedule | null>
  claimDue(limit: number): Promise<Schedule[]>
  list(workspaceId: string): Promise<Schedule[]>
  enable(id: string, enabled: boolean): Promise<boolean>
}

export class MemorySchedules implements ScheduleStore {
  readonly rows = new Map<string, Schedule>()
  constructor(private readonly now: () => number = Date.now) {}
  async create(s: Parameters<ScheduleStore['create']>[0]) {
    if (this.rows.has(s.id)) return null
    const x: Schedule = { id: s.id, workspace_id: s.workspaceId, source_id: s.sourceId, interval_seconds: s.intervalSeconds, payload: s.payload, next_run_at: new Date(this.now() + (s.firstInSeconds ?? s.intervalSeconds) * 1000).toISOString(), enabled: true, last_slot: null }
    this.rows.set(s.id, x)
    return { ...x }
  }
  async claimDue(limit: number) {
    const t = this.now(), out: Schedule[] = []
    for (const s of this.rows.values()) {
      if (!s.enabled || Date.parse(s.next_run_at) > t || out.length >= limit) continue
      s.last_slot = Math.floor(Date.parse(s.next_run_at) / 1000)
      s.next_run_at = new Date(t + s.interval_seconds * 1000).toISOString()
      out.push({ ...s })
    }
    return out
  }
  async list(ws: string) { return [...this.rows.values()].filter((s) => s.workspace_id === ws).map((s) => ({ ...s })) }
  async enable(id: string, enabled: boolean) { const s = this.rows.get(id); if (!s) return false; s.enabled = enabled; return true }
}

export class RpcSchedules implements ScheduleStore {
  constructor(private readonly db: RpcLike) {}
  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc(fn, args)
    if (error) throw new Error('schedule store unavailable')
    return data as T
  }
  async create(s: Parameters<ScheduleStore['create']>[0]) { const r = await this.rpc<{ created: boolean; schedule?: Schedule }>('zedue_schedule_create', { p_id: s.id, p_ws: s.workspaceId, p_source: s.sourceId, p_interval: s.intervalSeconds, p_payload: s.payload, p_first_in_s: s.firstInSeconds ?? null }); return r.created ? r.schedule ?? null : null }
  async claimDue(limit: number) { return (await this.rpc<Schedule[] | null>('zedue_schedule_claim', { p_limit: limit })) ?? [] }
  dispatchDue(limit: number) { return this.rpc<{ claimed: number; queued: number; duplicates: number }>('zedue_schedule_dispatch_due', { p_limit: limit }) }
  list(ws: string) { return this.rpc<Schedule[]>('zedue_schedule_list', { p_ws: ws }) }
  async enable(id: string, enabled: boolean) { return (await this.rpc<boolean | null>('zedue_schedule_enable', { p_id: id, p_enabled: enabled })) === true }
}

/** one scheduler pass: every due schedule becomes an intake delivery (idempotent per slot); the intake outbox then runs it with retries */
export async function tickSchedules(schedules: ScheduleStore, intake: IntakeStore, limit = 20): Promise<{ claimed: number; queued: number; duplicates: number }> {
  if (schedules.dispatchDue) return schedules.dispatchDue(limit)
  const due = await schedules.claimDue(limit)
  let queued = 0, duplicates = 0
  for (const s of due) {
    const q = await intake.enqueue(s.source_id, `sched:${s.id}:${s.last_slot}`, s.workspace_id, s.payload)
    if (q.queued) queued++; else duplicates++
  }
  return { claimed: due.length, queued, duplicates }
}
