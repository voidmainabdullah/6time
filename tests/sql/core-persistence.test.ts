import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { planCore, type CoreDeps } from '#/genius/core/core'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { checkOps, type WorkspaceShape } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

const f = (id: string, label: string) => ({ id, label, type: 'shortText' })
const mod = (id: string): SchemaOp => ({ id, op: 'module.create', module: { id, name: id, fields: [f('name', 'Name')] } }) as SchemaOp
const shape = (n = 0): WorkspaceShape => ({ modules: Array.from({ length: n }, (_, i) => ({ id: `m${i}`, name: `Module ${i}`, fields: Array.from({ length: 25 }, (_, j) => ({ id: `f${j}`, label: `Field number ${j}`, type: 'shortText' })) })) })
const REQUEST = 'Create an Accounts module. Add an automation that reminds owners.'
const WF = (moduleId: string): SchemaOp => ({ id: 'w', op: 'workflow.create', workflow: { id: 'w', moduleId, name: 'W', trigger: { type: 'record_created' }, actions: [] } }) as SchemaOp

describe('Genius Core graph: durable runs on a real database', () => {
  let db: TestDb
  beforeAll(async () => { db = await createTestDb() }, 120_000)
  afterAll(async () => db?.close())
  const saver = () => new RpcCheckpointSaver(rpcClient(db, 'service_role')) // a new instance is a restarted process
  const asked: string[] = []
  const deps = (over: Partial<CoreDeps> = {}, s = shape(0)): CoreDeps => ({
    permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape: s,
    propose: (async (a: Parameters<CoreDeps['propose']>[0]) => { asked.push(`${a.scope?.agent}${a.scope?.fix ? '+fix' : ''}`); return a.scope?.agent === 'Schema agent' ? [mod('accounts')] : a.scope?.agent === 'Automation agent' ? [WF('accounts')] : [] }) as CoreDeps['propose'],
    ...over,
  })
  const opts = (thread: string, ws = 'w1', extra = {}) => ({ checkpointer: saver(), threadId: `${ws}:${thread}`, workspaceId: ws, ...extra })

  it('a run killed before it finished resumes after a restart, without asking the finished agents again', async () => {
    asked.length = 0
    let n = 0
    const dying = (ops: SchemaOp[], sh: WorkspaceShape) => { if (++n === 1) throw new Error('worker killed'); return checkOps(ops, sh) }
    await expect(planCore(REQUEST, deps(), dying, opts('t1'))).rejects.toThrow(/worker killed/)
    expect(asked).toEqual(['Schema agent', 'Automation agent'])
    // restart: new process, new saver, same thread id
    const plan = await planCore(REQUEST, deps(), checkOps, opts('t1'))
    expect(plan.run).toEqual({ resumed: true })
    expect(asked).toEqual(['Schema agent', 'Automation agent']) // nothing was asked again
    expect(plan.ops.map((o) => o.id)).toEqual(['accounts', 'w'])
    expect(plan.issues).toEqual([])
  })

  it('an interrupted repair loop recovers and stays within its bound', async () => {
    asked.length = 0
    let checks = 0
    const bad = WF('missing')
    const d = deps({ propose: (async (a: Parameters<CoreDeps['propose']>[0]) => { asked.push(`${a.scope?.agent}${a.scope?.fix ? '+fix' : ''}`); return a.scope?.agent === 'Schema agent' ? [mod('accounts')] : [a.scope?.fix ? WF('accounts') : bad] }) as CoreDeps['propose'] })
    const flaky = (ops: SchemaOp[], sh: WorkspaceShape) => { if (++checks === 2) throw new Error('killed during the second check'); return checkOps(ops, sh) }
    await expect(planCore(REQUEST, d, flaky, opts('t2'))).rejects.toThrow(/killed during/)
    expect(asked).toEqual(['Schema agent', 'Automation agent', 'Automation agent+fix']) // the repair already happened
    const plan = await planCore(REQUEST, d, checkOps, opts('t2'))
    expect(plan.run?.resumed).toBe(true)
    expect(plan.revisions).toBe(1)
    expect(plan.issues).toEqual([])
    expect(asked).toHaveLength(3)
  })

  it('does not resume a checkpoint made for another schema or another request', async () => {
    asked.length = 0
    let n = 0
    const dying = (ops: SchemaOp[], sh: WorkspaceShape) => { if (++n === 1) throw new Error('killed'); return checkOps(ops, sh) }
    await expect(planCore(REQUEST, deps(), dying, opts('t3'))).rejects.toThrow()
    const changed = await planCore(REQUEST, deps({}, shape(1)), checkOps, opts('t3'))
    expect(changed.run).toEqual({ resumed: false, stale: 'schema_changed' })
    expect(asked).toHaveLength(4) // planned again from the start against the new schema
    n = 0
    await expect(planCore(REQUEST, deps(), dying, opts('t3b'))).rejects.toThrow()
    const other = await planCore('Create a Deals module. Add an automation that reminds owners.', deps(), checkOps, opts('t3b'))
    expect(other.run).toMatchObject({ resumed: false, stale: 'request_changed' })
  })

  it('tenant isolation: another workspace cannot read or resume the thread', async () => {
    let n = 0
    await expect(planCore(REQUEST, deps(), () => { if (++n === 1) throw new Error('killed'); return [] }, opts('t4', 'w1'))).rejects.toThrow()
    const rows = await db.q<{ workspace_id: string }>("select workspace_id from public.genius_checkpoints where thread_id = 'w1:t4'")
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => r.workspace_id === 'w1')).toBe(true)
    // another workspace naming the same thread id is refused before anything is read
    await expect(saver().getTuple({ configurable: { thread_id: 'w1:t4', workspace_id: 'w2' } })).rejects.toThrow(/workspace_id/)
    // and the lease function refuses a thread that is not the caller's
    await expect(rpcClient(db, 'service_role').rpc('zedue_ckpt_claim', { p_thread: 'w1:t4', p_owner: 'x', p_ttl_seconds: 60, p_ws: 'w2' })).resolves.toMatchObject({ error: expect.anything() })
    // a planCore call for w2 on w1's thread id cannot read w1's state (it starts fresh or fails, never shows it)
    const sneaky = await planCore(REQUEST, deps(), checkOps, { checkpointer: saver(), threadId: 'w2:t4', workspaceId: 'w2' })
    expect(sneaky.run?.resumed).toBe(false)
  })

  it('two workers cannot run the same thread at once; a dead worker\'s lease expires', async () => {
    const s = saver()
    expect(await s.claim('w1:lease', 'A', 60, 'w1')).toBe(true)
    expect(await s.claim('w1:lease', 'B', 60, 'w1')).toBe(false)
    expect(await s.claim('w1:lease', 'A', 60, 'w1')).toBe(true)
    // a plan for a thread that another live worker holds is refused, and nothing is asked of any agent
    asked.length = 0
    expect(await s.claim('w1:lease3', 'other-worker', 60, 'w1')).toBe(true)
    await expect(planCore(REQUEST, deps(), checkOps, opts('lease3'))).rejects.toMatchObject({ code: 'run_in_progress', status: 409 })
    expect(asked).toEqual([])
    await db.q("update public.genius_checkpoint_leases set expires_at = now() - interval '1 minute' where thread_id = 'w1:lease'")
    expect(await s.claim('w1:lease', 'B', 60, 'w1')).toBe(true)
    await s.release('w1:lease', 'B')
    expect(await s.claim('w1:lease', 'C', 60, 'w1')).toBe(true)
  })

  it('a finished run can be cleaned up, and retention prunes old and surplus checkpoints', async () => {
    const done = await planCore(REQUEST, deps(), checkOps, opts('t6', 'w1', { cleanupOnDone: true }))
    expect(done.issues).toEqual([])
    expect(await db.q("select 1 from public.genius_checkpoints where thread_id = 'w1:t6'")).toEqual([])
    await planCore(REQUEST, deps(), checkOps, opts('t7'))
    const count = async (where = '') => (await db.q<{ n: number }>(`select count(*)::int as n from public.genius_checkpoints ${where}`))[0].n
    const t7 = () => count("where thread_id = 'w1:t7'")
    expect(await t7()).toBeGreaterThan(3)
    const all = await count()
    const pruned = (await rpcClient(db, 'service_role').rpc('zedue_ckpt_prune', { p_max_age: '2 days', p_keep: 2 })).data as number
    expect(await count()).toBe(all - pruned)
    expect(await t7()).toBe(2) // only the newest two of the thread remain
    await db.q("update public.genius_checkpoints set created_at = now() - interval '3 days' where thread_id = 'w1:t7'")
    expect((await rpcClient(db, 'service_role').rpc('zedue_ckpt_prune', { p_max_age: '2 days', p_keep: 20 })).data).toBeGreaterThanOrEqual(2)
    expect(await t7()).toBe(0) // older than the retention window
  })

  it('the state is compact: the workspace schema is not stored in any checkpoint', async () => {
    const big = shape(40)
    const schemaBytes = JSON.stringify(big).length
    await planCore(REQUEST, deps({}, big), checkOps, opts('t8'))
    const rows = await db.q<{ n: number; max: number; total: number }>("select count(*)::int as n, max(length(checkpoint))::int as max, sum(length(checkpoint))::int as total from public.genius_checkpoints where thread_id = 'w1:t8'")
    // eslint-disable-next-line no-console
    console.log(`[state-size] schema ${schemaBytes} bytes; ${rows[0].n} checkpoints, largest ${rows[0].max} bytes, total ${rows[0].total} bytes`)
    expect(rows[0].max).toBeLessThan(schemaBytes / 4)
    expect(rows[0].total).toBeLessThan(schemaBytes)
  })

  it('a checkpoint store that is down does not stop planning', async () => {
    const broken = { getTuple: async () => { throw new Error('checkpoint store error (zedue_ckpt_get)') } } as never
    const plan = await planCore(REQUEST, deps(), checkOps, { checkpointer: new RpcCheckpointSaver({ rpc: async () => ({ data: null, error: { message: 'down' } }) } as never), threadId: 'w1:down', workspaceId: 'w1' })
    expect(plan.run?.checkpointsUnavailable).toBe(true)
    expect(plan.ops.map((o) => o.id)).toEqual(['accounts', 'w'])
    void broken
  })
})
