import { DEADLINE_S, EV, LEASE_S, TERMINAL, type ExecKind, type ExecState, type Execution } from './contracts'
import type { ExecStore } from './store'

/**
 * The unified lifecycle manager. Every runtime wraps its work in `run`: it gets ONE begin/resume rule, a lease (heartbeat by event),
 * a global deadline, cooperative pause/cancel at checkpoints, bounded retry, and an append-only journal. Crash recovery is the same
 * for all of them: the sweep finds executions whose worker died, `recover` resumes them from their last checkpoint.
 */
export class Paused extends Error { constructor() { super('paused') } }
export class Cancelled extends Error { constructor() { super('cancelled') } }
/** the time slice is used up: checkpoint, go back to the queue without spending an attempt, and let the next tick continue */
export class Yield extends Error { constructor() { super('yield') } }
/** an error the manager must not retry (a saga that already rolled back, a validation failure) */
export class Permanent extends Error { readonly retryable = false }
/** test hook: simulated process death. Nothing is recorded, exactly as when a worker is killed. */
export class ProcessCrash extends Error { constructor(where = 'crash') { super(where) } }

export interface RunCtx {
  id: string
  attempt: number
  /** what the last attempt checkpointed (null on the first attempt) */
  resume: unknown
  signal: AbortSignal
  event(type: string, detail?: unknown): Promise<void>
  /** persist progress, then honour a pending pause or cancel */
  checkpoint(data: unknown): Promise<void>
  throwIfStopped(): Promise<void>
}
export interface RunOptions { workspaceId: string; kind: ExecKind; ref: string; parentId?: string | null; deadlineS?: number; maxAttempts?: number }
export type RunOutcome<T> = { id: string; state: ExecState; value?: T; error?: string; replayed?: boolean; inProgress?: boolean }

export interface ManagerDeps { store: ExecStore; now?: () => number; /** how often a running step renews its lease (default a third of the lease) */ heartbeatMs?: number }

export class ExecutionManager {
  private readonly resumers = new Map<ExecKind, (x: Execution) => Promise<unknown>>()
  constructor(private readonly d: ManagerDeps) {}
  get store(): ExecStore { return this.d.store }
  private now = () => this.d.now?.() ?? Date.now()

  async run<T>(o: RunOptions, fn: (c: RunCtx) => Promise<T>): Promise<RunOutcome<T>> {
    const { store } = this.d
    const { execution: x0 } = await store.begin({ workspaceId: o.workspaceId, kind: o.kind, ref: o.ref, parentId: o.parentId, deadlineS: o.deadlineS ?? DEADLINE_S[o.kind], maxAttempts: o.maxAttempts })
    if (TERMINAL.includes(x0.state)) return { id: x0.id, state: x0.state, error: x0.error ?? undefined, replayed: true }
    if (x0.state === 'paused') return { id: x0.id, state: 'paused' }
    // queued is claimable; running is only claimable once its lease has lapsed (the sweep makes that queued, so another worker keeps out)
    if (!(await store.move(x0.id, ['queued'], 'running'))) {
      // A worker that died mid-turn (a Gemini call that hung or was rate limited until the Worker was cut off) leaves the row 'running'
      // with nobody renewing its lease. Nothing schedules the sweep, so "Try again" kept answering turn_in_progress for ever. A lapsed
      // lease or deadline is recovered here, on the retry itself.
      const cur = await store.get(x0.id)
      const t = this.now()
      const lapsed = !!cur && cur.state === 'running' && ((!!cur.lease_until && Date.parse(cur.lease_until) < t) || (!!cur.deadline_at && Date.parse(cur.deadline_at) < t))
      if (!lapsed) return { id: x0.id, state: 'running', inProgress: true }
      await store.sweep().catch(() => undefined)
      const after = await store.get(x0.id)
      if (after && TERMINAL.includes(after.state)) return { id: after.id, state: after.state, error: after.error ?? undefined, replayed: true }
      if (!(await store.move(x0.id, ['queued'], 'running'))) return { id: x0.id, state: 'running', inProgress: true }
    }
    const x = (await store.get(x0.id))!
    await store.event(x.id, EV.start, { attempt: x.attempts })

    const ac = new AbortController()
    const left = x.deadline_at ? Date.parse(x.deadline_at) - this.now() : Infinity
    if (left <= 0) return this.timedOut<T>(x.id)
    let timer: ReturnType<typeof setTimeout> | undefined
    // a step that runs for minutes or hours keeps its lease alive; if the worker dies the beats stop and the sweep recovers it
    const beat = setInterval(() => { void store.touch(x.id).catch(() => undefined) }, this.d.heartbeatMs ?? (LEASE_S * 1000) / 3)
    const deadline = new Promise<never>((_, rej) => { if (Number.isFinite(left)) timer = setTimeout(() => { ac.abort(); rej(new DeadlineExceeded()) }, left) })
    const stopped = async () => {
      const cur = await store.get(x.id)
      if (cur?.requested === 'cancel') throw new Cancelled()
      if (cur?.requested === 'pause') {
        await store.event(x.id, EV.pause)
        await store.move(x.id, ['running'], 'paused')
        throw new Paused()
      }
    }
    const ctx: RunCtx = {
      id: x.id, attempt: x.attempts, resume: x.checkpoint ?? null, signal: ac.signal,
      event: async (t, detail) => { await store.event(x.id, t, detail) },
      checkpoint: async (data) => { await store.checkpoint(x.id, data); await store.event(x.id, EV.checkpoint); await stopped() },
      throwIfStopped: stopped,
    }
    try {
      const value = await Promise.race([fn(ctx), deadline])
      await store.event(x.id, EV.succeeded)
      await store.move(x.id, ['running'], 'succeeded')
      return { id: x.id, state: 'succeeded', value }
    } catch (e) {
      if (e instanceof ProcessCrash) throw e // the worker "died": leave everything exactly as it was
      if (e instanceof Paused) return { id: x.id, state: 'paused' }
      if (e instanceof Yield) { await store.event(x.id, 'yield'); await store.yield(x.id); return { id: x.id, state: 'queued' } }
      if (e instanceof Cancelled) { await store.event(x.id, EV.cancel); await store.move(x.id, ['running'], 'cancelled'); return { id: x.id, state: 'cancelled' } }
      if (e instanceof DeadlineExceeded) return this.timedOut<T>(x.id)
      const msg = e instanceof Error ? e.message.slice(0, 300) : 'failed'
      const retryable = (e as { retryable?: boolean }).retryable !== false
      if (retryable && x.attempts < x.max_attempts) { await store.event(x.id, EV.retry, { error: msg }); await store.move(x.id, ['running'], 'queued', msg); return { id: x.id, state: 'queued', error: msg } }
      await store.event(x.id, EV.failed, { error: msg })
      await store.move(x.id, ['running'], 'failed', msg)
      return { id: x.id, state: 'failed', error: msg }
    } finally { if (timer) clearTimeout(timer); clearInterval(beat) }
  }

  private async timedOut<T>(id: string): Promise<RunOutcome<T>> {
    await this.d.store.event(id, EV.timedOut)
    await this.d.store.move(id, ['running', 'queued'], 'timed_out', 'deadline exceeded')
    return { id, state: 'timed_out', error: 'deadline exceeded' }
  }

  pause(id: string) { return this.d.store.request(id, 'pause') }
  cancel(id: string) { return this.d.store.request(id, 'cancel') }
  /** paused -> queued; `recover` (or the caller) then runs it again from its checkpoint */
  async resume(id: string): Promise<boolean> {
    const ok = await this.d.store.move(id, ['paused'], 'queued')
    if (ok) await this.d.store.event(id, EV.resume)
    return ok
  }

  /** how a runtime says "run this execution again": registered once per kind */
  register(kind: ExecKind, resumer: (x: Execution) => Promise<unknown>) { this.resumers.set(kind, resumer); return this }

  /** the one recovery pass: sweep (deadlines, dead workers), then resume every recovered execution through its runtime */
  async recover(limit = 20): Promise<{ timedOut: number; recovered: number; failed: number; resumed: number; unhandled: string[] }> {
    const sw = await this.d.store.sweep()
    for (const id of sw.recovered) await this.d.store.event(id, EV.recovered)
    let resumed = 0
    const unhandled: string[] = []
    for (const x of await this.d.store.resumable(null, limit)) {
      const r = this.resumers.get(x.kind)
      if (!r) { unhandled.push(`${x.kind}:${x.ref_id}`); continue }
      try { await r(x); resumed++ } catch (e) { if (e instanceof ProcessCrash) throw e }
    }
    return { timedOut: sw.timed_out.length, recovered: sw.recovered.length, failed: sw.failed.length, resumed, unhandled }
  }
}

class DeadlineExceeded extends Error { constructor() { super('deadline exceeded') } }
