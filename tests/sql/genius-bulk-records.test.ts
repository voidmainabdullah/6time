import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore } from '#/server/execution/grants'
import { handleGeniusExecute, type ExecuteDeps, type GeniusExecuteBody } from '#/server/genius/execute'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** "Add these 51 customers" from the message to the saved rows, on a real Postgres (PGlite): one plan, one approval, every entry accounted for. */
const SECRET = 'test-signing-secret-0123456789abcdef-xyz'
const WS = 'ws_bulk'
const mails = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag}${i + 1}@example.com`)

describe('adding a pasted list of customers', () => {
  let db: TestDb, owner = '', repo: CrmRepository
  let crashAfter = Infinity
  let rpcs = 0
  const store = () => {
    const s = new RunStore(rpcClient(db, 'service_role'))
    let n = 0
    s.recordAction = async (...a) => { if (n >= crashAfter) throw new Error('worker gone'); n++; return RunStore.prototype.recordAction.apply(s, a) }
    return s
  }
  const deps = (): ExecuteDeps => ({
    repo, userId: owner, secret: SECRET, hasModules: true, knownNames: ['Customers'], answer: async () => 'read',
    grants: { store: store(), repoFor: (u) => { const c = rpcClient(db, { user: u }); return new CrmRepository({ rpc: (fn, a) => { rpcs++; return c.rpc(fn, a) } }) } },
    // no model is involved in reading a list
    propose: async () => { throw new Error('the model must not be asked') }, proposeScoped: async () => { throw new Error('the model must not be asked') },
    runtime: { wanted: 'inline' }, checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')),
  })
  const run = (body: Partial<GeniusExecuteBody> & { request: string }) => handleGeniusExecute(deps(), { workspaceId: WS, ...body })
  const approve = (p: { threadId?: string; planHash?: string }) => run({ request: 'x', threadId: p.threadId, planHash: p.planHash, decision: 'approve' })
  const saved = async (tag: string) => (await db.q<{ e: string }>(`select data->>'email' as e from public.crm_records where workspace_id = '${WS}' and deleted_at is null and data->>'email' like '${tag}%@%'`)).map((r) => r.e)

  beforeAll(async () => {
    db = await createTestDb()
    owner = await db.addUser('bulk@example.com')
    repo = new CrmRepository(rpcClient(db, { user: owner }))
    await repo.ensurePersonalWorkspace(WS, 'Bulk')
    await repo.upsertModule(WS, { id: 'customers', name: 'Customers', fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }, { id: 'email', name: 'email', label: 'Email', type: 'email', order: 1 }, { id: 'phone', name: 'phone', label: 'Phone', type: 'phone', order: 2, unique: true }] }, null)
  }, 120_000)
  afterAll(async () => db?.close())

  for (const n of [8, 9, 51, 100, 500]) it(`${n} customers: one approval, ${n} saved and read back`, async () => {
    const tag = `n${n}x`
    const p = await run({ request: `add these customers:\n${mails(tag, n).join('\n')}` })
    expect(p).toMatchObject({ lifecycle: 'awaiting_approval', tally: { requested: n, approved: n } })
    expect(await saved(tag)).toHaveLength(0)
    rpcs = 0
    const t = Date.now()
    const done = await approve(p)
    console.info(`[measure] ${n} records: ${rpcs} database calls, ${Date.now() - t} ms (PGlite)`)
    expect(done.lifecycle).toBe('applied')
    expect(done.report!.byKind.record).toEqual({ planned: n, built: n, missing: 0, failed: 0 })
    expect((await saved(tag)).sort()).toEqual(mails(tag, n).sort())
    // well under what one Worker request may make
    expect(rpcs).toBeLessThan(n + 60)
  }, 120_000)

  it('repeats, broken addresses and people already there are named and left out', async () => {
    const p = await run({ request: `add these customers:\n${[...mails('n8x', 3), ...mails('mix', 48), 'mix1@example.com', 'broken@', 'MIX2@example.com'].join('\n')}` })
    expect(p.tally).toEqual({ requested: 54, valid: 51, duplicate: 2, invalid: 1, existing: 3, approved: 48 })
    expect(p.response).toMatch(/broken@/)
    await approve(p)
    expect(await saved('mix')).toHaveLength(48)
    await expect(run({ request: `add these customers:\n${mails('mix', 48).join('\n')}` })).rejects.toMatchObject({ code: 'nothing_to_change' })
  }, 60_000)

  it('interrupted half way, the same approval finishes it and adds nobody twice', async () => {
    const p = await run({ request: `add these customers:\n${mails('cut', 230).join('\n')}` })
    crashAfter = 3
    await expect(approve(p)).rejects.toThrow()
    crashAfter = Infinity
    expect((await saved('cut')).length).toBeLessThanOrEqual(230)
    const done = await approve(p)
    expect(done.lifecycle).toBe('applied')
    const all = await saved('cut')
    expect(all).toHaveLength(230)
    expect(new Set(all).size).toBe(230)
  }, 60_000)

  it('one the database refuses is reported as failed, the others are saved, and only that one is offered again', async () => {
    const line = (i: number) => `P${i}, bad${i}@example.com, +92 300 000000${i === 5 ? 4 : i}`
    const p = await run({ request: `add these customers:\n${[1, 2, 3, 4, 5, 6].map(line).join('\n')}` })
    const done = await approve(p)
    expect(done.lifecycle).toBe('failed')
    expect(done.report!.byKind.record).toMatchObject({ planned: 6, built: 5, failed: 1 })
    expect(await saved('bad')).toHaveLength(5)
    expect(done.repair?.ops).toMatchObject([{ op: 'records.create', records: [{ values: { email: expect.stringMatching(/^bad[45]@/) } }] }])
  }, 60_000)

  it('without a clear module it asks, and Discuss Only plans nothing', async () => {
    await repo.upsertModule(WS, { id: 'vendors', name: 'Vendors', fields: [{ id: 'email', name: 'email', label: 'Email', type: 'email', order: 0 }] }, null)
    await expect(run({ request: `add ${mails('ask', 5).join(', ')}` })).rejects.toMatchObject({ code: 'needs_clarification', message: expect.stringContaining('Vendors') })
    const talk = await run({ request: `add these customers: ${mails('talk', 5).join(', ')}`, discussOnly: true })
    expect(talk.ops).toBeUndefined()
    expect(await saved('talk')).toHaveLength(0)
  })
})
