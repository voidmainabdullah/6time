import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RecordSet, readReference } from '#/genius/intelligence/recordSet'
import { GeniusDataTools } from '#/server/genius/dataTools'
import { answerFromSets, captureSet } from '#/server/genius/recordSets'
import { handleThreads, persistTurn, resetThreadsHealth } from '#/server/genius/threads'
import { CrmRepository } from '#/server/crm/repository'
import type { CrmCtx } from '#/server/crm/context'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** "those leads", "their emails", "the remaining total": exact records and exact sums, always from the database as it is now. Synthetic data only. */
const WS = 'ws_sets'
let db: TestDb, owner = '', outsider = '', repo: CrmRepository
const LEADS: [string, string, string, number | null, string][] = [
  ['l_ada', 'Ada Byron', 'Acme', 50_000.01, 'ada@acme.test'],
  ['l_bo', 'Bo Chen', 'Bravo', 72_500.1, 'bo@bravo.test'],
  ['l_cy', 'Cy Diaz', 'Cobalt', 120_000.2, 'cy@cobalt.test'],
  ['l_di', 'Di Evans', 'Delta', 99_999.99, ''],
  ['l_eq', 'Eq Exactly', 'Edge', 50_000, 'eq@edge.test'],
  ['l_lo', 'Lo Small', 'Little', 1_200, 'lo@little.test'],
  ['l_no', 'No Value', 'Nil', null, 'no@nil.test'],
]
const BIG = ['l_ada', 'l_bo', 'l_cy', 'l_di']
const WHERE = [{ field: 'Deal Value', op: 'greater', value: 50000 }]
const tools = (r = repo) => new GeniusDataTools(r, WS)
/** what the model's own search call does, and the set that is kept from it */
const search = async (args: Record<string, unknown>) => {
  const t = tools(), out = await t.run('find_records', { query: '', limit: 10, ...args })
  if (out.status !== 'ok') throw new Error(JSON.stringify(out))
  return captureSet(t, [{ tool: 'find_records', args: { query: '', limit: 10, ...args }, result: out.result, status: 'succeeded' }])
}
const say = async (text: string, sets: RecordSet[], r = repo) => answerFromSets(tools(r), text, sets)
const write = async (id: string, data: Record<string, unknown>) => repo.writeRecord(WS, { op: 'update', id, data, expectedVersion: (await repo.getRecord(WS, id)).version } as never)
/** what a reload does: the set has been JSON in a stored message and is read back through its schema */
const reloaded = (sets: RecordSet[]) => sets.map((s) => RecordSet.parse(JSON.parse(JSON.stringify(s))))

beforeAll(async () => {
  db = await createTestDb()
  owner = await db.addUser('sets@example.com'); outsider = await db.addUser('sets-out@example.com')
  repo = new CrmRepository(rpcClient(db, { user: owner }), owner)
  await repo.createWorkspace({ id: WS, name: 'Sets' })
  const f = (id: string, label: string, type: string, x = {}) => ({ id, name: id, label, type, ...x })
  await repo.upsertModule(WS, { id: 'leads', name: 'Leads', fields: [f('name', 'Name', 'shortText'), f('company', 'Company', 'shortText'), f('value', 'Deal Value', 'currency', { currency: 'USD' }), f('email', 'Email', 'email'), f('status', 'Status', 'dropdown', { options: [{ id: 'new', label: 'New' }, { id: 'won', label: 'Won' }] })] } as never, null)
  await repo.upsertModule(WS, { id: 'customers', name: 'Customers', fields: [f('name', 'Name', 'shortText'), f('email', 'Email', 'email'), f('status', 'Status', 'shortText')] } as never, null)
  for (const [id, name, company, value, email] of LEADS) await repo.createRecord(WS, { id, moduleId: 'leads', data: { name, company, ...(value === null ? {} : { value }), ...(email ? { email } : {}), status: 'new' } })
  await repo.createRecord(WS, { id: 'c_sara', moduleId: 'customers', data: { name: 'Sara Khan', email: 'sara@k.test', status: 'Active' } })
}, 120_000)
afterAll(async () => db?.close())

describe('the conversation of the task, step by step', () => {
  const sets: RecordSet[] = []
  it('leads above 50,000 USD: exactly those records (50,000 itself is not above)', async () => {
    const s = await search({ module: 'Leads', where: WHERE })
    expect([...s!.ids].sort()).toEqual(BIG)
    expect(s).toMatchObject({ moduleId: 'leads', valueField: 'value', where: [{ field: 'value', op: 'greater', value: 50000 }] })
    sets.push(s!)
  })
  it('their emails: every one of them, and the one without an email is named', async () => {
    const r = (await say('show me their emails', sets))!
    for (const e of ['ada@acme.test', 'bo@bravo.test', 'cy@cobalt.test']) expect(r.text).toContain(e)
    for (const e of ['eq@', 'lo@', 'no@']) expect(r.text).not.toContain(e)
    expect(r.text).toMatch(/Di Evans[^\n]*not filled in/)
    sets.push(r.set!)
  })
  it('after a browser refresh: a report of those companies has each company and its value', async () => {
    const back = reloaded(sets)
    const r = (await say('create a report of those companies', back))!
    expect(r.rows).toEqual([['Cobalt', '1', 'USD 120,000.20'], ['Delta', '1', 'USD 99,999.99'], ['Bravo', '1', 'USD 72,500.10'], ['Acme', '1', 'USD 50,000.01']])
    expect(r.set).toMatchObject({ kind: 'report' })
    expect([...r.set!.ids].sort()).toEqual(BIG)
    sets.push(r.set!)
  })
  it('combined value: the exact sum', async () => {
    const r = (await say('what is their combined value?', reloaded(sets)))!
    expect(r.total).toEqual([{ currency: 'USD', sum: '342500.30', count: 4 }])
    expect(r.text).toContain('USD 342,500.30')
    sets.push(r.set!)
  })
  it('exclude the highest one, then the remaining total', async () => {
    const r = (await say('exclude the highest one', reloaded(sets)))!
    expect(r.text).toContain('Cy Diaz')
    expect([...r.set!.ids].sort()).toEqual(['l_ada', 'l_bo', 'l_di'])
    expect(r.set!.excluded).toEqual(['l_cy'])
    const t = (await say('remaining total?', reloaded([...sets, r.set!])))!
    expect(t.total).toEqual([{ currency: 'USD', sum: '222500.10', count: 3 }])
    // the same figures straight from the database
    const [row] = await db.q<{ a: string; b: string }>(`select sum((data->>'value')::numeric)::text a, sum((data->>'value')::numeric) filter (where id <> 'l_cy')::text b from crm_records where workspace_id = '${WS}' and module_id = 'leads' and (data->>'value')::numeric > 50000`)
    expect([Number(row.a), Number(row.b)]).toEqual([342500.3, 222500.1])
  })
})

describe('what changed since then', () => {
  it('reads current values, follows a rename, says what was deleted and what no longer fits', async () => {
    const s = (await search({ module: 'Leads', where: WHERE }))!
    await write('l_ada', { name: 'Ada Lovelace', value: 40_000 })
    await repo.writeRecord(WS, { op: 'delete', id: 'l_bo', expectedVersion: (await repo.getRecord(WS, 'l_bo')).version })
    const r = (await say('total of those leads', [s]))!
    expect(r.total).toEqual([{ currency: 'USD', sum: '260000.19', count: 3 }])
    expect(r.text).toMatch(/Ada Byron.*now called.*Ada Lovelace/)
    expect(r.text).toMatch(/Bo Chen.*deleted/)
    expect(r.text).toMatch(/Ada Lovelace.*no longer/)
  })
  it('two highest with the same value: asks which, excludes nobody', async () => {
    await repo.createRecord(WS, { id: 'l_tie', moduleId: 'leads', data: { name: 'Tie Twin', company: 'Twin', value: 120_000.2, email: 't@t.test' } })
    const s = (await search({ module: 'Leads', where: WHERE }))!
    const r = (await say('exclude the highest one', [s]))!
    expect(r.question).toBe(true)
    expect(r.text).toMatch(/Cy Diaz/); expect(r.text).toMatch(/Tie Twin/)
    expect(r.set).toBeUndefined()
  })
  it('duplicate names are told apart, and excluding by a shared name asks', async () => {
    await repo.createRecord(WS, { id: 'l_cy2', moduleId: 'leads', data: { name: 'Cy Diaz', company: 'Other', value: 60_000, email: 'cy2@other.test' } })
    const s = (await search({ module: 'Leads', where: WHERE }))!
    expect((await say('exclude Cy Diaz', [s]))!.question).toBe(true)
    expect((await say('list those leads', [s]))!.text).toMatch(/Cy Diaz \(record l_cy2\)/)
  })
  it('a removed field is said, not guessed', async () => {
    const s = (await search({ module: 'Leads', where: WHERE }))!
    const m = await repo.getModule(WS, 'leads')
    await repo.upsertModule(WS, { ...m, fields: (m.fields as { id: string }[]).filter((x) => x.id !== 'value') } as never, m.version)
    const r = (await say('combined value of those leads', [s]))!
    expect(r.question).toBe(true); expect(r.total).toBeUndefined()
    const now = await repo.getModule(WS, 'leads')
    await repo.upsertModule(WS, { ...now, fields: m.fields } as never, now.version)
  })
  it('a person who lost access gets nothing, whatever ids their page sends', async () => {
    const s = (await search({ module: 'Leads', where: WHERE }))!
    await expect(say('their emails', [s], new CrmRepository(rpcClient(db, { user: outsider }), outsider))).rejects.toMatchObject({ status: 404 })
  })
})

describe('one record, and which one', () => {
  const one = () => search({ module: 'Customers', query: 'Sara' })
  it('"iska status" and "that customer" read the one record', async () => {
    const s = (await one())!
    expect((await say('iska status batao', [s]))!.text).toContain('Active')
    await write('c_sara', { status: 'Paused' })
    expect((await say("what is that customer's status", [s]))!.text).toContain('Paused')
  })
  it('"that customer" after a list of leads goes to the customer; "this one" after several asks', async () => {
    const leads = (await search({ module: 'Leads', where: WHERE }))!, sara = (await one())!
    expect((await say('that customer status', [sara, leads]))!.text).toContain('Paused')
    const r = (await say('status of this one', [sara, leads]))!
    expect(r.question).toBe(true)
  })
  it('Roman Urdu for many: inki emails, in sab ki report, wahi previous wala', async () => {
    const s = (await search({ module: 'Leads', where: WHERE }))!
    expect((await say('inki emails do', [s]))!.text).toContain('cy@cobalt.test')
    const rep = (await say('in sab ki report banao', [s]))!
    expect(rep.set!.kind).toBe('report')
    const again = (await say('wahi previous wala report dikhao', [rep.set!, (await one())!]))!
    expect([...again.set!.ids].sort()).toEqual([...rep.set!.ids].sort())
  })
})

describe('what is not a read of a remembered set is left alone', () => {
  it.each(['email them about the offer', 'us customer ko email bhejo', 'delete those leads', 'mark those leads as won', 'show leads above 50,000 USD', 'hello', 'create a Projects module with a total field'])('%s', async (text) => {
    const s = (await search({ module: 'Leads', where: WHERE }))!
    expect(readReference(text, [s])).toBeNull()
  })
  it('and nothing at all without a set', () => expect(readReference('their emails', [])).toBeNull())
})

describe('the set is saved with the answer', () => {
  it('comes back from the stored conversation, for its owner only', async () => {
    resetThreadsHealth()
    const ctx = (u: string) => ({ config: { supabaseUrl: `http://sets-${u}` }, userId: u, repo: new CrmRepository(rpcClient(db, { user: u }) as never, u) }) as unknown as CrmCtx
    const recordSet = (await search({ module: 'Leads', where: WHERE }))!
    const env = { surface: 'studio', workspaceId: WS, requestId: 'req_sets_1', stream: true, input: { type: 'text', text: 'leads above 50,000 USD' }, chat: { threadId: 'thread_sets_1', messageId: 'u1', replyId: 'r1' } } as never
    for await (const _ of persistTurn(ctx(owner), env, async function* () { yield { t: 'result', data: { response: 'Here they are', recordSet } } as never })) { /* drained */ }
    const open = await handleThreads(ctx(owner), { action: 'open', workspaceId: WS, threadId: 'thread_sets_1' }) as { messages: { id: string; item: { recordSet?: unknown } }[] }
    const back = RecordSet.parse(open.messages.find((m) => m.id === 'r1')!.item.recordSet)
    expect(back.ids).toEqual(recordSet.ids)
    expect((await say('their emails', [back]))!.text).toContain('cy@cobalt.test')
    await expect(handleThreads(ctx(outsider), { action: 'open', workspaceId: WS, threadId: 'thread_sets_1' })).rejects.toMatchObject({ status: 404 })
  })
})
