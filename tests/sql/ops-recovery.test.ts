import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ExecutionManager, ProcessCrash, type RunCtx } from '#/genius/exec/manager'
import { verifyJournal } from '#/genius/exec/reducer'
import { RpcSchedules, tickSchedules } from '#/genius/exec/schedule'
import { RpcExecs } from '#/genius/exec/store'
import { RpcIntake, sha256Hex } from '#/genius/turn/intake'
import { drainOutbox } from '#/server/crm/outbox'
import { createTestDb, rpcClient, type TestDb } from './harness'

/**
 * Operational simulations: the TypeScript workers (ExecutionManager, scheduler tick, outbox drain) running against the REAL
 * migration SQL in an in-process Postgres (PGlite). Time passing (a lease lapsing, a retry coming due) is simulated by moving the
 * row's timestamps. Nothing here touches a live database; cron, PGMQ and the deployed Supabase are not exercised.
 */
describe('operations: crash recovery, duplicate invocations, retries (real SQL, in-process)', () => {
  let db: TestDb
  let ws: string
  beforeAll(async () => {
    db = await createTestDb()
    await db.q(`insert into genius_intake_sources (id, workspace_id, owner_user_id, secret_hash) values ('cron','w1','o1','${await sha256Hex('s')}')`)
    const alice = await db.addUser('ops-alice@example.com')
    ws = await db.as({ user: alice }, async (q) => (await q<{ r: string }>(`select public.crm_ensure_personal_workspace('ws_ops', 'Ops') as r`))[0].r)
    await db.as({ user: alice }, (q) => q(`select public.crm_module_upsert($1, $2, null)`, [ws, JSON.stringify({ id: 'deals', name: 'Deals', kind: 'transaction', order: 1, fields: [{ id: 'title', label: 'Title', type: 'shortText', required: true }] })]))
    for (const id of ['d1', 'd2', 'd3']) await db.as({ user: alice }, (q) => q(`select public.crm_record_write($1, 'create', $2, 'deals', $3, null, null, null)`, [ws, id, JSON.stringify({ title: id })]))
  }, 120_000)
  afterAll(async () => db?.close())
  const store = () => new RpcExecs(rpcClient(db, 'service_role'))
  const lapse = (id: string) => db.q(`update genius_executions set lease_until = now() - interval '1 minute' where id = $1`, [id])

  /** a five-step job whose side effects are counted; it can be told to die right after checkpointing a given step */
  function job(effects: Map<number, number>, dieAfter?: number) {
    let died = false
    return async (c: RunCtx) => {
      const from = ((c.resume as { done?: number } | null)?.done ?? 0) + 1
      for (let step = from; step <= 5; step++) {
        effects.set(step, (effects.get(step) ?? 0) + 1)
        await c.checkpoint({ done: step })
        if (step === dieAfter && !died) { died = true; throw new ProcessCrash(`killed after step ${step}`) }
      }
      return 'done'
    }
  }

  it('a worker killed mid-run is recovered by the sweep and resumed from its checkpoint: every step ran exactly once', async () => {
    const effects = new Map<number, number>()
    const run = job(effects, 3)
    const m = new ExecutionManager({ store: store(), heartbeatMs: 60_000 })
    const opts = { workspaceId: 'w1', kind: 'saga' as const, ref: 'run:crash-1' }
    await expect(m.run(opts, run)).rejects.toBeInstanceOf(ProcessCrash)
    const [row] = await db.q<{ id: string; state: string }>(`select id, state from genius_executions where ref_id = 'run:crash-1'`)
    expect(row.state).toBe('running') // the worker died: nothing was recorded, the lease is still held
    // a second worker arriving while the lease is live must not run it
    expect(await m.run(opts, run)).toMatchObject({ inProgress: true })
    await lapse(row.id)
    m.register('saga', () => m.run(opts, run))
    const rec = await m.recover()
    expect(rec).toMatchObject({ recovered: 1, resumed: 1, failed: 0 })
    const x = (await store().get(row.id))!
    expect(x).toMatchObject({ state: 'succeeded', attempts: 2, checkpoint: { done: 5 } })
    expect([...effects.entries()].sort()).toEqual([[1, 1], [2, 1], [3, 1], [4, 1], [5, 1]])
    expect(verifyJournal(x, await store().events(x.id))).toEqual([])
    expect((await store().events(x.id)).map((e) => e.type)).toContain('recovered')
  })

  it('killed between an effect and its checkpoint, that one step runs again (at-least-once): effects must be idempotent', async () => {
    const effects = new Map<number, number>()
    let died = false
    const run = async (c: RunCtx) => {
      const from = ((c.resume as { done?: number } | null)?.done ?? 0) + 1
      for (let step = from; step <= 3; step++) {
        effects.set(step, (effects.get(step) ?? 0) + 1)
        if (step === 2 && !died) { died = true; throw new ProcessCrash('killed before the checkpoint') }
        await c.checkpoint({ done: step })
      }
    }
    const m = new ExecutionManager({ store: store(), heartbeatMs: 60_000 })
    const opts = { workspaceId: 'w1', kind: 'saga' as const, ref: 'run:crash-2' }
    await expect(m.run(opts, run)).rejects.toBeInstanceOf(ProcessCrash)
    await lapse((await db.q<{ id: string }>(`select id from genius_executions where ref_id = 'run:crash-2'`))[0].id)
    m.register('saga', () => m.run(opts, run))
    await m.recover()
    expect(effects.get(1)).toBe(1)
    expect(effects.get(2)).toBe(2) // the documented contract: steps between checkpoints may repeat
    expect(effects.get(3)).toBe(1)
  })

  it('two overlapping recovery passes (a duplicate /api/queue-drain call) resume a crashed run once', async () => {
    const effects = new Map<number, number>()
    const run = job(effects, 2)
    const m1 = new ExecutionManager({ store: store(), heartbeatMs: 60_000 })
    const m2 = new ExecutionManager({ store: store(), heartbeatMs: 60_000 })
    const opts = { workspaceId: 'w1', kind: 'saga' as const, ref: 'run:dup-drain' }
    await expect(m1.run(opts, run)).rejects.toBeInstanceOf(ProcessCrash)
    await lapse((await db.q<{ id: string }>(`select id from genius_executions where ref_id = 'run:dup-drain'`))[0].id)
    m1.register('saga', () => m1.run(opts, run))
    m2.register('saga', () => m2.run(opts, run))
    const [a, b] = await Promise.all([m1.recover(), m2.recover()])
    expect(a.recovered + b.recovered).toBe(1)
    expect([...effects.values()].every((n) => n === 1)).toBe(true)
    expect(effects.size).toBe(5)
    const [row] = await db.q<{ state: string }>(`select state from genius_executions where ref_id = 'run:dup-drain'`)
    expect(row.state).toBe('succeeded')
  })

  it('a worker that keeps dying is failed once its attempts are spent, never looped forever', async () => {
    const m = new ExecutionManager({ store: store(), heartbeatMs: 60_000 })
    const opts = { workspaceId: 'w1', kind: 'saga' as const, ref: 'run:doomed', maxAttempts: 2 }
    const die = async () => { throw new ProcessCrash() }
    m.register('saga', () => m.run(opts, die).catch(() => undefined))
    await expect(m.run(opts, die)).rejects.toBeInstanceOf(ProcessCrash)
    const id = (await db.q<{ id: string }>(`select id from genius_executions where ref_id = 'run:doomed'`))[0].id
    for (let i = 0; i < 4; i++) { await lapse(id); await m.recover() }
    expect((await store().get(id))!.state).toBe('failed')
  })

  it('scheduler: two overlapping ticks fire a due schedule once; a repeated tick queues nothing; a missed period runs once', async () => {
    const schedules = new RpcSchedules(rpcClient(db, 'service_role'))
    const intake = new RpcIntake(rpcClient(db, 'service_role'))
    await schedules.create({ id: 'ops-hourly', workspaceId: 'w1', sourceId: 'cron', intervalSeconds: 3600, payload: { input: { type: 'capability', capability: 'agent.list', args: {} } }, firstInSeconds: 0 })
    const [a, b] = await Promise.all([tickSchedules(schedules, intake), tickSchedules(schedules, intake)])
    expect(a.queued + b.queued).toBe(1)
    expect(a.claimed + b.claimed).toBe(1)
    expect(await tickSchedules(schedules, intake)).toMatchObject({ claimed: 0, queued: 0 })
    await db.q(`update genius_schedules set next_run_at = now() - interval '5 hours' where id = 'ops-hourly'`)
    const [c, d] = await Promise.all([tickSchedules(schedules, intake), tickSchedules(schedules, intake)])
    expect(c.queued + d.queued).toBe(1)
    const deliveries = await db.q<{ n: number }>(`select count(*)::int as n from genius_intake_events where delivery_id like 'sched:ops-hourly:%'`)
    expect(deliveries[0].n).toBe(2)
  })

  describe('CRM outbox: retry after failure, and overlapping drains', () => {
    const hooks = async () => [{ url: 'https://hooks.example.com/crm' }]
    const deliveriesBy = (calls: { headers: Record<string, string> }[]) => calls.reduce((m, c) => m.set(c.headers['x-zedue-delivery'], (m.get(c.headers['x-zedue-delivery']) ?? 0) + 1), new Map<string, number>())
    const fakeFetch = (status: number, calls: { headers: Record<string, string> }[]) => (async (_u: string, init: RequestInit) => { calls.push({ headers: init.headers as Record<string, string> }); return new Response('', { status }) }) as unknown as typeof fetch

    it('a failed delivery is retried later (not immediately), then delivered once and never again', async () => {
      const admin = rpcClient(db, 'service_role')
      const failed: { headers: Record<string, string> }[] = []
      const first = await drainOutbox(admin, { worker: 'w-a', signingSecret: 'test-only-secret', webhooksFor: hooks, fetch: fakeFetch(500, failed) })
      expect(first.claimed).toBeGreaterThan(0)
      expect(first.outcomes.every((o) => o.outcome === 'retry' && o.reason === 'HTTP 500')).toBe(true)
      const pending = await db.q<{ status: string; attempts: number; due: boolean }>(`select status, attempts, next_attempt_at > now() as due from genius_outbox`)
      expect(pending.every((r) => r.status === 'pending' && r.attempts === 1 && r.due)).toBe(true)
      // straight away: nothing is due, so nothing is sent again
      const early = await drainOutbox(admin, { worker: 'w-b', signingSecret: 'test-only-secret', webhooksFor: hooks, fetch: fakeFetch(200, []) })
      expect(early.claimed).toBe(0)
      await db.q(`update genius_outbox set next_attempt_at = now() - interval '1 second'`)
      const ok: { headers: Record<string, string> }[] = []
      const retry = await drainOutbox(admin, { worker: 'w-c', signingSecret: 'test-only-secret', webhooksFor: hooks, fetch: fakeFetch(200, ok) })
      expect(retry.delivered).toBe(first.claimed)
      expect([...deliveriesBy(ok).values()].every((n) => n === 1)).toBe(true)
      expect((await db.q<{ n: number }>(`select count(*)::int as n from genius_outbox where status <> 'dispatched'`))[0].n).toBe(0)
      const after = await drainOutbox(admin, { worker: 'w-d', signingSecret: 'test-only-secret', webhooksFor: hooks, fetch: fakeFetch(200, ok) })
      expect(after.claimed).toBe(0)
    })

    it('two drains running at the same time deliver each event exactly once (claim leases)', async () => {
      const alice = (await db.q<{ id: string }>(`select id from auth.users where email = 'ops-alice@example.com'`))[0].id
      for (const id of ['d4', 'd5', 'd6', 'd7']) await db.as({ user: alice }, (q) => q(`select public.crm_record_write($1, 'create', $2, 'deals', $3, null, null, null)`, [ws, id, JSON.stringify({ title: id })]))
      const calls: { headers: Record<string, string> }[] = []
      const [a, b] = await Promise.all([1, 2].map((n) => drainOutbox(rpcClient(db, 'service_role'), { worker: `w-par-${n}`, signingSecret: 'test-only-secret', webhooksFor: hooks, fetch: fakeFetch(200, calls) })))
      expect(a.claimed + b.claimed).toBeGreaterThanOrEqual(4)
      expect([...deliveriesBy(calls).values()].every((n) => n === 1)).toBe(true)
      expect(deliveriesBy(calls).size).toBe(a.claimed + b.claimed)
    })

    it('a worker that dies holding a claim: the event is redelivered only after its lease runs out', async () => {
      const alice = (await db.q<{ id: string }>(`select id from auth.users where email = 'ops-alice@example.com'`))[0].id
      await db.as({ user: alice }, (q) => q(`select public.crm_record_write($1, 'create', 'd8', 'deals', $2, null, null, null)`, [ws, JSON.stringify({ title: 'd8' })]))
      const admin = rpcClient(db, 'service_role')
      const claimed = (await admin.rpc('crm_outbox_claim', { p_worker: 'w-dies', p_limit: 50, p_lease_seconds: 120 })).data as unknown[]
      expect(claimed.length).toBeGreaterThan(0) // ... and the worker dies here, before delivering or completing
      expect((await drainOutbox(admin, { worker: 'w-next', signingSecret: 'test-only-secret', webhooksFor: hooks, fetch: fakeFetch(200, []) })).claimed).toBe(0)
      await db.q(`update genius_outbox set locked_until = now() - interval '1 second' where status = 'pending'`)
      const calls: { headers: Record<string, string> }[] = []
      const r = await drainOutbox(admin, { worker: 'w-next', signingSecret: 'test-only-secret', webhooksFor: hooks, fetch: fakeFetch(200, calls) })
      expect(r.delivered).toBe(claimed.length)
    })
  })
})
