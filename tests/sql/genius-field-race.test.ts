import { afterAll, beforeAll, expect, it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import { layers } from '#/genius/plan/dag'
import { compileSchemaOps, runSchemaAction, runSchemaPlan, type SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

const WS = 'ws_race'
let db: TestDb, repo: CrmRepository
const add = (id: string): SchemaOp => ({ id: `op_${id}`, op: 'field.add', moduleId: 'customers', field: { id, label: id.toUpperCase(), type: 'shortText' } }) as SchemaOp
const ids = async () => ((await repo.getModule(WS, 'customers')).fields as unknown as { id: string }[]).map((f) => f.id)

beforeAll(async () => {
  db = await createTestDb()
  const owner = await db.addUser('race@example.com')
  repo = new CrmRepository(rpcClient(db, { user: owner }))
  await repo.ensurePersonalWorkspace(WS, 'Race')
  await repo.upsertModule(WS, { id: 'customers', name: 'Customers', fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }] }, null)
}, 120_000)
afterAll(async () => db?.close())

it('independent operations that rewrite the same module never overwrite or refuse each other', async () => {
  const actions = compileSchemaOps([add('aa'), add('bb'), add('cc')], WS)
  // they stay independent (one failing must not block the others), so they do run at the same time
  expect(layers(actions)).toHaveLength(1)
  const r = await runSchemaPlan(repo, WS, actions)
  expect(r.results.map((x) => [x.id, x.status, x.error])).toEqual([['op_aa', 'done', undefined], ['op_bb', 'done', undefined], ['op_cc', 'done', undefined]])
  expect((await ids()).sort()).toEqual(['aa', 'bb', 'cc', 'name'])
})

it('a field someone else adds at the same moment is kept: the operation reads the module again and retries', async () => {
  let raced = false
  const racing = new Proxy(repo, {
    get(t, k) {
      if (k === 'upsertModule' && !raced) return async (...a: Parameters<CrmRepository['upsertModule']>) => {
        raced = true
        const m = (await t.getModule(WS, 'customers')) as unknown as { version: number; fields: object[] }
        await t.upsertModule(WS, { ...m, fields: [...m.fields, { id: 'manual', name: 'manual', label: 'Manual', type: 'shortText', order: 9 }] }, m.version)
        return t.upsertModule(...a)
      }
      const v = (t as unknown as Record<PropertyKey, unknown>)[k]
      return typeof v === 'function' ? v.bind(t) : v
    },
  })
  await runSchemaAction(racing, WS, compileSchemaOps([add('dd')], WS)[0])
  expect(await ids()).toEqual(expect.arrayContaining(['manual', 'dd']))
})
