import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore, type GrantDeps } from '#/server/execution/grants'
import { approvalStatus } from '#/server/genius/approvalState'
import { handleGeniusExecute, type ExecuteDeps, type GeniusExecuteBody } from '#/server/genius/execute'
import { proposeOps } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** One persisted approval: every surface reads the same state, and an interrupted run continues instead of starting over or getting stuck. */
const SECRET = 'test-signing-secret-0123456789abcdef-xyz'
const WS = 'ws_state'
const mod = (id: string): SchemaOp => ({ id, op: 'module.create', module: { id, name: id, fields: [{ id: 'name', label: 'Name', type: 'shortText' }] } }) as SchemaOp

describe('the persisted state of an approval', () => {
  let db: TestDb, owner = '', other = '', repo: CrmRepository
  let ops: SchemaOp[] = []
  let crashAfter = Infinity
  const store = () => {
    const s = new RunStore(rpcClient(db, 'service_role'))
    let n = 0
    // the worker "dies" after recording so many steps: every later call of this run throws, as it would when the process is gone
    s.recordAction = async (...a) => { if (n >= crashAfter) throw new Error('worker gone'); n++; return RunStore.prototype.recordAction.apply(s, a) }
    return s
  }
  const deps = (over: Partial<ExecuteDeps> = {}): ExecuteDeps => ({
    repo, userId: owner, grants: { store: store(), repoFor: (u) => new CrmRepository(rpcClient(db, { user: u })) } satisfies GrantDeps, secret: SECRET, hasModules: true, knownNames: [], answer: async () => 'read',
    propose: async () => ops, proposeScoped: (a) => proposeOps({ ...a, model: async () => ({ content: JSON.stringify(ops) }) }),
    runtime: { wanted: 'inline' }, checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')), ...over,
  })
  const run = (body: Partial<GeniusExecuteBody> & { request: string }, over: Partial<ExecuteDeps> = {}) => handleGeniusExecute(deps(over), { workspaceId: WS, ...body })
  const plan = async (xs: SchemaOp[]) => { ops = xs; const p = await run({ request: `Create ${xs.length} modules: ${xs.map((x) => x.id).join(', ')}` }); return { threadId: p.threadId!, planHash: p.planHash! } }
  const state = (at: { threadId: string; planHash: string }, userId = owner) => approvalStatus({ repo, userId, checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')) }, { workspaceId: WS, ...at })
  const count = async (id: string) => (await db.q<{ n: number }>(`select count(*)::int as n from public.crm_modules where id = '${id}'`))[0].n

  beforeAll(async () => {
    db = await createTestDb()
    owner = await db.addUser('state@example.com')
    other = await db.addUser('state-other@example.com')
    repo = new CrmRepository(rpcClient(db, { user: owner }))
    await repo.ensurePersonalWorkspace(WS, 'State')
  }, 120_000)
  afterAll(async () => db?.close())

  it('goes from waiting to applied, and says so to anyone who asks again; reading it changes nothing', async () => {
    const at = await plan([mod('aone')])
    expect((await state(at)).phase).toBe('awaiting_approval')
    expect((await state(at)).phase).toBe('awaiting_approval')
    expect(await count('aone')).toBe(0)
    await run({ request: 'x', ...at, decision: 'approve' })
    const s = await state(at)
    expect(s).toMatchObject({ phase: 'applied', planVersion: 1, report: { counts: { missing: 0, failed: 0 } } })
    expect(s.actions).toEqual([expect.objectContaining({ id: 'aone', status: 'done' })])
  })

  it('is cancelled, expired, replaced or unknown when it is, and another person learns nothing', async () => {
    const c = await plan([mod('cone')])
    await run({ request: 'x', ...c, decision: 'cancel' })
    expect((await state(c)).phase).toBe('cancelled')
    ops = [mod('eone')]
    const e = await run({ request: 'Create a eone module' }, { approvalTtlMs: 600 })
    await new Promise((r) => setTimeout(r, 800))
    expect((await state({ threadId: e.threadId!, planHash: e.planHash! })).phase).toBe('expired')
    const v1 = await plan([mod('vone')])
    await run({ request: 'x', ...v1, decision: 'edit', ops: [mod('vone'), mod('vtwo')] })
    expect((await state(v1)).phase).toBe('superseded')
    expect((await state({ threadId: 'nope', planHash: 'a'.repeat(64) })).phase).toBe('not_found')
    expect(await state(v1, other)).toMatchObject({ phase: 'not_found', actions: [] })
  })

  it('while a worker holds the plan it reads "applying"', async () => {
    const at = await plan([mod('lone')])
    const lease = new RpcCheckpointSaver(rpcClient(db, 'service_role'))
    await lease.claim(`${WS}:${at.threadId}`, 'worker', 60, WS)
    expect((await state(at)).phase).toBe('applying')
    await lease.release(`${WS}:${at.threadId}`, 'worker')
    expect((await state(at)).phase).toBe('awaiting_approval')
  })

  it('a worker that dies half way leaves an interrupted plan; approving again finishes it, with nothing made twice', async () => {
    const at = await plan([mod('ione'), mod('itwo'), mod('ithree')])
    crashAfter = 1
    await expect(run({ request: 'x', ...at, decision: 'approve' })).rejects.toThrow()
    crashAfter = Infinity
    const mid = await state(at)
    expect(mid.phase).toBe('interrupted')
    const done = await run({ request: 'x', ...at, decision: 'approve' })
    expect(done.lifecycle).toBe('applied')
    expect(done.actions.map((a) => a.status)).toEqual(['done', 'done', 'done'])
    for (const id of ['ione', 'itwo', 'ithree']) expect(await count(id)).toBe(1)
    expect((await state(at)).phase).toBe('applied')
    await expect(run({ request: 'x', ...at, decision: 'approve' })).rejects.toMatchObject({ code: 'approval_already_used' })
  })

  it('an interrupted plan cannot be continued by someone else or with another hash', async () => {
    const at = await plan([mod('xone')])
    crashAfter = 0
    await expect(run({ request: 'x', ...at, decision: 'approve' })).rejects.toThrow()
    crashAfter = Infinity
    await expect(run({ request: 'x', ...at, planHash: 'b'.repeat(64), decision: 'approve' })).rejects.toMatchObject({ code: 'plan_changed' })
    await expect(run({ request: 'x', ...at, decision: 'approve' }, { userId: other })).rejects.toMatchObject({ code: 'forbidden' })
  })
})
