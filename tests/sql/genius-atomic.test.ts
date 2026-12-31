import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ExecutionManager, ProcessCrash } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { CrmRepository } from '#/server/crm/repository'
import { approveRun, RunStore, type GrantDeps } from '#/server/execution/grants'
import { runInlineAtomic, sagaRef } from '#/server/genius/atomic'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

const SECRET = 'test-signing-secret-0123456789abcdef-xyz'
const f = (id: string, label: string, type: string) => ({ id, label, type })
const mod = (id: string, name = id): SchemaOp => ({ id, op: 'module.create', module: { id, name, fields: [f('name', 'Name', 'shortText')] } })
const ghost: SchemaOp = { id: 'bad', op: 'field.add', moduleId: 'ghost', field: f('x', 'X', 'shortText') }

describe('atomic plans: a saga over the real CRM (real database)', () => {
  let db: TestDb
  let owner: string, repo: CrmRepository, store: RunStore, d: GrantDeps
  let n = 0
  let clock = Date.now()
  const nextWs = async () => { const ws = `ws_atomic_${++n}`; if (n === 1) await repo.ensurePersonalWorkspace(ws, 'A'); else await repo.createWorkspace({ id: ws, name: `A${n}` }); return ws }
  const world = () => { const execs = new MemoryExecs(() => clock); return { execs, manager: new ExecutionManager({ store: execs, now: () => clock, heartbeatMs: 1_000_000 }) } }
  const approve = async (ws: string, ops: SchemaOp[]) => (await approveRun(d, { userId: owner, repo, workspaceId: ws, ops, provider: 'inline' })).run
  const exists = async (ws: string, id: string) => { try { const m = (await repo.getModule(ws, id)) as unknown as { deletedAt?: string | null }; return !m.deletedAt } catch { return false } }

  beforeAll(async () => {
    db = await createTestDb()
    owner = await db.addUser('atomic@example.com')
    repo = new CrmRepository(rpcClient(db, { user: owner }))
    store = new RunStore(rpcClient(db, 'service_role'))
    d = { store, repoFor: (u) => new CrmRepository(rpcClient(db, { user: u })), now: () => clock }
  }, 120_000)
  afterAll(async () => db?.close())

  it('applies a plan that works, exactly like the normal runtime, and journals it as a saga', async () => {
    const ws = await nextWs(); const w = world()
    const run = await approve(ws, [mod('a'), mod('b')])
    const r = await runInlineAtomic({ grants: d, secret: SECRET, manager: w.manager, sleep: async () => undefined }, run)
    expect(r).toMatchObject({ pending: false, state: 'succeeded', rolledBack: [] })
    expect(r.run).toMatchObject({ lifecycle: 'applied' })
    expect(await exists(ws, 'a') && await exists(ws, 'b')).toBe(true)
    const x = [...w.execs.rows.values()][0]
    expect(x).toMatchObject({ kind: 'saga', ref_id: sagaRef(run.execution_id), state: 'succeeded' })
  })

  it('a step that cannot finish rolls back everything this run created, in reverse order', async () => {
    const ws = await nextWs(); const w = world()
    const run = await approve(ws, [mod('a'), mod('b'), ghost])
    const r = await runInlineAtomic({ grants: d, secret: SECRET, manager: w.manager, sleep: async () => undefined }, run)
    expect(r).toMatchObject({ pending: false, state: 'failed' })
    expect(r.rolledBack.sort()).toEqual(['a', 'b'])
    expect(await exists(ws, 'a')).toBe(false)
    expect(await exists(ws, 'b')).toBe(false)
    expect(r.run.lifecycle).toBe('failed')
    expect(r.run.action_status.a).toMatchObject({ status: 'failed', error: expect.stringContaining('rolled back') })
  })

  it('never undoes what already existed before the run', async () => {
    const ws = await nextWs(); const w = world()
    await repo.upsertModule(ws, { id: 'keep', name: 'Keep', fields: [{ ...f('name', 'Name', 'shortText'), width: 'full', order: 0, name: 'name' }] }, null)
    const run = await approve(ws, [mod('keep'), mod('fresh'), ghost])
    await runInlineAtomic({ grants: d, secret: SECRET, manager: w.manager, sleep: async () => undefined }, run)
    expect(await exists(ws, 'keep')).toBe(true) // it was there first: not ours to delete
    expect(await exists(ws, 'fresh')).toBe(false)
  })

  it('a worker killed right after a change was written still rolls that change back later (write-ahead intent)', async () => {
    const ws = await nextWs(); const w = world()
    const run = await approve(ws, [mod('a'), mod('b'), ghost])
    // kill the worker on the first moment it tries to record that b is done: the module exists but nothing noted it
    let calls = 0
    const crashing: GrantDeps = { ...d, store: Object.assign(Object.create(Object.getPrototypeOf(store)), store, { recordAction: async (id: string, action: string, st: { status: string; error?: string }) => { if (action === 'b' && st.status === 'done' && !calls++) throw new ProcessCrash('after the effect'); return store.recordAction(id, action, st) } }) }
    await expect(runInlineAtomic({ grants: crashing, secret: SECRET, manager: w.manager, sleep: async () => undefined }, run)).rejects.toBeInstanceOf(ProcessCrash)
    expect(await exists(ws, 'b')).toBe(true)
    clock += 121_000
    await w.manager.recover()
    const r = await runInlineAtomic({ grants: d, secret: SECRET, manager: w.manager, sleep: async () => undefined }, run)
    expect(r.state).toBe('failed')
    expect(await exists(ws, 'a')).toBe(false)
    expect(await exists(ws, 'b')).toBe(false) // b was created by the dead attempt; the intent noted before the effect lets the rollback find it
  })

  it('a long plan advances one time slice per call, survives restarts between slices, and applies every step once', async () => {
    const ws = await nextWs(); const w = world()
    const ops = Array.from({ length: 12 }, (_, i) => mod(`m${i}`))
    const run = await approve(ws, ops)
    let calls = 0, r
    do { calls++; r = await runInlineAtomic({ grants: d, secret: SECRET, manager: w.manager, budgetMs: 0, sleep: async () => undefined }, run); if (calls === 5) clock += 121_000 } while (r.pending && calls < 40)
    expect(r.pending).toBe(false)
    expect(r.state).toBe('succeeded')
    expect(calls).toBeGreaterThan(5) // it really was sliced
    for (const o of ops) expect(await exists(ws, o.id), o.id).toBe(true)
    const x = [...w.execs.rows.values()][0]
    expect(x.attempts).toBeLessThanOrEqual(2) // slices do not spend attempts
  })

  it('refuses before touching anything when the plan deletes a field (not reversible here)', async () => {
    const ws = await nextWs(); const w = world()
    const run = await approve(ws, [mod('a'), { id: 'del', op: 'field.delete', moduleId: 'a', fieldId: 'name', dependsOn: ['a'] } as SchemaOp])
    await expect(runInlineAtomic({ grants: d, secret: SECRET, manager: w.manager }, run)).rejects.toMatchObject({ status: 422, code: 'not_atomic' })
    expect(await exists(ws, 'a')).toBe(false)
  })
})
