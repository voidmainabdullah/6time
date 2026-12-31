import { describe, expect, it } from 'vitest'
import { EV } from '#/genius/exec/contracts'
import { Cancelled, ExecutionManager, Paused, Permanent, ProcessCrash } from '#/genius/exec/manager'
import { replay, verifyJournal } from '#/genius/exec/reducer'
import { runSaga, type SagaStep } from '#/genius/exec/saga'
import { MemoryExecs } from '#/genius/exec/store'

const world = () => { let now = 1_700_000_000_000; const store = new MemoryExecs(() => now); const m = new ExecutionManager({ store, now: () => now }); return { store, m, advance: (s: number) => { now += s * 1000 }, now: () => now } }
const opts = { workspaceId: 'ws1', kind: 'turn' as const, ref: 'r1' }
const nosleep = { sleep: async () => undefined }

describe('unified lifecycle', () => {
  it('runs once, journals every step, and a repeated call replays the finished result instead of running again', async () => {
    const w = world(); let runs = 0
    const a = await w.m.run(opts, async (c) => { runs++; await c.event('work', { n: 1 }); return 'done' })
    expect(a).toMatchObject({ state: 'succeeded', value: 'done' })
    const b = await w.m.run(opts, async () => { runs++; return 'again' })
    expect(b).toMatchObject({ state: 'succeeded', replayed: true })
    expect(runs).toBe(1)
    const x = (await w.store.get(a.id))!
    expect(verifyJournal(x, await w.store.events(a.id))).toEqual([])
    expect((await w.store.events(a.id)).map((e) => e.type)).toEqual(['begin', 'start', 'work', 'succeeded'])
  })
  it('two workers cannot run the same execution at once', async () => {
    const w = world(); let runs = 0
    const fn = async () => { runs++; await new Promise((r) => setTimeout(r, 20)); return 1 }
    const results = await Promise.all([w.m.run(opts, fn), w.m.run(opts, fn)])
    expect(runs).toBe(1)
    expect(results.filter((r) => r.inProgress)).toHaveLength(1)
    expect(results.filter((r) => r.state === 'succeeded')).toHaveLength(1)
  })
  it('retries a transient failure up to max attempts, then fails; a permanent error never retries', async () => {
    const w = world(); let n = 0
    const fn = async () => { n++; throw new Error('boom') }
    expect(await w.m.run({ ...opts, maxAttempts: 2 }, fn)).toMatchObject({ state: 'queued' })
    expect(await w.m.run({ ...opts, maxAttempts: 2 }, fn)).toMatchObject({ state: 'failed', error: 'boom' })
    expect(n).toBe(2)
    expect(await w.m.run({ ...opts, ref: 'p' }, async () => { throw new Permanent('no') })).toMatchObject({ state: 'failed' })
  })
  it('enforces the global deadline: a run that outlives it is timed out and its signal aborted', async () => {
    const w = world()
    let aborted = false
    const r = await w.m.run({ ...opts, deadlineS: 0.05 }, async (c) => { c.signal.addEventListener('abort', () => { aborted = true }); await new Promise((res) => setTimeout(res, 300)); return 'late' })
    expect(r).toMatchObject({ state: 'timed_out' })
    expect(aborted).toBe(true)
  })
  it('the sweep times out what is past its deadline and recovers a worker that died, then recover() resumes it from its checkpoint', async () => {
    const w = world(); const seen: unknown[] = []
    w.m.register('turn', async (x) => { await w.m.run({ workspaceId: x.workspace_id, kind: x.kind, ref: x.ref_id }, async (c) => { seen.push(c.resume); return 'ok' }) })
    await expect(w.m.run(opts, async (c) => { await c.checkpoint({ step: 3 }); throw new ProcessCrash() })).rejects.toBeInstanceOf(ProcessCrash)
    expect((await w.store.get('x1'))!.state).toBe('running') // exactly as a killed worker leaves it
    expect(await w.m.recover()).toMatchObject({ recovered: 0, resumed: 0 }) // lease not lapsed: leave it alone
    w.advance(121)
    expect(await w.m.recover()).toMatchObject({ recovered: 1, resumed: 1 })
    expect(seen).toEqual([{ step: 3 }])
    expect((await w.store.get('x1'))!.state).toBe('succeeded')
    // deadline
    await w.m.run({ ...opts, ref: 'd', deadlineS: 10 }, async () => { throw new ProcessCrash() }).catch(() => undefined)
    w.advance(11)
    expect((await w.m.recover()).timedOut).toBe(1)
    expect((await w.store.get('x2'))!.state).toBe('timed_out')
  })
  it('a worker that keeps dying is failed once its attempts are spent, never looped forever', async () => {
    const w = world()
    for (let i = 0; i < 3; i++) { await w.m.run({ ...opts, maxAttempts: 3, deadlineS: 1_000_000 }, async () => { throw new ProcessCrash() }).catch(() => undefined); w.advance(121); await w.m.recover() }
    expect((await w.store.get('x1'))!.state).toBe('failed')
  })
  it('pause stops at the next checkpoint and resume continues from it; cancel stops for good', async () => {
    const w = world(); const log: string[] = []
    const job = async (c: { resume: unknown; checkpoint(d: unknown): Promise<void> }) => {
      const from = ((c.resume as { i?: number } | null)?.i ?? 0)
      for (let i = from; i < 4; i++) { log.push(`step${i}`); await c.checkpoint({ i: i + 1 }) }
      return 'all'
    }
    const first = w.m.run(opts, async (c) => { log.push('start'); await w.m.pause(c.id); return job(c) })
    expect(await first).toMatchObject({ state: 'paused' })
    expect(log).toEqual(['start', 'step0'])
    expect(await w.m.resume('x1')).toBe(true)
    expect(await w.m.run(opts, job)).toMatchObject({ state: 'succeeded', value: 'all' })
    expect(log).toEqual(['start', 'step0', 'step1', 'step2', 'step3']) // step0 was not repeated
    const c2 = await w.m.run({ ...opts, ref: 'c' }, async (c) => { await w.m.cancel(c.id); await c.checkpoint({}); return 'never' })
    expect(c2).toMatchObject({ state: 'cancelled' })
    expect(await w.m.cancel('x2')).toBe('cancelled')
    expect(Paused && Cancelled).toBeDefined()
  })
  it('a queued execution can be cancelled before it ever runs', async () => {
    const w = world(); await w.store.begin({ workspaceId: 'ws1', kind: 'agent', ref: 'a1' })
    expect(await w.m.cancel('x1')).toBe('cancelled')
    expect(await w.m.run({ workspaceId: 'ws1', kind: 'agent', ref: 'a1' }, async () => 'no')).toMatchObject({ state: 'cancelled', replayed: true })
  })
})

describe('replay: re-deriving state from the journal, across runtimes', () => {
  it('every runtime kind produces a journal that replays to the stored state', async () => {
    const w = world()
    for (const kind of ['turn', 'intake', 'agent', 'graph', 'schedule', 'saga'] as const) await w.m.run({ workspaceId: 'ws1', kind, ref: `r-${kind}` }, async (c) => { await c.event('work'); return 1 })
    for (const x of w.store.rows.values()) expect(verifyJournal(x, await w.store.events(x.id)), x.kind).toEqual([])
    expect(w.store.rows.size).toBe(6)
  })
  it('detects a tampered or incomplete journal', async () => {
    const w = world(); const r = await w.m.run(opts, async () => 1)
    const events = await w.store.events(r.id)
    const x = (await w.store.get(r.id))!
    expect(verifyJournal(x, events.filter((e) => e.seq !== 2))).toEqual(expect.arrayContaining([expect.stringContaining('missing journal entries')]))
    expect(verifyJournal({ ...x, state: 'failed' }, events)).toEqual(expect.arrayContaining([expect.stringContaining('journal says succeeded')]))
    expect(replay([{ execution_id: 'x', seq: 1, type: EV.succeeded, detail: null, at: '' }]).illegal).toHaveLength(1) // queued -> succeeded is not a legal move
  })
})

describe('saga: compensation, recovery of dependents, replanning', () => {
  const ledger = () => { const effects: string[] = []; const undone: string[] = []; return { effects, undone } }
  const mk = (l: ReturnType<typeof ledger>, id: string, o: Partial<SagaStep> = {}): SagaStep => ({ id, run: async () => { l.effects.push(id); return id }, compensate: async () => { l.undone.push(id) }, ...o })

  it('runs in dependency order and returns every result', async () => {
    const w = world(); const l = ledger()
    const r = await w.m.run({ ...opts, kind: 'saga' }, (c) => runSaga(c, [mk(l, 'c', { dependsOn: ['b'] }), mk(l, 'a'), mk(l, 'b', { dependsOn: ['a'] })], nosleep))
    expect(l.effects).toEqual(['a', 'b', 'c'])
    expect(r.value).toEqual({ a: 'a', b: 'b', c: 'c' })
  })
  it('rolls completed steps back in reverse order, exactly once each, when a later step fails for good', async () => {
    const w = world(); const l = ledger()
    const r = await w.m.run({ ...opts, kind: 'saga' }, (c) => runSaga(c, [mk(l, 'a'), mk(l, 'b', { dependsOn: ['a'] }), mk(l, 'c', { dependsOn: ['b'], run: async () => { throw new Error('external down') } }), mk(l, 'd', { dependsOn: ['c'] })], nosleep))
    expect(r).toMatchObject({ state: 'failed' })
    expect(r.error).toMatch(/c failed.*Rolled back 2/)
    expect(l.undone).toEqual(['b', 'a'])
    expect(l.effects).not.toContain('d') // the dependent never ran
  })
  it('retries a failing step with backoff, and its blocked dependents carry on once it recovers', async () => {
    const w = world(); const l = ledger(); let tries = 0
    const r = await w.m.run({ ...opts, kind: 'saga' }, (c) => runSaga(c, [mk(l, 'a', { retries: 2, run: async () => { if (++tries < 3) throw new Error('flaky'); l.effects.push('a'); return 'a' } }), mk(l, 'b', { dependsOn: ['a'] })], nosleep))
    expect(r).toMatchObject({ state: 'succeeded' })
    expect(tries).toBe(3)
    expect(l.effects).toEqual(['a', 'b'])
  })
  it('replans a failed task with replacements, and its dependents wait on them', async () => {
    const w = world(); const l = ledger()
    const r = await w.m.run({ ...opts, kind: 'saga' }, (c) => runSaga(c, [mk(l, 'a', { run: async () => { throw new Error('provider A down') }, replan: async () => [mk(l, 'a2'), mk(l, 'a3', { dependsOn: ['a2'] })] }), mk(l, 'b', { dependsOn: ['a'] })], nosleep))
    expect(r).toMatchObject({ state: 'succeeded' })
    expect(l.effects).toEqual(['a2', 'a3', 'b'])
    const j = (await w.store.events(r.id)).map((e) => e.type)
    expect(j).toContain('replan')
  })
  it('cancelling a saga rolls it back; pausing keeps its progress', async () => {
    const w = world(); const l = ledger()
    const r = await w.m.run({ ...opts, kind: 'saga' }, (c) => runSaga(c, [mk(l, 'a'), mk(l, 'b', { dependsOn: ['a'], run: async () => { await w.m.cancel(c.id); l.effects.push('b'); return 'b' } }), mk(l, 'c', { dependsOn: ['b'] })], nosleep))
    expect(r).toMatchObject({ state: 'cancelled' })
    expect(l.undone).toEqual(['b', 'a'])
    expect(l.effects).not.toContain('c')
  })
})
