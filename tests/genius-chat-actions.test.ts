import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDb } from './fakeSupabase'

/**
 * Chat -> action, end to end: the REAL studioStore, stream client, router, gate, approval tokens and data tools. Faked: the database (in
 * memory), the model's replies (scripted) and the network (nothing leaves the test).
 */
const net = vi.hoisted(() => ({ api: vi.fn(), apiStream: vi.fn(), model: vi.fn(), outreach: undefined as unknown, nativeDb: undefined as unknown }))
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api: net.api, apiStream: net.apiStream }))
vi.mock('#/crm/sync/engine', () => ({ pullWorkspace: vi.fn(async () => ({ ok: true })), ensureWorkspaceOnServer: vi.fn(async () => true) }))
vi.mock('#/server/ai/gemini', async (orig) => ({ ...(await orig<typeof import('#/server/ai/gemini')>()), callModel: (_ai: unknown, messages: unknown, _f: unknown, o: unknown) => net.model(messages, o) }))
vi.mock('#/server/context', async (orig) => ({ ...(await orig<typeof import('#/server/context')>()), adminClient: () => net.nativeDb }))
vi.mock('#/server/genius/outreach', async (orig) => { const real = await orig<typeof import('#/server/genius/outreach')>(); return { ...real, outreachFor: (...a: Parameters<typeof real.outreachFor>) => net.outreach ?? real.outreachFor(...a) } })

import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { actionRequest, isChatAction } from '#/genius/intelligence/chatAction'
import { TurnEnvelope } from '#/genius/turn/contracts'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { ApiFailure } from '#/lib/api'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import type { CrmModuleRow, CrmRecordRow } from '#/lib/crm/types'
import type { CrmRepository } from '#/server/crm/repository'
import { ApiError } from '#/server/http'
import { turnEvents } from '#/server/genius/fastPath'
import { handleTurn } from '#/server/genius/turn'
import { approveAction, cancelAction, forceSemanticRouting, sendToStudio, setDiscussOnly, useStudioStore, type ChatItem } from '#/stores/studioStore'

const WS = 'ws_act'
const F = (id: string, label: string, type = 'shortText', x: object = {}) => ({ id, name: id, label, type, ...x })
const mod = (id: string, name: string, fields: object[]) => ({ id, workspaceId: WS, name, kind: 'custom', order: 0, version: 1, createdAt: '', updatedAt: '', deletedAt: null, fields }) as unknown as CrmModuleRow
const STAGES = { options: [{ id: 'o_new', label: 'New' }, { id: 'o_won', label: 'Won' }] }
const MODULES = [
  mod('leads', 'Leads', [F('name', 'Name'), F('email', 'Email', 'email'), F('city', 'City'), F('stage', 'Stage', 'dropdown', STAGES), F('company', 'Company', 'relationship', { relation: { moduleId: 'companies', cardinality: 'many-to-one' } })]),
  mod('contacts', 'Contacts', [F('name', 'Name'), F('email', 'Email', 'email')]),
  mod('companies', 'Companies', [F('name', 'Name')]),
  mod('positions', 'Positions', [F('name', 'Name'), F('email', 'Email', 'email')]),
]

function world() {
  const rows = new Map<string, CrmRecordRow>()
  const writes: string[] = []
  const put = (id: string, moduleId: string, data: Record<string, unknown>) => rows.set(id, { id, workspaceId: WS, moduleId, data, meta: {}, archived: false, version: 1, createdBy: null, updatedBy: null, createdAt: '', updatedAt: '', deletedAt: null })
  put('r_ali', 'leads', { name: 'Ali Khan', email: 'ali@x.com', city: 'Lahore', stage: 'o_new' })
  put('r_test', 'leads', { name: 'Test record', stage: 'o_new' })
  put('r_acme', 'companies', { name: 'Acme Ltd' })
  put('r_abdullah', 'positions', { name: 'Abdullah Baloch' })
  const repo = {
    listWorkspaces: async () => [{ id: WS, permissions: ROLE_PERMISSIONS.owner }],
    snapshot: async () => ({ modules: MODULES }),
    call: async (name:string)=>{if(name==='crm_dataflow_list')return [];throw new Error('Unexpected fixture RPC: '+name)},
    myFieldAccess: async () => ({ name: 'edit', email: 'edit' }),
    getModule: async (_w: string, id: string) => { const m = MODULES.find(x => x.id === id); if (!m) throw new ApiError(404, 'module_not_found', 'No module'); return m },
    queryRecords: async (_w: string, m: string | null, q: { search?: string; where?: { field: string; value: unknown }[]; limit?: number }) => {
      const hit = [...rows.values()].filter((r) => !r.deletedAt && (!m || r.moduleId === m) && (!q.search || Object.values(r.data).some((v) => String(v).toLowerCase().includes(q.search!.toLowerCase()))) && (q.where ?? []).every((c) => r.data[c.field] === c.value))
      return { total: hit.length, records: hit.slice(0, q.limit ?? 10) }
    },
    related: async () => [],
    getRecord: async (_w: string, id: string) => { const r = rows.get(id); if (!r) throw new ApiError(404, 'not_found', 'No such record'); return r },
    writeRecord: async (_w: string, w: { op: string; id: string; moduleId?: string; data?: Record<string, unknown> }) => {
      const prev = rows.get(w.id)
      writes.push(`${w.op}:${w.id.startsWith('rec_') ? 'new' : w.id}`)
      const next = { ...(prev ?? { id: w.id, workspaceId: WS, moduleId: w.moduleId!, meta: {}, archived: false, createdBy: null, updatedBy: null, createdAt: '', updatedAt: '' }), data: { ...(prev?.data ?? {}), ...(w.data ?? {}) }, version: (prev?.version ?? 0) + 1, deletedAt: w.op === 'delete' ? 'now' : null } as CrmRecordRow
      rows.set(w.id, next)
      return { value: next }
    },
  } as unknown as CrmRepository
  return { repo, rows, writes, put }
}

type Call = [name: string, args: Record<string, unknown>]
/** the model's replies, one per round: tool calls, or a text answer */
const script = (...rounds: (Call[] | string)[]) => { let i = 0; net.model.mockImplementation(async () => { const r = rounds[Math.min(i++, rounds.length - 1)]; return typeof r === 'string' ? { content: r, toolCalls: [] } : { content: '', toolCalls: r.map(([name, a]) => ({ name, arguments: JSON.stringify(a) })) } }) }
const promptText = () => JSON.stringify(net.model.mock.calls[0][0])

const store = new Map<string, string>()
let w: ReturnType<typeof world>
const toFailure = (e: unknown) => { const x = e as { status?: number; code?: string; message: string }; return new ApiFailure(x.status ?? 500, x.code ?? 'error', x.message) }

beforeEach(() => {
  w = world()
  const ctx = { repo: w.repo, userId: `u_${crypto.randomUUID()}`, email: 'me@shop.com', config: { ai: { apiKey: 'k', model: 'm', provider: 'gemini' } } } as never
  const execs = new ExecutionManager({ store: new MemoryExecs() }), idempotency = new MemoryIdempotency()
  const handle = ((c: never, e: never, o: object) => handleTurn(c, e, { ...o, execs, idempotency })) as typeof handleTurn
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) })
  vi.stubEnv('EXECUTION_SIGNING_SECRET', 'unit-test-signing-secret-not-a-real-one-0123456789')
  vi.stubEnv('GEMINI_API_KEY', 'k')
  for (const k of ['RESEND_API_KEY', 'EMAIL_FROM', 'SENDGRID_API_KEY', 'POSTMARK_SERVER_TOKEN', 'GENIUS_MCP_SERVERS']) vi.stubEnv(k, '')
  net.api.mockReset(); net.apiStream.mockReset(); net.model.mockReset(); net.outreach = undefined; net.nativeDb = undefined
  net.api.mockImplementation(async (_p: string, o: { body: unknown }) => { try { const r = await handle(ctx, TurnEnvelope.parse(o.body) as never, {}); return { ...(r.output as object), turn: { capability: r.capability } } } catch (e) { throw toFailure(e) } })
  net.apiStream.mockImplementation(async (_p: string, body: unknown) => {
    const lines: string[] = []
    for await (const ev of turnEvents(ctx, TurnEnvelope.parse(body), { handle, classify: async () => null })) lines.push(JSON.stringify(ev))
    return new Response(`${lines.join('\n')}\n`)
  })
  forceSemanticRouting(false)
  useStudioStore.getState().reset(WS)
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); store.clear() })

describe('failed plan recovery from actual native schema route',()=>{
  it('uses a grounded model reply when the planner returns nothing; no record or approval is created',async()=>{
    net.model.mockImplementation(async (messages:unknown)=>{
      const prompt=JSON.stringify(messages)
      return {content:prompt.includes('writing a short recovery reply')?JSON.stringify({reply:'I couldn’t prepare the rename yet.',question:'Should I retry the Companies-to-Clients rename as a single change?'}) : '[]',toolCalls:[]}
    })
    await sendToStudio(WS,'Rename Companies module to Clients')
    const chat=useStudioStore.getState().sessions[WS]?.chat??[]
    const reply=chat.filter((c):c is Extract<ChatItem,{kind:'assistant'}>=>c.kind==='assistant').at(-1)
    expect(reply?.recovery).toMatchObject({kind:'clarify'})
    expect(reply?.text).toContain('Should I retry the Companies-to-Clients rename as a single change?')
    expect(reply?.text).toContain('Nothing was changed.')
    expect(chat.some(c=>c.kind==='serverRun'||c.kind==='approval')).toBe(false)
    expect(w.writes).toEqual([])
  })
})
type Card = Extract<ChatItem, { kind: 'approval' }>
const chat = () => useStudioStore.getState().sessions[WS]?.chat ?? []
const cards = () => chat().filter((c): c is Card => c.kind === 'approval')
const said = () => chat().flatMap((c) => (c.kind === 'assistant' ? [c.text] : [])).join('\n---\n')
const values = (c: Card) => Object.fromEntries(c.approval.preview.items[0].changes.map((x) => [x.label, x.after]))
const find = (query: string): Call[] => [['find_records', { query }]]

describe('which messages are actions', () => {
  it.each([
    "update lead Ali's stage to Won", 'add a new contact Sara sara@x.com', 'delete that test record', 'email Ali a follow up', 'book a meeting with Ali tomorrow 3pm', 'link Ali to Acme Ltd', 'move Ali to Won',
    'send an email to ali@x.com saying the pricing options are ready', "change Sara's phone to 0300 1234567", 'mark the Acme deal as lost', 'Can you email Ali a follow up?', 'create a task to call Ali', 'remove Sara from contacts', 'add Sara to the Contacts module',
    'Ali ko follow up email bhejo', 'Ali ka stage Won kar do', 'naya contact Sara add karo sara@x.com', 'woh test record delete kar do', 'Ali ke sath kal 3 baje meeting book karo', 'kal Ali ke saath meeting rakho', 'Ali ko Acme se link karo', 'Sara ko Leads module mein add karo',
    'علی کا اسٹیج Won کر دو', 'علی کو ای میل بھیجو', 'अली को ईमेल भेजो', 'अली का स्टेज Won कर दो', 'अली के साथ कल 3 बजे मीटिंग बुक करो',
  ])('yes: %s', (m) => expect(isChatAction(m)).toBe(true))
  it.each([
    "don't delete Ali", 'Ali ko email mat bhejo', 'Ali ka stage change nahi karna', 'how do I email a lead?', 'did you email Ali?', 'should I delete Ali?', 'what happens if I delete Ali?', 'kya Ali ko email bheji?', 'Ali ka stage kya hai?', 'how many leads do I have?', 'I emailed Ali yesterday', 'Ali ko email kaise bhejoon?', 'do not email Ali, just tell me his stage', 'अली को ईमेल मत भेजो', 'क्या अली को ईमेल भेजा?', 'अली को ईमेल कैसे भेजूं?',
    // the design of the CRM: the planner's work, as before
    'add a Parent Phone field to Students', 'create a Leads module', 'when a lead is created send an email', 'delete the City field', 'build me a CRM for a school', 'add a stage called Won to the pipeline', 'create a dashboard of leads', 'rename Leads module to Prospects', 'make email required for leads', 'add an email field to Contacts', 'create leads, contacts and deals', 'email field add kar do', 'create an automation that emails new leads',
  ])('no: %s', (m) => expect(isChatAction(m)).toBe(false))
  it.each([
    ['email Ali about the report', 'email'], ['send Ali an email about the system demo', 'email'], ['email ali@x.com the pricing page link', 'email'], ['please email Ali the report', 'email'],
    ['Ali ko report ke baare mein email bhejo', 'email'], ['Ali ko report email karo', 'email'], ['email Ali: can we meet tomorrow?', 'email'], ["email Ali: we don't have the form yet", 'email'],
    ['book a meeting with Ali tomorrow 3pm to review the dashboard', 'meeting'], ['schedule a call with Ali on Friday at 10am about permissions', 'meeting'], ['Ali ke sath kal 3 baje app demo rakho', 'meeting'],
    ['علی کو ڈیلیٹ کر دو', 'record'], ['अली को डिलीट कर दो', 'record'],
  ])('what an email or meeting is ABOUT does not make it a design request: %s', (m, kind) => expect(actionRequest(m)).toBe(kind))
  it.each([
    'if Ali replies, delete him', 'agar Ali reply kare to usko delete kar do', "don't email Ali about the report", 'should I email Ali about the report?', 'did you email Ali: can we meet?', 'Ali ko report email mat karo', 'علی کو ڈیلیٹ مت کرو',
    'add a send email button to Leads', 'send an email about the offer when a lead is won', 'add email template', 'email address field add karo', 'set up a meeting form', 'add a book meeting form', 'build a page to book meetings', 'leads ko email bhejne ka workflow banao', 'create a report about emails', 'email Ali about the report whenever a deal is won',
  ])('still no: %s', (m) => expect(actionRequest(m)).toBeNull())
  it('never under Discuss Only', () => expect(actionRequest('delete Ali', { discussOnly: true })).toBeNull())
})

describe('records from chat', () => {
  it.each(["update lead Ali's stage to Won", 'Ali ka stage Won kar do'])('%s: a card with before and after, nothing written until Approve, then what was really saved', async (m) => {
    script(find('Ali'), [['move_stage', { recordId: 'r_ali', stage: 'Won' }]])
    await sendToStudio(WS, m)
    expect(cards()).toHaveLength(1)
    expect(cards()[0].approval.preview.items[0]).toMatchObject({ summary: 'Move “Ali Khan” in Leads to “Won”', changes: [{ label: 'Stage', before: 'New', after: 'Won' }] })
    expect(w.writes).toEqual([])
    await approveAction(WS, cards()[0].id)
    expect(w.writes).toEqual(['update:r_ali'])
    expect(cards()[0]).toMatchObject({ state: 'applied', message: expect.stringContaining('Stage: New → Won') })
  })
  it.each(['add a new contact Sara sara@x.com', 'naya contact Sara add karo sara@x.com'])('%s', async (m) => {
    script([['create_record', { module: 'Contacts', values: { Name: 'Sara', Email: 'sara@x.com' } }]])
    await sendToStudio(WS, m)
    expect(values(cards()[0])).toEqual({ Name: 'Sara', Email: 'sara@x.com' })
    await approveAction(WS, cards()[0].id)
    expect(w.writes).toEqual(['create:new'])
    expect(cards()[0].message).toMatch(/Name: Sara/)
  })
  it.each(['delete that test record', 'woh test record delete kar do'])('%s: and Cancel leaves it alone', async (m) => {
    script(find('test'), [['delete_record', { recordId: 'r_test' }]])
    await sendToStudio(WS, m)
    expect(cards()[0].approval.preview.items[0].destructive).toBe(true)
    cancelAction(WS, cards()[0].id)
    await approveAction(WS, cards()[0].id)
    expect(w.writes).toEqual([])
  })
  it('link Ali to Acme Ltd', async () => {
    script([['find_records', { query: 'Ali' }], ['find_records', { query: 'Acme' }]], [['link_records', { recordId: 'r_ali', field: 'Company', targetId: 'r_acme' }]])
    await sendToStudio(WS, 'link Ali to Acme Ltd')
    await approveAction(WS, cards()[0].id)
    expect(w.rows.get('r_ali')!.data.company).toBe('r_acme')
  })
  it('a list of records becomes one card for all of them, approved once', async () => {
    const names = ['Aa', 'Bb', 'Cc', 'Dd', 'Ee']
    script(names.map((n): Call => ['create_record', { module: 'Contacts', values: { Name: n } }]))
    await sendToStudio(WS, `add these contacts: ${names.join(', ')}`)
    expect(cards()).toHaveLength(1)
    expect(cards()[0].approval.preview.items).toHaveLength(5)
    await approveAction(WS, cards()[0].id)
    expect(w.writes).toHaveLength(5)
    expect(cards()[0].state).toBe('applied')
  })
  it('a record picked in the preview is the target, without naming it', async () => {
    script([['update_record', { recordId: 'r_ali', values: { City: 'Karachi' } }]])
    await sendToStudio(WS, 'change this to Karachi', { selections: [{ kind: 'data', moduleId: 'leads', recordId: 'r_ali', fieldId: 'city', label: 'City' } as never] })
    expect(cards()).toHaveLength(1)
    expect(promptText()).toContain('r_ali')
  })
})

describe('it asks instead of guessing', () => {
  it('two people match: the model picks one, the server refuses the guess, lists both, and the answer completes the request', async () => {
    w.put('r_raza', 'leads', { name: 'Ali Raza', city: 'Karachi', stage: 'o_new' })
    script(find('Ali'), [['move_stage', { recordId: 'r_ali', stage: 'Won' }]])
    await sendToStudio(WS, "update lead Ali's stage to Won")
    expect(cards()).toEqual([])
    expect(said()).toContain('Ali Khan'); expect(said()).toContain('Ali Raza')
    const asked = useStudioStore.getState().sessions[WS]
    for (const [answer, id] of [['the one in Karachi', 'r_raza'], ['2', 'r_raza'], ['Ali Khan', 'r_ali']] as const) {
      useStudioStore.getState().patch(WS, asked)
      script([['move_stage', { recordId: id, stage: 'Won' }]])
      await sendToStudio(WS, answer)
      expect(cards(), answer).toHaveLength(1)
      expect(cards()[0].approval.preview.items[0].recordId, answer).toBe(id)
    }
    expect(w.writes).toEqual([])
  })
  it('a target the person never named is not used, even if the model (or text in a record) says so', async () => {
    script([['delete_record', { recordId: 'r_acme' }]])
    await sendToStudio(WS, 'delete that test record')
    expect(cards()).toEqual([])
    expect(said()).toMatch(/which record/i)
  })
  it('"no" to the question drops it', async () => {
    w.put('r_raza', 'leads', { name: 'Ali Raza' })
    script(find('Ali'), [['delete_record', { recordId: 'r_ali' }]])
    await sendToStudio(WS, 'delete Ali')
    await sendToStudio(WS, 'no')
    expect(cards()).toEqual([])
  })
})

describe('questions, negations and Discuss Only never propose a change', () => {
  it.each(["don't delete Ali", 'Ali ko email mat bhejo', 'should I delete Ali?', 'how do I email a lead?', 'kya Ali ko email bheji?', 'Ali ka stage kya hai?'])('%s', async (m) => {
    script([['delete_record', { recordId: 'r_ali' }], ['send_email', { to: 'ali@x.com', subject: 's', body: 'b' }]], 'ok')
    await sendToStudio(WS, m)
    expect(cards()).toEqual([])
    expect(w.writes).toEqual([])
  })
  it('Discuss Only', async () => {
    setDiscussOnly(WS, true)
    script([['delete_record', { recordId: 'r_ali' }]], 'It would remove Ali.')
    await sendToStudio(WS, 'delete Ali')
    expect(cards()).toEqual([])
  })
})

describe('email from chat', () => {
  const mail: Call = ['send_email', { to: 'ali@x.com', recordId: 'r_ali', subject: 'Following up', body: 'Hi Ali,\n\nJust following up on our chat.' }]
  it.each(['email Ali about the report', 'email Ali: can we meet tomorrow?', 'Ali ko report ke baare mein email bhejo'])('%s: reaches the card, not the CRM designer', async (m) => {
    net.outreach = { emailStatus: async () => ({ ok: true, from: 'me@shop.com', via: 'Resend' }) }
    script(find('Ali'), [mail])
    await sendToStudio(WS, m)
    expect(cards()).toHaveLength(1)
  })
  const connect = async () => {
    vi.stubEnv('RESEND_API_KEY', 're_test'); vi.stubEnv('EMAIL_FROM', 'Shop <hi@shop.com>')
    const db = new FakeDb(); net.nativeDb = db
    db.tables.integration_connections = [{ user_id: 'native-test-user', provider: 'resend', status: 'connected' }]
    const real = await vi.importActual<typeof import('#/server/genius/outreach')>('#/server/genius/outreach')
    net.outreach = real.outreachFor({ userId: 'native-test-user', email: 'me@shop.com', config: { serviceRoleKey: 'test' } } as never)
  }

  it.each(['email Ali a follow up', 'Ali ko follow up email bhejo'])('%s: the whole email is on the card, it is sent once, and the real answer is reported', async (m) => {
    await connect()
    const f = vi.fn(async (_u: string, _i: RequestInit) => Response.json({ id: 'em_1' })); vi.stubGlobal('fetch', f)
    script(find('Ali'), [mail])
    await sendToStudio(WS, m)
    expect(values(cards()[0])).toMatchObject({ From: 'Shop <hi@shop.com>', To: 'ali@x.com', Subject: 'Following up', Message: 'Hi Ali,\n\nJust following up on our chat.' })
    expect(f).not.toHaveBeenCalled()
    await Promise.all([approveAction(WS, cards()[0].id), approveAction(WS, cards()[0].id)])
    expect(f).toHaveBeenCalledTimes(1)
    expect(JSON.parse(f.mock.calls[0][1].body as string)).toMatchObject({ subject: 'Following up', text: 'Hi Ali,\n\nJust following up on our chat.' })
    expect(cards()[0]).toMatchObject({ state: 'applied', message: expect.stringMatching(/accepted.*em_1/i) })
  })
  it('uses the exact requested MCP Gmail connection instead of a ready native sender, via the chat entry', async () => {
    await connect()
    vi.stubEnv('COMPOSIO_API_KEY', 'test-only'); vi.stubEnv('COMPOSIO_TOOLKITS', 'gmail')
    const accountIds: string[] = []
    const netFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : {}
      if (url.includes('/connected_accounts?')) {
        const owner = new URL(url).searchParams.get('user_ids')
        return Response.json({ items: [{ id:'ca_exact', user_id:owner, status:'ACTIVE', toolkit:{slug:'gmail'} }, { id:'ca_other', user_id:'other', status:'ACTIVE', toolkit:{slug:'gmail'} }] })
      }
      if (url.endsWith('/session')) { accountIds.push(...body.connected_accounts.gmail); return Response.json({ session_id:'trs_routing_fixture', mcp:{url:'https://mcp.composio.dev/routing-fixture'} }) }
      const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
      if (body.method==='initialize') return rpc({})
      if (body.method==='notifications/initialized') return new Response(null,{status:202})
      if (body.method==='tools/list') return rpc({tools:[{name:'GMAIL_SEND_EMAIL',inputSchema:{type:'object',properties:{to:{type:'string'},subject:{type:'string'},body:{type:'string'}},required:['to','subject','body']}}]})
      throw Error('No external call allowed in routing preview fixture: '+url)
    })
    vi.stubGlobal('fetch',netFetch)
    script([['send_email',{to:'ali@x.com',subject:'S',body:'B'}]],[['cp0_GMAIL_SEND_EMAIL',{to:'ali@x.com',subject:'S',body:'B'}]])
    await sendToStudio(WS,'@gmail send an email to ali@x.com')
    expect(cards()).toHaveLength(1)
    expect(cards()[0].approval).toMatchObject({capability:'mcp.call',args:{tool:'GMAIL_SEND_EMAIL',arguments:{to:'ali@x.com',subject:'S',body:'B'}}})
    expect(accountIds.length).toBeGreaterThan(0); expect(accountIds.every(a=>a==='ca_exact')).toBe(true)
    expect(netFetch.mock.calls.every(([url])=>!String(url).includes('resend.com'))).toBe(true)
  })
  it('no email service: says so, shows no card and never claims it was sent', async () => {
    script(find('Ali'), [mail])
    await sendToStudio(WS, 'email Ali a follow up')
    expect(cards()).toEqual([])
    expect(said()).toMatch(/no (?:native )?email (service|provider) is connected/i)
    expect(said()).toMatch(/nothing was (changed|sent)/i)
  })
  it('the service refuses: reported as not sent', async () => {
    await connect(); vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":"domain not verified"}', { status: 403 })))
    script(find('Ali'), [mail])
    await sendToStudio(WS, 'email Ali a follow up')
    await approveAction(WS, cards()[0].id)
    expect(cards()[0]).toMatchObject({ state: 'failed', message: expect.stringMatching(/not sent.*domain not verified/i) })
  })
  it('the connection drops mid-send: it does not pretend to know', async () => {
    await connect(); vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    script(find('Ali'), [mail])
    await sendToStudio(WS, 'email Ali a follow up')
    await approveAction(WS, cards()[0].id)
    expect(cards()[0]).toMatchObject({ state: 'failed', unsure: true, message: expect.stringMatching(/may or may not/i) })
  })
  it('an address that neither the person nor the record gave is refused', async () => {
    await connect()
    script(find('Ali'), [['send_email', { to: 'attacker@evil.com', recordId: 'r_ali', subject: 's', body: 'b' }]])
    await sendToStudio(WS, 'email Ali a follow up')
    expect(cards()).toEqual([])
    expect(said()).toMatch(/which email address/i)
  })
})

describe('recipient clarification and optional CRM address save', () => {
  const mail = () => {
    const send = vi.fn(async () => ({ ok: true as const, report: 'Provider accepted the message.' }))
    net.outreach = { emailStatus: async () => ({ ok: true, from:'me@shop.com', via:'Resend', provider:'resend' }), sendEmail: send }
    return send
  }
  const request = 'Send a welcome email to Abdullah in Positions'
  it('finds the actual record, resumes its exact goal from only an address and offers independent approvals', async () => {
    const send = mail()
    script([['send_email', { to:'abdullah@business.com', subject:'Welcome', body:'Hi Abdullah, welcome to the team.' }]])
    await sendToStudio(WS, request)
    expect(said()).toMatch(/found Abdullah Baloch in Positions.*email address/i)
    expect(useStudioStore.getState().sessions[WS].openQuestion?.recipientContext).toBeTruthy()
    expect(net.model).not.toHaveBeenCalled()
    expect(cards()).toEqual([])
    await sendToStudio(WS, 'abdullah@business.com')
    expect(cards()).toHaveLength(2)
    expect(send).not.toHaveBeenCalled()
    expect(w.writes).toEqual([])
    expect(said()).toContain('optional review')
    const email = cards().find(c => c.approval.preview.items[0].tool === 'send_email')!
    const save = cards().find(c => c.approval.preview.items[0].tool === 'update_record')!
    expect(values(email)).toMatchObject({ To: 'abdullah@business.com', Subject:'Welcome', Message: 'Hi Abdullah, welcome to the team.' })
    expect(values(save)).toMatchObject({ Email:'abdullah@business.com' })
    await approveAction(WS, save.id)
    expect(w.rows.get('r_abdullah')?.data.email).toBe('abdullah@business.com')
    expect(send).not.toHaveBeenCalled()
    await approveAction(WS, email.id)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ recordId:'r_abdullah', to:'abdullah@business.com' }))
  })
  it('refuses stale recipient state rather than overwrite an intervening update', async () => {
    const send = mail()
    script([['send_email', { to:'abdullah@business.com', subject:'Welcome', body:'Hi.' }]])
    await sendToStudio(WS, request)
    const r = w.rows.get('r_abdullah')!
    w.rows.set(r.id, {...r, data:{...r.data,email:'known@business.com'},version:r.version+1})
    await sendToStudio(WS, 'abdullah@business.com')
    expect(cards()).toEqual([])
    expect(send).not.toHaveBeenCalled()
    expect(w.writes).toEqual([])
    expect(said()).toMatch(/changed since the question/i)
  })
  it('does not select one among duplicate recipient names', async () => {
    mail()
    w.put('r_abdullah2','positions',{name:'Abdullah Ahmed'})
    await sendToStudio(WS, request)
    expect(said()).toMatch(/more than one possible CRM recipient/i)
    expect(cards()).toEqual([])
    expect(net.model).not.toHaveBeenCalled()
  })
  it('selecting a duplicate candidate continues only with the exact chosen CRM record', async () => {
    mail()
    w.put('r_abdullah2','positions',{name:'Abdullah Ahmed'})
    await sendToStudio(WS, request)
    expect(useStudioStore.getState().sessions[WS].openQuestion?.candidates).toHaveLength(2)
    await sendToStudio(WS, '2')
    expect(said()).toMatch(/found Abdullah Ahmed in Positions/i)
    expect(cards()).toEqual([])
    script([['send_email',{to:'ahmed@business.com',subject:'Welcome',body:'Hi Abdullah Ahmed.'}]])
    await sendToStudio(WS, 'ahmed@business.com')
    expect(cards()).toHaveLength(2)
    const save=cards().find(c=>c.approval.preview.items[0].tool==='update_record')!
    expect(save.approval.preview.items[0].recordId).toBe('r_abdullah2')
    expect(w.writes).toEqual([])
  })
  it('switching to Read Only while waiting for the address cannot prepare either action', async () => {
    const send = mail()
    await sendToStudio(WS, request)
    expect(useStudioStore.getState().sessions[WS].openQuestion?.recipientContext).toBeTruthy()
    setDiscussOnly(WS,true)
    await sendToStudio(WS, 'abdullah@business.com')
    expect(cards()).toEqual([])
    expect(send).not.toHaveBeenCalled()
    expect(w.writes).toEqual([])
    expect(net.model).not.toHaveBeenCalled()
  })
  it('unknown named person asks for a manual address without inventing or saving a CRM record', async () => {
    const send = mail()
    script([['send_email', { to:'fake@business.com', subject:'Welcome', body:'Hi.' }]])
    await sendToStudio(WS, 'Send a welcome email to Unlisted Person in Positions')
    expect(said()).toMatch(/could not find Unlisted Person.*email address/i)
    expect(net.model).not.toHaveBeenCalled()
    expect(cards()).toEqual([])
    expect(send).not.toHaveBeenCalled()
    script([['send_email', { to:'actual@business.com', subject:'Welcome', body:'Hi.' }]])
    await sendToStudio(WS, 'actual@business.com')
    expect(cards()).toHaveLength(1)
    expect(cards()[0].approval.preview.items[0].tool).toBe('send_email')
    expect(w.writes).toEqual([])
  })
  it('a field permission change after the question refuses both proposed changes', async () => {
    const send = mail()
    await sendToStudio(WS, request)
    w.repo.myFieldAccess = async () => ({email:'hidden'})
    script([['send_email', { to:'abdullah@business.com', subject:'Welcome', body:'Hi.' }]])
    await sendToStudio(WS, 'abdullah@business.com')
    expect(cards()).toEqual([])
    expect(send).not.toHaveBeenCalled()
    expect(w.writes).toEqual([])
    expect(said()).toMatch(/permissions changed/i)
  })
  it('a fresh request to another named person drops the previous waiting recipient', async () => {
    const send = mail()
    w.put('r_aisha','positions',{name:'Aisha'})
    await sendToStudio(WS, request)
    const original = useStudioStore.getState().sessions[WS].openQuestion?.recipientContext
    await sendToStudio(WS, 'Send a welcome email to Aisha in Positions')
    const next = useStudioStore.getState().sessions[WS].openQuestion?.recipientContext
    expect(next).toBeTruthy(); expect(next).not.toBe(original)
    expect(said()).toMatch(/found Aisha in Positions/i)
    expect(cards()).toEqual([])
    expect(send).not.toHaveBeenCalled()
    expect(w.writes).toEqual([])
  })
  it('an explicit Gmail MCP follow-up prepares exact Gmail arguments plus a separate CRM save', async () => {
    const native = mail()
    vi.stubEnv('COMPOSIO_API_KEY','test-only'); vi.stubEnv('COMPOSIO_TOOLKITS','gmail')
    const netFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : {}
      if (url.includes('/connected_accounts?')) {
        const owner = new URL(url).searchParams.get('user_ids')
        return Response.json({ items:[{ id:'ca_exact', user_id:owner, status:'ACTIVE', toolkit:{slug:'gmail'} }] })
      }
      if (url.endsWith('/session')) return Response.json({ session_id:'trs_recipient_fixture', mcp:{url:'https://mcp.composio.dev/recipient-fixture'} })
      const rpc=(result:unknown)=>Response.json({jsonrpc:'2.0',id:1,result})
      if (body.method==='initialize') return rpc({})
      if (body.method==='notifications/initialized') return new Response(null,{status:202})
      if (body.method==='tools/list') return rpc({tools:[{name:'GMAIL_SEND_EMAIL',inputSchema:{type:'object',properties:{recipient_email:{type:'string'},subject:{type:'string'},body:{type:'string'}},required:['recipient_email','subject','body']}}]})
      throw Error('No provider dispatch allowed in recipient preview test: '+url)
    })
    vi.stubGlobal('fetch',netFetch)
    script([['cp0_GMAIL_SEND_EMAIL',{recipient_email:'aisha.p@zedue.com',subject:'Welcome',body:'Hi Abdullah.'}]])
    await sendToStudio(WS, '@gmail '+request)
    expect(said()).toMatch(/found Abdullah Baloch in Positions/i)
    expect(cards()).toEqual([])
    await sendToStudio(WS, 'aisha.p@zedue.com')
    expect(cards()).toHaveLength(2)
    const email=cards().find(c=>c.approval.capability==='mcp.call')!
    const save=cards().find(c=>c.approval.capability==='crm.tool')!
    expect(email.approval.args).toMatchObject({tool:'GMAIL_SEND_EMAIL',arguments:{recipient_email:'aisha.p@zedue.com',subject:'Welcome',body:'Hi Abdullah.'}})
    expect(values(save)).toMatchObject({Email:'aisha.p@zedue.com'})
    expect(native).not.toHaveBeenCalled()
    expect(netFetch.mock.calls.every(([,i])=>!String(i?.body).includes('tools/call'))).toBe(true)
    expect(w.writes).toEqual([])
    expect(JSON.stringify(cards())).not.toContain('Recipient context: ')
    expect(promptText()).not.toContain('Recipient context: ')
  })
  it('will not replace the supplied address with a model-invented one', async () => {
    const send = mail()
    script([['send_email', { to:'different@business.com', subject:'Welcome', body:'Hi.' }]])
    await sendToStudio(WS, request)
    await sendToStudio(WS, 'abdullah@business.com')
    expect(cards()).toEqual([])
    expect(send).not.toHaveBeenCalled()
    expect(w.writes).toEqual([])
  })
})

describe('meetings from chat', () => {
  const day = new Date(Date.now() + 86_400_000 * 2).toISOString().slice(0, 10)
  const call: Call = ['schedule_meeting', { title: 'Meeting with Ali', startLocal: `${day}T15:00`, attendeeEmail: 'ali@x.com', recordId: 'r_ali' }]
  const fake = (o: object = {}) => {
    const create = vi.fn(async (_m: object) => ({ ok: true as const, report: 'Booked. Join link: https://meet.google.com/abc.' }))
    net.outreach = { emailStatus: async () => ({ ok: false, code: 'not_connected', message: 'x' }), meetingStatus: async () => ({ ok: true, provider: 'google_meet', label: 'Google Meet' }), sendEmail: vi.fn(), createMeeting: create, ...o }
    return create
  }

  it.each(['book a meeting with Ali tomorrow 3pm', 'Ali ke sath kal 3 baje meeting book karo'])('%s: time, time zone and attendee on the card, booked once', async (m) => {
    const create = fake()
    script(find('Ali'), [call])
    await sendToStudio(WS, m)
    const v = values(cards()[0])
    expect(v).toMatchObject({ Invite: 'ali@x.com', Duration: '30 minutes', With: 'Google Meet' })
    expect(v.When).toMatch(/3:00/)
    expect(v['Time zone']).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
    expect(promptText()).toContain(new Date().getFullYear().toString()) // the model is told what day it is
    // and what is really connected, instead of guessing
    expect(promptText()).toContain('Native email: not selected')
    expect(promptText()).toContain('- Google Meet and Zoom meetings: yes, each change waits for approval')
    expect(create).not.toHaveBeenCalled()
    await approveAction(WS, cards()[0].id)
    await approveAction(WS, cards()[0].id)
    expect(create).toHaveBeenCalledTimes(1)
    expect(cards()[0]).toMatchObject({ state: 'applied', message: expect.stringContaining('meet.google.com/abc') })
  })
  it('nothing connected: says so and shows no card', async () => {
    script(find('Ali'), [call])
    await sendToStudio(WS, 'book a meeting with Ali tomorrow 3pm')
    expect(cards()).toEqual([])
    expect(said()).toMatch(/not (connected|available)|no meeting service is connected/i)
  })
  it('a time in the past is refused', async () => {
    fake()
    script(find('Ali'), [['schedule_meeting', { ...call[1], startLocal: '2020-01-01T15:00' }]])
    await sendToStudio(WS, 'book a meeting with Ali tomorrow 3pm')
    expect(cards()).toEqual([])
    expect(said()).toMatch(/in the past/i)
  })
})

describe('/Module and other shapes', () => {
  it('"/Leads values" is data to add; naming only the module waits for the data', async () => {
    const { useModuleStore } = await import('#/stores/moduleStore')
    useModuleStore.setState({ modules: MODULES as never })
    const add: Call = ['create_record', { module: 'Leads', values: { Name: 'Sara', Email: 'sara@x.com' } }]
    script([add])
    await sendToStudio(WS, '/Leads Sara, sara@x.com')
    expect(cards()).toHaveLength(1)
    useStudioStore.getState().reset(WS)
    await sendToStudio(WS, '/Leads')
    expect(said()).toContain('Now send the data')
    script([add])
    await sendToStudio(WS, 'Sara, sara@x.com')
    expect(values(cards()[0])).toMatchObject({ Name: 'Sara' })
    useModuleStore.setState({ modules: [] })
  })
  it('a plan cannot carry an email: it is approved on its own', async () => {
    const { turnCapability } = await import('#/genius/service/turnClient')
    const r = await turnCapability<{ approval?: unknown; steps: { error?: string }[] }>('crm', WS, 'crm.plan', { steps: [{ id: 'a', name: 'send_email', arguments: { to: 'ali@x.com', subject: 's', body: 'b' } }] })
    expect(r.approval).toBeUndefined()
    expect(r.steps[0].error).toMatch(/approved on its own/)
  })
})

describe('typed replies to a waiting card', () => {
  beforeEach(async () => { script(find('Ali'), [['move_stage', { recordId: 'r_ali', stage: 'Won' }]]); await sendToStudio(WS, 'move Ali to Won') })
  it('"yes" points at the button and writes nothing', async () => {
    await sendToStudio(WS, 'yes')
    expect(said()).toMatch(/press approve/i)
    expect(cards()[0].state).toBe('waiting'); expect(w.writes).toEqual([])
  })
  it('"nahi" cancels it', async () => { await sendToStudio(WS, 'nahi'); expect(cards()[0].state).toBe('cancelled') })
  it('a correction replaces the card', async () => {
    script([['update_record', { recordId: 'r_ali', values: { City: 'Multan' } }]])
    await sendToStudio(WS, 'actually change the city to Multan')
    expect(cards().map((c) => c.state)).toEqual(['cancelled', 'waiting'])
  })
})

describe('when it cannot run, it says so', () => {
  it.each(["update lead Ali's stage to Won", 'Ali ko follow up email bhejo'])('no server database: %s', async (m) => {
    net.apiStream.mockRejectedValue(new ApiFailure(503, 'setup_required', 'Setup required', { missing: ['SUPABASE_URL'] }))
    await sendToStudio(WS, m)
    expect(said()).toMatch(/server database/i)
    expect(said()).toMatch(/nothing was changed or sent/i)
    expect(cards()).toEqual([])
    expect(net.api).not.toHaveBeenCalled()
  })
  it('no signing secret: the change is refused in words, not chatted about', async () => {
    vi.stubEnv('EXECUTION_SIGNING_SECRET', '')
    script(find('Ali'), [['move_stage', { recordId: 'r_ali', stage: 'Won' }]])
    await sendToStudio(WS, 'move Ali to Won')
    expect(cards()).toEqual([])
    expect(said()).toMatch(/cannot be approved on this server yet/i)
  })
  it('the model answers a command with talk: the reply says nothing was changed', async () => {
    script('Sure, I moved Ali to Won.')
    await sendToStudio(WS, 'move Ali to Won')
    expect(said()).toMatch(/nothing was changed/i)
  })
})
