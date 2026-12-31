import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcExecs } from '#/genius/exec/store'
import { verifyJournal } from '#/genius/exec/reducer'
import { ExecutionManager } from '#/genius/exec/manager'
import { RpcSchedules } from '#/genius/exec/schedule'
import { createTestDb, rpcClient, type TestDb } from './harness'

describe('unified executions (real database)', () => {
  let db: TestDb
  beforeAll(async () => {
    db = await createTestDb()
    await db.q(`insert into genius_intake_sources (id, workspace_id, owner_user_id, secret_hash) values ('src1','w1','o1','${'a'.repeat(64)}')`)
  }, 120_000)
  afterAll(async () => db?.close())
  const store = () => new RpcExecs(rpcClient(db, 'service_role'))

  it('begin is idempotent per (kind, ref); the journal numbers events and the state replays to the row', async () => {
    const a = await store().begin({ workspaceId: 'w1', kind: 'turn', ref: 't1', deadlineS: 300 })
    expect(a.created).toBe(true)
    expect((await store().begin({ workspaceId: 'w1', kind: 'turn', ref: 't1' })).created).toBe(false)
    const m = new ExecutionManager({ store: store() })
    const r = await m.run({ workspaceId: 'w1', kind: 'turn', ref: 't1' }, async (c) => { await c.event('work'); await c.checkpoint({ n: 1 }); return 1 })
    expect(r.state).toBe('succeeded')
    const x = (await store().get(a.execution.id))!
    expect(x).toMatchObject({ state: 'succeeded', attempts: 1, checkpoint: { n: 1 } })
    expect(verifyJournal(x, await store().events(x.id))).toEqual([])
    expect((await store().events(x.id)).map((e) => e.type)).toEqual(['begin', 'start', 'work', 'checkpoint', 'succeeded'])
  })
  it('compare-and-set: only one of two workers moves it to running', async () => {
    const { execution } = await store().begin({ workspaceId: 'w1', kind: 'agent', ref: 'cas' })
    const [a, b] = await Promise.all([store().move(execution.id, ['queued'], 'running'), store().move(execution.id, ['queued'], 'running')])
    expect([a, b].filter(Boolean)).toHaveLength(1)
    expect(await store().move(execution.id, ['succeeded'], 'running')).toBe(false) // illegal move never reaches the database
  })
  it('the sweep recovers a lapsed lease, fails it when attempts are spent, and times out past the deadline', async () => {
    const e1 = (await store().begin({ workspaceId: 'w1', kind: 'graph', ref: 'g1', maxAttempts: 2 })).execution
    await store().move(e1.id, ['queued'], 'running')
    await store().event(e1.id, 'start') // a real run always journals its start; that is what makes a recovered one resumable
    await db.q(`update genius_executions set lease_until = now() - interval '1 minute' where id = '${e1.id}'`)
    expect((await store().sweep()).recovered).toContain(e1.id)
    expect((await store().get(e1.id))!.state).toBe('queued')
    expect((await store().resumable('graph', 10)).map((x) => x.id)).toContain(e1.id)
    await store().move(e1.id, ['queued'], 'running')
    await db.q(`update genius_executions set lease_until = now() - interval '1 minute' where id = '${e1.id}'`)
    expect((await store().sweep()).failed).toContain(e1.id)
    const e2 = (await store().begin({ workspaceId: 'w1', kind: 'saga', ref: 's1', deadlineS: 60 })).execution
    await db.q(`update genius_executions set deadline_at = now() - interval '1 second' where id = '${e2.id}'`)
    expect((await store().sweep()).timed_out).toContain(e2.id)
  })
  it('pause and cancel: immediate when not running, a request when running', async () => {
    const q = (await store().begin({ workspaceId: 'w1', kind: 'intake', ref: 'q1' })).execution
    expect(await store().request(q.id, 'pause')).toBe('paused')
    expect(await store().move(q.id, ['paused'], 'queued')).toBe(true)
    const r = (await store().begin({ workspaceId: 'w1', kind: 'intake', ref: 'r1' })).execution
    await store().move(r.id, ['queued'], 'running')
    expect(await store().request(r.id, 'cancel')).toBe('requested')
    expect((await store().get(r.id))!.requested).toBe('cancel')
    expect(await store().request(q.id, 'cancel')).toBe('cancelled')
  })
  it('schedules: a due one is claimed once and moved forward, a disabled one never fires', async () => {
    const s = new RpcSchedules(rpcClient(db, 'service_role'))
    expect(await s.create({ id: 'daily', workspaceId: 'w1', sourceId: 'src1', intervalSeconds: 3600, payload: { a: 1 }, firstInSeconds: 0 })).toMatchObject({ id: 'daily' })
    expect(await s.create({ id: 'daily', workspaceId: 'w1', sourceId: 'src1', intervalSeconds: 3600, payload: {} })).toBeNull()
    const first = await s.claimDue(10)
    expect(first.map((x) => x.id)).toEqual(['daily'])
    expect(first[0].last_slot).toBeGreaterThan(0)
    expect(await s.claimDue(10)).toEqual([])
    await db.q(`update genius_schedules set next_run_at = now() - interval '5 hours'`)
    expect((await s.claimDue(10)).length).toBe(1) // five missed hours: one run
    expect(await s.claimDue(10)).toEqual([])
    await s.enable('daily', false)
    await db.q(`update genius_schedules set next_run_at = now() - interval '1 hour'`)
    expect(await s.claimDue(10)).toEqual([])
  })
  it('is closed to signed-in users', async () => {
    const id = await db.addUser('exec@example.com')
    for (const sql of [`select * from public.genius_executions`, `select * from public.genius_execution_events`, `select * from public.genius_schedules`, `select public.zedue_exec_sweep()`]) await expect(db.as({ user: id }, (q) => q(sql)), sql).rejects.toThrow()
  })
})
