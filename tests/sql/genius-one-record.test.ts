import { beforeAll, describe, expect, it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import { compileSchemaOps, needsFullAccess, pinToOneRecord, previewSchemaOps, runSchemaPlan, verifySchemaAction, type SchemaOp } from '#/server/genius/schemaOps'
import { rowsFromOps } from '#/genius/present/changes'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** A change to one record is an ordinary edit; a change to many is complete or refused, never quietly cut short. Real migrations, local database. */
const WS = 'ws_one'
const N = 1203
let db: TestDb, repo: CrmRepository
const bulk = (o: Partial<Extract<SchemaOp, { op: 'records.bulk' }>>): SchemaOp => ({ id: 'b1', op: 'records.bulk', moduleId: 'customers', where: [], action: 'update', ...o }) as SchemaOp
const all = async (where: unknown[] = []) => (await repo.queryRecords(WS, 'customers', { where, limit: 1 })).total

beforeAll(async () => {
  db = await createTestDb()
  const owner = await db.addUser('one@example.com')
  repo = new CrmRepository(rpcClient(db, { user: owner }))
  await repo.createWorkspace({ id: WS, name: 'One' } as never)
  await repo.upsertModule(WS, { id: 'customers', name: 'Customers', fields: [{ id: 'name', label: 'Name', type: 'shortText' }, { id: 'city', label: 'City', type: 'shortText' }, { id: 'code', label: 'Code', type: 'shortText' }] } as never, null)
  for (let i = 0; i < N; i++) await repo.createRecord(WS, { id: `r${i}`, moduleId: 'customers', data: { name: `C${i}`, city: 'Lahore', code: `k${i % 1200}` } })
  await repo.createRecord(WS, { id: 'sara', moduleId: 'customers', data: { name: 'Sara', city: 'Karachi' } })
}, 180_000)

describe('one record', () => {
  it('a condition that fits exactly one record becomes an edit of that record: no Full access, still a card, with its name and its old value', async () => {
    const [op] = await pinToOneRecord(repo, WS, [bulk({ where: [{ field: 'name', op: 'equals', value: 'Sara' }], set: { city: 'Sialkot' } })])
    expect(op).toMatchObject({ recordId: 'sara', recordLabel: 'Sara', was: { city: 'Karachi' } })
    expect(needsFullAccess(op)).toBeNull()
    expect((await previewSchemaOps(repo, WS, [op])).join(' ')).toMatch(/Sara/)
    const rows = rowsFromOps([op], { modules: [{ id: 'customers', name: 'Customers', fields: [{ id: 'city', label: 'City', type: 'shortText' }] }] })
    expect(rows).toEqual([expect.objectContaining({ target: 'Sara', property: 'City', before: 'Karachi', after: 'Sialkot' })])
    // another record that starts to fit before Apply is not touched
    await repo.createRecord(WS, { id: 'sara2', moduleId: 'customers', data: { name: 'Sara', city: 'Multan' } })
    const r = await runSchemaPlan(repo, WS, compileSchemaOps([op], WS))
    expect(r.lifecycle).toBe('applied')
    expect((await repo.getRecord(WS, 'sara')).data.city).toBe('Sialkot')
    expect((await repo.getRecord(WS, 'sara2')).data.city).toBe('Multan')
  })
  it('many, none, "all", archiving and removing keep the Full access switch, whatever the plan claims about itself', async () => {
    for (const o of [
      bulk({ where: [{ field: 'city', op: 'equals', value: 'Lahore' }], set: { city: 'X' } }), bulk({ where: [{ field: 'name', op: 'equals', value: 'nobody' }], set: { city: 'X' } }), bulk({ set: { city: 'X' } }),
      bulk({ where: [{ field: 'name', op: 'equals', value: 'C1' }], action: 'archive' }), bulk({ recordId: 'not-there', recordLabel: 'Sara', set: { city: 'X' } }),
    ]) {
      const [op] = await pinToOneRecord(repo, WS, [o])
      expect(op).not.toHaveProperty('recordId')
      expect(needsFullAccess(op)).toMatch(/many records/)
    }
  })
  it('two steps on one record in a plan with others stay one approval, and only the big one is gated', async () => {
    const ops = await pinToOneRecord(repo, WS, [bulk({ where: [{ field: 'name', op: 'equals', value: 'C5' }], set: { city: 'A' } }), bulk({ id: 'b2', where: [{ field: 'city', op: 'equals', value: 'Lahore' }], set: { city: 'B' } })])
    expect(ops.map((o) => !!needsFullAccess(o))).toEqual([false, true])
  })
  it('a record that was deleted before Apply is an error, not a success', async () => {
    const [op] = await pinToOneRecord(repo, WS, [bulk({ where: [{ field: 'name', op: 'equals', value: 'C7' }], set: { city: 'Z' } })])
    const row = await repo.getRecord(WS, 'r7')
    await repo.writeRecord(WS, { op: 'delete', id: 'r7', expectedVersion: row.version })
    const r = await runSchemaPlan(repo, WS, compileSchemaOps([op], WS))
    expect(r.lifecycle).toBe('failed')
  })
})

describe('many records', () => {
  it('every record that fits is changed, also past the 500 the database returns at once', async () => {
    const before = await all([{ field: 'city', op: 'equals', value: 'Lahore' }])
    expect(before).toBeGreaterThan(1000)
    const op = bulk({ where: [{ field: 'city', op: 'equals', value: 'Lahore' }], set: { city: 'Lahore City' } })
    expect((await previewSchemaOps(repo, WS, [op])).join(' ')).toContain(`${before} records`)
    expect((await runSchemaPlan(repo, WS, compileSchemaOps([op], WS))).lifecycle).toBe('applied')
    expect(await all([{ field: 'city', op: 'equals', value: 'Lahore' }])).toBe(0)
    expect(await all([{ field: 'city', op: 'equals', value: 'Lahore City' }])).toBe(before)
  }, 60_000)
  it('the read-back sees a record beyond the first page that was not changed', async () => {
    const [a] = compileSchemaOps([bulk({ where: [], set: { city: 'Lahore City' } })], WS)
    expect(await verifySchemaAction(repo, WS, a)).toBe(false) // Sara, Sara 2 and C5 are elsewhere
  })
  it('duplicates are found wherever they are', async () => {
    const op: SchemaOp = { id: 'd', op: 'records.dedupe', moduleId: 'customers', matchFieldId: 'code' }
    const [a] = compileSchemaOps([op], WS)
    expect(await verifySchemaAction(repo, WS, a)).toBe(false)
    expect((await runSchemaPlan(repo, WS, [a])).lifecycle).toBe('applied')
    const live = await repo.queryRecords(WS, 'customers', { where: [], includeArchived: false, limit: 1 })
    expect(live.total).toBe(N + 2 - 1 - 3) // r7 deleted, three copies archived
  }, 60_000)
})
