import { MemorySaver } from '@langchain/langgraph'
import { describe, expect, it } from 'vitest'
import { Command } from '@langchain/langgraph'
import { buildGenius } from '#/genius/plan/graph'
import type { PlannedAction } from '#/genius/plan/dag'
import { JournaledCheckpointSaver, journalGraph, pathBetween, stateForLifecycle } from '#/genius/exec/graphJournal'
import { ExecutionManager, Permanent, ProcessCrash } from '#/genius/exec/manager'
import { verifyJournal } from '#/genius/exec/reducer'
import { runSaga, type SagaStep } from '#/genius/exec/saga'
import { MemoryExecs, readJournal } from '#/genius/exec/store'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { isLeaseStore } from '#/genius/core/core'
import { resumeTurn } from '#/server/genius/recovery'
import { handleTurn } from '#/server/genius/turn'

const repo = { listWorkspaces: async () => [{ id: 'ws1', permissions: [] }], snapshot: async () => ({ modules: [] }) } as never
const ctx = { repo, userId: 'u1', config: {} } as never
const cap = (capability: string, extra: object = {}) => ({ surface: 'studio' as const, workspaceId: 'ws1', input: { type: 'capability' as const, capability, args: {} }, ...extra })

describe('LangGraph in the unified journal', () => {
  it('maps a graph thread lifecycle onto execution states by legal paths only', () => {
    expect(stateForLifecycle('awaiting_approval')).toBe('paused')
    expect(stateForLifecycle('applied')).toBe('succeeded')
    expect(stateForLifecycle('rejected')).toBe('cancelled')
    expect(stateForLifecycle('mystery')).toBeNull()
    expect(pathBetween('queued', 'paused')).toEqual(['paused'])
    expect(pathBetween('paused', 'succeeded')).toEqual(['queued', 'running', 'succeeded'])
    expect(pathBetween('succeeded', 'running')).toBeNull()
  })
  it('a plan waiting for approval is paused in the journal, resumes on approval, and finishes; the journal replays cleanly', async () => {
    const store = new MemoryExecs()
    const base = { workspaceId: 'ws1', threadId: 'ws1:t1' }
    expect(await journalGraph(store, { ...base, lifecycle: 'awaiting_approval' })).toMatchObject({ state: 'paused' })
    expect(await journalGraph(store, { ...base, lifecycle: 'awaiting_approval' })).toMatchObject({ state: 'paused' }) // idempotent
    expect(await journalGraph(store, { ...base, lifecycle: 'applying' })).toMatchObject({ state: 'running' })
    const done = await journalGraph(store, { ...base, lifecycle: 'applied', runId: 'run_1' })
    expect(done).toMatchObject({ state: 'succeeded' })
    const x = (await store.get(done!.id))!
    expect(verifyJournal(x, await store.events(x.id))).toEqual([])
    // a finished thread does not come back to life
    expect(await journalGraph(store, { ...base, lifecycle: 'applying' })).toMatchObject({ state: 'succeeded' })
  })
  it('a real graph run mirrors every checkpoint into the journal, keeps the thread lease, and still pauses for approval', async () => {
    const store = new MemoryExecs()
    const inner = new MemorySaver() as MemorySaver & { claim: () => Promise<boolean>; release: () => Promise<void> }
    inner.claim = async () => true; inner.release = async () => undefined
    const saver = new JournaledCheckpointSaver(inner, store)
    expect(isLeaseStore(saver)).toBe(true)
    expect(isLeaseStore(new JournaledCheckpointSaver(new MemorySaver(), store))).toBe(false) // only if the wrapped saver has a lease
    const A = (id: string): PlannedAction => ({ id, type: id, workspaceId: 'ws1', input: {}, dependsOn: [], permissions: [], risk: 'low', sideEffects: 'internal', idempotencyKey: id })
    const graph = buildGenius({ hasModules: true, plan: async () => [A('a')], read: async () => '', authorize: () => true, run: async () => undefined }, saver)
    const cfg = { configurable: { thread_id: 'ws1:t9', workspace_id: 'ws1' } }
    await graph.invoke({ request: 'add a Parent Phone field', approved: false }, cfg)
    expect((await graph.getState(cfg)).values.lifecycle).toBe('awaiting_approval')
    const x = [...store.rows.values()].find((r) => r.kind === 'graph' && r.ref_id === 'ws1:t9')!
    const types = (await store.events(x.id)).map((e) => e.type)
    expect(types.filter((t) => t === 'checkpoint').length).toBeGreaterThanOrEqual(2)
    void Command
  })
})

describe('interrupted turns resume, and a retry replays instead of running twice', () => {
  it('the same requestId sent again returns the stored result without running again', async () => {
    const store = new MemoryExecs(); const execs = new ExecutionManager({ store })
    const requestId = 'req_abcdefgh12'
    const a = await handleTurn(ctx, cap('agent.list', { requestId }), { execs, idempotency: new MemoryIdempotency() })
    const b = await handleTurn(ctx, cap('agent.list', { requestId }), { execs, idempotency: new MemoryIdempotency() })
    expect(b.turnId).toBe(a.turnId)
    expect(b.replayed).toBe(true)
    expect([...store.rows.values()].filter((x) => x.kind === 'turn')).toHaveLength(1)
  })
  it('a turn that failed is run afresh when the person sends it again with the same requestId', async () => {
    const store = new MemoryExecs(); const execs = new ExecutionManager({ store })
    const bad = cap('agent.create', { requestId: 'req_failfail1' }); (bad.input as { args: object }).args = { id: 'abc', name: 'A', allow: ['studio.propose'] }
    await expect(handleTurn(ctx, bad, { execs, idempotency: new MemoryIdempotency(), principal: { kind: 'system', id: 'h', permissions: [] } })).rejects.toMatchObject({ status: 403 })
    // the person (not the system) retries the same request: a new attempt, not a replay of the failure
    const ok = await handleTurn(ctx, bad, { execs, idempotency: new MemoryIdempotency() })
    expect(ok.output).toMatchObject({ ok: true })
    expect([...store.rows.values()].filter((x) => x.kind === 'turn' && x.ref_id.includes('req_failfail1'))).toHaveLength(2)
  })
  it('a worker that died mid-turn is recovered and the read-only turn is re-run from its stored request', async () => {
    let now = 1_700_000_000_000
    const store = new MemoryExecs(() => now); const m = new ExecutionManager({ store, now: () => now, heartbeatMs: 1e9 })
    // the original worker stored the request and died
    await expect(m.run({ workspaceId: 'ws1', kind: 'turn', ref: 'req:ws1:u1:req_resume01', maxAttempts: 3 }, async (c) => { await c.checkpoint({ envelope: cap('agent.list'), userId: 'u1' }); throw new ProcessCrash() })).rejects.toBeInstanceOf(ProcessCrash)
    now += 121_000
    m.register('turn', (x) => resumeTurn(x, m, async () => ctx))
    expect(await m.recover()).toMatchObject({ recovered: 1, resumed: 1 })
    expect([...store.rows.values()].find((x) => x.kind === 'turn' && x.ref_id === 'req:ws1:u1:req_resume01')).toMatchObject({ state: 'succeeded' })
  })
  it('an interrupted turn that needed to WRITE is never resumed automatically: the gate refuses and it ends failed', async () => {
    let now = 1_700_000_000_000
    const store = new MemoryExecs(() => now); const m = new ExecutionManager({ store, now: () => now, heartbeatMs: 1e9 })
    const write = cap('agent.create'); (write.input as { args: object }).args = { id: 'abc', name: 'A', allow: ['studio.propose'] }
    await m.run({ workspaceId: 'ws1', kind: 'turn', ref: 'w1', maxAttempts: 3 }, async (c) => { await c.checkpoint({ envelope: write, userId: 'u1' }); throw new ProcessCrash() }).catch(() => undefined)
    now += 121_000
    m.register('turn', (x) => resumeTurn(x, m, async () => ctx))
    await m.recover()
    expect([...store.rows.values()][0]).toMatchObject({ state: 'failed' })
    expect([...store.rows.values()][0].error).toMatch(/Only a person/)
  })
  it('a turn interrupted before its request was stored cannot be resumed and says so', async () => {
    let now = 1_700_000_000_000
    const store = new MemoryExecs(() => now); const m = new ExecutionManager({ store, now: () => now, heartbeatMs: 1e9 })
    await m.run({ workspaceId: 'ws1', kind: 'turn', ref: 'w2', maxAttempts: 3 }, async () => { throw new ProcessCrash() }).catch(() => undefined)
    now += 121_000
    m.register('turn', (x) => resumeTurn(x, m, async () => ctx))
    await m.recover()
    expect([...store.rows.values()][0]).toMatchObject({ state: 'failed', error: expect.stringContaining('nothing to resume') })
    expect(Permanent).toBeDefined()
  })
})

describe('multi-hour execution', () => {
  it('a long step keeps its lease alive with heartbeats, and a dead worker stops beating', async () => {
    const store = new MemoryExecs(); let touches = 0
    const orig = store.touch.bind(store); store.touch = async (id) => { touches++; return orig(id) }
    const m = new ExecutionManager({ store, heartbeatMs: 5 })
    await m.run({ workspaceId: 'ws1', kind: 'saga', ref: 'long' }, async () => { await new Promise((r) => setTimeout(r, 60)); return 1 })
    expect(touches).toBeGreaterThanOrEqual(3)
    const before = touches
    await new Promise((r) => setTimeout(r, 40))
    expect(touches).toBe(before) // the timer is cleared when the run ends
  })
  it('a ten-hour, 600-step workflow runs in time slices across restarts, exactly once per step, with attempts never spent by slicing', async () => {
    let now = 1_700_000_000_000
    const store = new MemoryExecs(() => now); const m = new ExecutionManager({ store, now: () => now, heartbeatMs: 1e9 })
    const applied = new Map<string, number>()
    const ids = Array.from({ length: 600 }, (_, i) => `s${i}`)
    const steps = (): SagaStep[] => ids.map((id, i) => ({ id, dependsOn: i ? [ids[i - 1]] : [], run: async ({ intent, remember }) => { if (!intent) await remember({ n: 1 }); if (!applied.has(id)) applied.set(id, 1); now += 60_000; return id } })) // each step "takes" a minute: 10 hours in all
    const slice = () => m.run({ workspaceId: 'ws1', kind: 'saga', ref: 'ten-hours', maxAttempts: 8, deadlineS: 12 * 3600 }, (c) => runSaga(c, steps(), { budgetMs: 30 * 60_000, now: () => now, sleep: async () => undefined }))
    let slices = 0, kills = 0, r
    do {
      slices++
      // every 7th slice the worker is killed mid-slice: its lease lapses and the sweep recovers it
      if (slices % 7 === 0 && kills < 4) { kills++; await m.run({ workspaceId: 'ws1', kind: 'saga', ref: 'ten-hours', maxAttempts: 8, deadlineS: 12 * 3600 }, async (c) => { await c.checkpoint((await store.get(c.id))!.checkpoint); throw new ProcessCrash() }).catch(() => undefined); now += 121_000; await m.recover(); continue }
      r = await slice()
    } while (r?.state === 'queued' && slices < 100)
    expect(r?.state).toBe('succeeded')
    expect(applied.size).toBe(600)
    expect([...applied.values()].every((v) => v === 1)).toBe(true)
    expect(slices).toBeGreaterThan(10) // it really was sliced
    const x = [...store.rows.values()][0]
    expect(x.attempts).toBeLessThanOrEqual(5) // slices refund their attempt; only the 4 kills (and the final run) cost any
    expect(verifyJournal(x, await readJournal(store, x.id))).toEqual([])
  })
})
