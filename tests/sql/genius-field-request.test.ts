import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { classifyTurn } from '#/genius/intelligence/conversationGate'
import { actionRequest } from '#/genius/intelligence/chatAction'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore, type GrantDeps } from '#/server/execution/grants'
import { handleGeniusExecute, type ExecuteDeps, type GeniusExecuteBody } from '#/server/genius/execute'
import { proposeOps, type ProposeModel } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** The exact message a person sent, typos included, from the words to the saved fields, on a real Postgres (PGlite). */
const REQUEST = 'make dropdown sttaus field active , disbale in customers .\nadd description field and date .'
const SECRET = 'test-signing-secret-0123456789abcdef-xyz'
const WS = 'ws_fields'

describe('adding several fields to one module', () => {
  let db: TestDb, owner = '', repo: CrmRepository, grants: GrantDeps
  let asked = 0
  let reply: () => unknown = () => []
  const model: ProposeModel = async () => { asked++; return { content: JSON.stringify(reply()) } }
  const deps = async (): Promise<ExecuteDeps> => ({
    repo, userId: owner, grants, secret: SECRET, hasModules: true, knownNames: ['Customers'], answer: async () => 'read',
    propose: (request) => proposeOps({ request, shape: { modules: [] }, model }),
    proposeScoped: (a) => proposeOps({ ...a, model }),
    runtime: { wanted: 'inline' }, checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')),
  })
  const run = async (body: Partial<GeniusExecuteBody> & { request: string }) => handleGeniusExecute(await deps(), { workspaceId: WS, ...body })
  const fields = async () => (await repo.getModule(WS, 'customers')).fields as unknown as { id: string; label: string; type: string; options?: { label: string }[] }[]

  beforeAll(async () => {
    db = await createTestDb()
    owner = await db.addUser('fields@example.com')
    repo = new CrmRepository(rpcClient(db, { user: owner }))
    await repo.ensurePersonalWorkspace(WS, 'Fields')
    grants = { store: new RunStore(rpcClient(db, 'service_role')), repoFor: (u) => new CrmRepository(rpcClient(db, { user: u })) }
    await repo.upsertModule(WS, { id: 'customers', name: 'Customers', fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }] }, null)
  }, 120_000)
  afterAll(async () => db?.close())

  it('is read as a change to the design, not as a question and not as a record change', () => {
    expect(classifyTurn(REQUEST, { hasModules: true, knownNames: ['Customers'] })).toMatchObject({ mutating: true, route: 'write' })
    expect(actionRequest(REQUEST)).toBeNull()
  })

  it('plans Status (Active, Disabled), Description (long text) and Date (date), even when the model is no help', async () => {
    reply = () => []
    const p = await run({ request: REQUEST })
    expect(p.lifecycle).toBe('awaiting_approval')
    const added = (p.ops ?? []).filter((o): o is Extract<SchemaOp, { op: 'field.add' }> => o.op === 'field.add').map((o) => ({ module: o.moduleId, label: o.field.label, type: o.field.type, options: o.field.options?.map((x) => x.label) }))
    expect(added).toEqual([
      { module: 'customers', label: 'Status', type: 'dropdown', options: ['Active', 'Disabled'] },
      { module: 'customers', label: 'Description', type: 'longText', options: undefined },
      { module: 'customers', label: 'Date', type: 'date', options: undefined },
    ])
    expect((await fields()).map((f) => f.label)).toEqual(['Name'])

    const done = await run({ request: REQUEST, threadId: p.threadId, planHash: p.planHash, decision: 'approve' })
    expect(done.actions.map((a) => [a.status, a.error])).toEqual([['done', undefined], ['done', undefined], ['done', undefined]])
    expect(done.lifecycle).toBe('applied')
    expect((await fields()).map((f) => [f.label, f.type])).toEqual([['Name', 'shortText'], ['Status', 'dropdown'], ['Description', 'longText'], ['Date', 'date']])
    expect((await fields())[1].options?.map((o) => o.label)).toEqual(['Active', 'Disabled'])
  })

  it('asking for the same fields again adds no second copy and says they are there', async () => {
    const before = await fields()
    await expect(run({ request: REQUEST })).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/already/i) })
    expect(await fields()).toEqual(before)
  })

  it('several fields the model proposes for one module are all saved (they used to race on the module version)', async () => {
    await repo.upsertModule(WS, { id: 'vendors', name: 'Vendors', fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }] }, null)
    const add = (id: string) => ({ id: `op_${id}`, op: 'field.add', moduleId: 'vendors', field: { id, label: id.toUpperCase(), type: 'shortText' } })
    reply = () => [add('aa'), add('bb'), add('cc'), add('dd')]
    const p = await run({ request: 'the vendors module needs fields aa, bb, cc and dd, please add these fields to vendors' })
    const done = await run({ request: 'x', threadId: p.threadId, planHash: p.planHash, decision: 'approve' })
    expect(done.actions.map((a) => a.status)).toEqual(['done', 'done', 'done', 'done'])
    expect(((await repo.getModule(WS, 'vendors')).fields as unknown as { id: string }[]).map((f) => f.id)).toEqual(['name', 'aa', 'bb', 'cc', 'dd'])
    expect(asked).toBeGreaterThan(0)
  })
})
