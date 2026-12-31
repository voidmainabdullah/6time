import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * "those leads", through the whole chat: the REAL page store, stream client, router, gate, data tools and database (PGlite). Faked: the
 * model (scripted, first message only) and the network between page and server.
 */
const net = vi.hoisted(() => ({ api: vi.fn(), apiStream: vi.fn(), model: vi.fn() }))
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api: net.api, apiStream: net.apiStream }))
vi.mock('#/crm/sync/engine', () => ({ pullWorkspace: vi.fn(async () => ({ ok: true })), ensureWorkspaceOnServer: vi.fn(async () => true) }))
vi.mock('#/server/ai/gemini', async (orig) => ({ ...(await orig<typeof import('#/server/ai/gemini')>()), callModel: (_ai: unknown, messages: unknown, _f: unknown, o: unknown) => net.model(messages, o) }))

import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { serializeItems } from '#/genius/service/chatPersist'
import { TurnEnvelope } from '#/genius/turn/contracts'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { CrmRepository } from '#/server/crm/repository'
import { turnEvents } from '#/server/genius/fastPath'
import { handleTurn } from '#/server/genius/turn'
import { forceSemanticRouting, sendToStudio, useStudioStore } from '#/stores/studioStore'
import { createTestDb, rpcClient, type TestDb } from './harness'

const WS = 'ws_sets_chat'
let db: TestDb, owner = '', repo: CrmRepository
const store = new Map<string, string>()
const sent: { text: string; focus?: unknown[] }[] = []
const chat = () => useStudioStore.getState().sessions[WS]?.chat ?? []
const last = () => { const a = chat().filter((c) => c.kind === 'assistant').at(-1); return a?.kind === 'assistant' ? a : undefined }
const say = async (text: string) => { await sendToStudio(WS, text); return last()! }

beforeAll(async () => {
  db = await createTestDb()
  owner = await db.addUser('sets-chat@example.com')
  repo = new CrmRepository(rpcClient(db, { user: owner }), owner)
  await repo.createWorkspace({ id: WS, name: 'Sets chat' })
  const f = (id: string, label: string, type: string, x = {}) => ({ id, name: id, label, type, ...x })
  await repo.upsertModule(WS, { id: 'leads', name: 'Leads', fields: [f('name', 'Name', 'shortText'), f('company', 'Company', 'shortText'), f('value', 'Deal Value', 'currency', { currency: 'USD' }), f('email', 'Email', 'email'), f('currency', 'Currency', 'dropdown', {options:[{id:'usd',label:'USD'},{id:'gbp',label:'GBP'}]})] } as never, null)
  for (const [id, name, company, value] of [['l_a', 'Ada', 'Acme', 60_000.1], ['l_b', 'Bo', 'Bravo', 90_000.2], ['l_c', 'Cy', 'Cobalt', 150_000], ['l_d', 'Di', 'Delta', 50_000]] as const)
    await repo.createRecord(WS, { id, moduleId: 'leads', data: { name, company, value, email: `${id}@x.test`, currency:'usd' } })
  await repo.createRecord(WS, { id:'l_gbp', moduleId:'leads', data:{name:'Gina', company:'GBP Company', value:250000, email:'l_gbp@x.test',currency:'gbp'} })
}, 120_000)
afterAll(async () => db?.close())

beforeEach(() => {
  const ctx = { repo, userId: owner, email: 'me@x.test', config: { ai: { apiKey: 'k', model: 'm', provider: 'gemini' } } } as never
  const execs = new ExecutionManager({ store: new MemoryExecs() }), idempotency = new MemoryIdempotency()
  const handle = ((c: never, e: never, o: object) => handleTurn(c, e, { ...o, execs, idempotency })) as typeof handleTurn
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) })
  vi.stubEnv('EXECUTION_SIGNING_SECRET', 'unit-test-signing-secret-not-a-real-one-0123456789')
  vi.stubEnv('GEMINI_API_KEY', 'k')
  sent.length = 0
  net.model.mockReset(); net.apiStream.mockReset(); net.api.mockReset()
  net.apiStream.mockImplementation(async (_p: string, body: { input: { text: string; focus?: unknown[] } }) => {
    sent.push(body.input)
    const lines: string[] = []
    for await (const ev of turnEvents(ctx, TurnEnvelope.parse(body), { handle, classify: async () => null })) lines.push(JSON.stringify(ev))
    return new Response(`${lines.join('\n')}\n`)
  })
  forceSemanticRouting(false)
  useStudioStore.getState().reset(WS)
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); store.clear() })

describe('the conversation, through the page and the server', () => {
  it('finds, follows up, survives a reload, reports, sums, excludes and sums again; the model is asked only once', async () => {
    let round = 0
    net.model.mockImplementation(async () => (round++ ? { content: 'Three leads are above USD 50,000: Ada, Bo and Cy.', toolCalls: [] }
      : { content: '', toolCalls: [{ name: 'find_records', arguments: JSON.stringify({ query: '', module: 'Leads', where: [{ field: 'Deal Value', op: 'greater', value: 50000 }] }) }] }))
    const first = await say('show leads above 50,000 USD')
    expect([...(first.recordSet?.ids ?? [])].sort()).toEqual(['l_a', 'l_b', 'l_c'])
    const asked = net.model.mock.calls.length

    const emails = await say('show their emails')
    for (const e of ['l_a@x.test', 'l_b@x.test', 'l_c@x.test']) expect(emails.text).toContain(e)
    expect(emails.text).not.toContain('l_d@x.test')
    expect(sent.at(-1)!.focus).toHaveLength(1)

    // the browser is reloaded: only what was saved with the chat comes back
    const saved = JSON.parse(JSON.stringify(serializeItems(chat())))
    useStudioStore.getState().reset(WS)
    expect(chat()).toHaveLength(0)
    useStudioStore.getState().patch(WS, { chat: saved })

    const report = await say('create a report of those companies')
    for (const c of ['Acme', 'Bravo', 'Cobalt']) expect(report.text).toContain(c)
    expect(report.text).not.toContain('Delta')
    expect((await say('what is their combined value?')).text).toContain('USD 300,000.30')
    expect((await say('exclude the highest one')).text).toContain('Cy')
    expect((await say('what is the remaining total?')).text).toContain('USD 150,000.30')
    expect(net.model.mock.calls.length).toBe(asked)
    expect(chat().some((c) => c.kind === 'serverRun' || c.kind === 'approval')).toBe(false)
  })

  it.each([
    ['show leads above 50,000 USD','show their emails',['l_a','l_b','l_c']],
    ['50,000 USD se upar leads dikhao','inki emails bhi do',['l_a','l_b','l_c']],
    ['show leads above 50,000 GBP','show their emails',['l_gbp']],
  ])('preserves currency, strict threshold and follow-up through the actual chat: %s',async (prompt,followup,ids)=>{
    const before=await db.q(`select id,data,version from crm_records where workspace_id = '${WS}' order by id`)
    let round=0
    net.model.mockImplementation(async()=>round++ ? {content:'Found matching leads.',toolCalls:[]} :
      {content:'',toolCalls:[{name:'find_records',arguments:JSON.stringify({query:'',module:'Leads',where:[{field:'Deal Value',op:'greater',value:50000}]})}]})
    const first=await say(prompt)
    expect([...(first.recordSet?.ids??[])].sort()).toEqual([...ids].sort())
    const emails=await say(followup)
    for(const id of ['l_a','l_b','l_c','l_d','l_gbp']){
      if(ids.includes(id))expect(emails.text).toContain(id+'@x.test')
      else expect(emails.text).not.toContain(id+'@x.test')
    }
    expect(chat().some(c=>c.kind==='serverRun'||c.kind==='approval')).toBe(false)
    expect(await db.q(`select id,data,version from crm_records where workspace_id = '${WS}' order by id`)).toEqual(before)
  })

  it('ids a page makes up open nothing: they are read as the person who asks', async () => {
    const fake = { v: 1, id: 'set_x', kind: 'list', moduleId: 'leads', module: 'Leads', ids: ['nope_1'], labels: ['Secret'], where: [], at: new Date().toISOString() }
    useStudioStore.getState().push(WS, { id: 'a1', kind: 'assistant', text: 'x', recordSet: fake } as never)
    const r = await say('show their emails')
    expect(r.text).not.toContain('@x.test')
  })
})
