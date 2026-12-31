import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore } from '#/server/execution/grants'
import { handleGeniusExecute, type ExecuteDeps, type GeniusExecuteBody } from '#/server/genius/execute'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** Work that stops half way, and "many" that turns out to be one, from the message to the rows, on the real migrations. */
const WS = 'ws_int', N = 60
let db: TestDb, owner = '', repo: CrmRepository
let ops: SchemaOp[] = []
/** the worker disappears after this many record writes, or right after a step was done but before it was noted */
let writesLeft = Infinity, dieBeforeNote = false, writes = 0

const deps = (): ExecuteDeps => {
  const store = new RunStore(rpcClient(db, 'service_role'))
  store.recordAction = async (...a) => { if (dieBeforeNote) throw new Error('worker gone'); return RunStore.prototype.recordAction.apply(store, a) }
  return {
    repo, userId: owner, secret: 'test-signing-secret-0123456789abcdef-xyz', hasModules: true, knownNames: ['Customers'], answer: async () => 'read',
    grants: { store, repoFor: (u) => { const c = rpcClient(db, { user: u }); return new CrmRepository({ rpc: (fn, a) => { if (fn === 'crm_record_write') { if (writesLeft <= 0) throw new Error('worker gone'); writesLeft--; writes++ } return c.rpc(fn, a) } }) } },
    propose: async () => ops, proposeScoped: async () => ops, runtime: { wanted: 'inline' }, checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')),
  }
}
const run = (body: Partial<GeniusExecuteBody> & { request: string }) => handleGeniusExecute(deps(), { workspaceId: WS, ...body })
const approve = (p: { threadId?: string; planHash?: string }) => run({ request: 'x', threadId: p.threadId, planHash: p.planHash, decision: 'approve' })
const count = async (city: string) => (await repo.queryRecords(WS, 'customers', { where: [{ field: 'city', op: 'equals', value: city }], limit: 1 })).total
const bulk = (where: unknown[], city: string) => ({ id: 'b1', op: 'records.bulk', moduleId: 'customers', where, action: 'update', set: { city } }) as SchemaOp

beforeAll(async () => {
  db = await createTestDb()
  owner = await db.addUser('int@example.com')
  repo = new CrmRepository(rpcClient(db, { user: owner }))
  await repo.ensurePersonalWorkspace(WS, 'Int')
  await repo.upsertModule(WS, { id: 'customers', name: 'Customers', fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }, { id: 'city', name: 'city', label: 'City', type: 'shortText', order: 1 }] }, null)
  for (let i = 0; i < N; i++) await repo.createRecord(WS, { id: `r${i}`, moduleId: 'customers', data: { name: `C${i}`, city: 'Lahore' } })
}, 120_000)
afterAll(async () => db?.close())

describe('interrupted', () => {
  it('a bulk change cut off in the middle is not called applied, and the same approval finishes the rest only', async () => {
    ops = [bulk([{ field: 'city', op: 'equals', value: 'Lahore' }], 'Multan')]
    const p = await run({ request: 'change the city of all Lahore customers to Multan', fullAccess: true })
    writesLeft = 25; writes = 0
    const cut = await approve(p).then((r) => r.lifecycle, () => 'gone')
    writesLeft = Infinity
    expect(cut).not.toBe('applied')
    const half = await count('Multan')
    expect(half).toBeGreaterThan(0); expect(half).toBeLessThan(N)
    // a run that ended "failed" offers its rest as a new approval; one that was cut off continues under the same one
    writes = 0
    const again = await approve(p).catch(async () => approve(await run({ request: 'change the city of all Lahore customers to Multan', fullAccess: true })))
    expect(again.lifecycle).toBe('applied')
    expect(await count('Multan')).toBe(N)
    expect(writes).toBe(N - half)
  }, 60_000)

  it('gone after the change but before it was noted: approving again changes nothing twice', async () => {
    ops = [bulk([{ field: 'name', op: 'equals', value: 'C7' }], 'Sialkot')]
    const p = await run({ request: 'change the city of C7 to Sialkot' })
    dieBeforeNote = true; writes = 0
    await expect(approve(p)).rejects.toThrow()
    dieBeforeNote = false
    const v = (await repo.getRecord(WS, 'r7')).version
    expect((await approve(p)).lifecycle).toBe('applied')
    const row = await repo.getRecord(WS, 'r7')
    expect(row).toMatchObject({ data: { city: 'Sialkot' }, version: v })
    expect(await count('Sialkot')).toBe(1)
  }, 60_000)

  it('a plan of several steps keeps what was done and finishes the others once', async () => {
    ops = [
      { id: 'a1', op: 'field.add', moduleId: 'customers', field: { id: 'tier', label: 'Tier', type: 'shortText' } } as SchemaOp,
      { id: 'a2', op: 'records.create', moduleId: 'customers', records: [{ id: 'n1', values: { name: 'New', tier: 'gold' } }], dependsOn: ['a1'] } as SchemaOp,
    ]
    const p = await run({ request: 'add a tier field to customers and add New as gold' })
    dieBeforeNote = true
    await expect(approve(p)).rejects.toThrow()
    dieBeforeNote = false
    expect((await approve(p)).lifecycle).toBe('applied')
    expect((await repo.getModule(WS, 'customers') as unknown as { fields: { id: string }[] }).fields.filter((f) => f.id === 'tier')).toHaveLength(1)
    expect((await repo.queryRecords(WS, 'customers', { where: [{ field: 'name', op: 'equals', value: 'New' }], limit: 5 })).total).toBe(1)
  }, 60_000)
})

describe('"many" that is one', () => {
  it('one new record needs no Full access and is counted as one', async () => {
    ops = [{ id: 'c1', op: 'records.create', moduleId: 'customers', records: [{ id: 'solo', values: { name: 'Solo' } }] } as SchemaOp]
    const p = await run({ request: 'add these customers: Solo' })
    expect(p.lifecycle).toBe('awaiting_approval')
    const done = await approve(p)
    expect(done).toMatchObject({ lifecycle: 'applied', report: { byKind: { record: { planned: 1, built: 1, missing: 0, failed: 0 } } } })
  }, 60_000)
  it('a condition that fits none says so instead of claiming a change', async () => {
    ops = [bulk([{ field: 'name', op: 'equals', value: 'Nobody' }], 'Quetta')]
    const p = await run({ request: 'change the city of all customers named Nobody to Quetta', fullAccess: true }).catch((e: Error) => e)
    const said = p instanceof Error ? p.message : p.response
    expect(said).toMatch(/\b(?:0|no|none|nothing|any)\b/i)
    expect(await count('Quetta')).toBe(0)
  }, 60_000)
})
