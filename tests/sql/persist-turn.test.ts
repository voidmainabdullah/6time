import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import type { CrmCtx } from '#/server/crm/context'
import { ApiError } from '#/server/http'
import { handleThreads, persistTurn, resetThreadsHealth, withoutCredentials } from '#/server/genius/threads'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** A streamed turn and its storage, together, on the real schema. The "model" is a list of events. */
let db: TestDb, me: string
const slow = { ms: 0 }
let calls: string[] = []
const ctxFor = (d: TestDb, user: string): CrmCtx => {
  const rpc = rpcClient(d, { user })
  const client = { rpc: async (fn: string, a?: Record<string, unknown>) => { calls.push(fn); if (slow.ms) await new Promise((r) => setTimeout(r, slow.ms)); return rpc.rpc(fn, a) } }
  return { config: { supabaseUrl: `http://db-${user}` }, userId: user, repo: new CrmRepository(client as never, user) } as unknown as CrmCtx
}
const env = (n: number, text: string, extra: object = {}) => ({ surface: 'studio', workspaceId: 'w1', requestId: `req_test_${n}`, stream: true, input: { type: 'text', text }, chat: { threadId: 'thread_turns', messageId: `u${n}`, replyId: `r${n}`, railId: `s${n}`, ...extra } }) as never
let asked = 0
const model = (events: object[], gapMs = 0) => async function* () { asked++; for (const e of events) { if (gapMs) await new Promise((r) => setTimeout(r, gapMs)); if (e instanceof Error) throw e; yield e as never } }
const CHAT = [{ t: 'route', intent: 'CHAT', ms: 1 }, { t: 'delta', text: 'Hello ' }, { t: 'delta', text: 'there' }, { t: 'done', data: { response: 'Hello there' } }]
const drain = async (g: AsyncGenerator<any>) => { const out: any[] = []; for await (const e of g) out.push(e); return out }
const stored = async (id: string) => (await db.q<{ state: string; payload: any; rev: number }>(`select state, payload from genius_messages where id = $1`, [id]))[0]

beforeAll(async () => {
  db = await createTestDb()
  me = await db.addUser('me@x.test')
  await rpcClient(db, { user: me }).rpc('crm_workspace_create', { p_id: 'w1', p_name: 'One' })
}, 120_000)
afterAll(() => db.close())
beforeEach(() => { slow.ms = 0; asked = 0; calls = []; resetThreadsHealth() })

describe('a turn that is stored', () => {
  it('says saved only after the database did, and the answer is stored before the turn is finished', async () => {
    const out = await drain(persistTurn(ctxFor(db, me), env(1, 'hi'), model(CHAT, 20)))
    expect(out.find((e) => e.t === 'saved')).toMatchObject({ ok: true, threadId: 'thread_turns' })
    expect(out.at(-1)).toMatchObject({ t: 'done', data: { response: 'Hello there', saved: true } })
    expect(await stored('u1')).toMatchObject({ state: 'final', payload: { text: 'hi' } })
    expect(await stored('r1')).toMatchObject({ state: 'final', payload: { text: 'Hello there' } })
  })
  it('a repeated request gets the stored answer and the model is not asked again, also on another server', async () => {
    const out = await drain(persistTurn(ctxFor(db, me), env(1, 'hi', { retry: true }), model(CHAT)))
    expect(asked).toBe(0)
    expect(out.filter((e) => e.t === 'delta').map((e) => e.text).join('')).toBe('Hello there')
    expect(await drain(persistTurn(ctxFor(db, me), env(1, 'something else', { retry: true }), model(CHAT)))).toMatchObject([{ t: 'error', code: 'request_conflict' }])
    expect((await drain(persistTurn(ctxFor(db, me), env(1, 'something else'), model(CHAT, 5)))).at(-1)).toMatchObject({ t: 'error', code: 'request_conflict' })
  })
  it('a slow database never delays the first word', async () => {
    slow.ms = 400
    const t0 = Date.now()
    let first = 0
    const seen: any[] = []
    for await (const e of persistTurn(ctxFor(db, me), env(2, 'hello'), model(CHAT, 5))) { seen.push(e); if (e.t === 'delta' && !first) first = Date.now() - t0 }
    expect(first).toBeLessThan(200)
    expect(seen.at(-1)).toMatchObject({ t: 'done', data: { saved: true } })
  })
  it('a database that does not answer: the reply still arrives, and it does not claim to be saved', async () => {
    slow.ms = 3000
    const out = await drain(persistTurn(ctxFor(db, me), env(3, 'hello'), model(CHAT), { waitMs: 100 }))
    expect(out.at(-1)).toMatchObject({ t: 'done', data: { response: 'Hello there', saved: false } })
    expect(out.some((e) => e.t === 'saved' && e.ok)).toBe(false)
  })
  it('a stream that fails or is closed half way keeps what was written, marked as unfinished', async () => {
    await expect(drain(persistTurn(ctxFor(db, me), env(4, 'long one'), model([CHAT[0], CHAT[1], new Error('gone')], 10)))).rejects.toThrow('gone')
    expect(await stored('r4')).toMatchObject({ state: 'partial', payload: { text: 'Hello ', incomplete: true } })
    const g = persistTurn(ctxFor(db, me), env(5, 'closed tab'), model(CHAT, 10))
    for await (const e of g) if (e.t === 'delta') break // the browser went away
    expect(await stored('u5')).toMatchObject({ payload: { text: 'closed tab' } })
    expect(await stored('r5')).toMatchObject({ state: 'partial', payload: { text: 'Hello ' } })
    // sending it again completes the same answer
    await drain(persistTurn(ctxFor(db, me), env(5, 'closed tab', { retry: true }), model(CHAT)))
    expect(await stored('r5')).toMatchObject({ state: 'final', payload: { text: 'Hello there' } })
  })
  it('a finished plan is kept for a device that was not there, still waiting for approval, without its token', async () => {
    await drain(persistTurn(ctxFor(db, me), env(6, 'add a phone field'), model([{ t: 'route', intent: 'MUTATE', ms: 1 }, { t: 'result', data: { response: 'Here is the plan', ops: [{ op: 'field.add' }], planHash: 'abc', threadId: 't_1', lifecycle: 'awaiting_approval', actions: [], approval: { token: 'SECRET-TOKEN', id: 'a1' } } }])))
    const r = await stored('r6')
    expect(r.payload).toMatchObject({ kind: 'serverRun', lifecycle: 'awaiting_approval', planHash: 'abc', request: 'add a phone field' })
    expect(JSON.stringify(r)).not.toContain('SECRET-TOKEN')
  })
  it('persists the actual approval even after earlier provisional prose, and the corrected final answer',async()=>{
    const plan={response:'Review and Apply',ops:[{op:'field.add'}],planHash:'a'.repeat(64),threadId:'plan_candidates',lifecycle:'awaiting_approval',actions:[]}
    await drain(persistTurn(ctxFor(db,me),env(80,'add relationship'),model([{t:'route',intent:'CHAT',ms:1},{t:'delta',text:"I've proposed it."},{t:'route',intent:'MUTATE',ms:2},{t:'result',data:plan}])))
    expect(await stored('r80')).toMatchObject({payload:{kind:'serverRun',threadId:'plan_candidates',lifecycle:'awaiting_approval'}})
    await drain(persistTurn(ctxFor(db,me),env(81,'add field'),model([{t:'route',intent:'CHAT',ms:1},{t:'delta',text:'Waiting for approval'},{t:'done',data:{response:'No approval card was prepared.'}}])))
    expect(await stored('r81')).toMatchObject({payload:{kind:'assistant',text:'No approval card was prepared.'}})
  })
  it('persists and replays a conversational planning refusal with its clarification metadata',async()=>{
    const question='Should each deal link to one or many companies?'
    const data={response:'I need to know the relationship direction. '+question+' Nothing was changed.',recovery:{kind:'clarify',question,code:'no_plan',status:422},route:'conversation',lifecycle:'needs_input',actions:[]}
    await drain(persistTurn(ctxFor(db,me),env(82,'Add company relationship'),model([{t:'route',intent:'MUTATE',ms:1},{t:'result',data}])))
    expect(await stored('r82')).toMatchObject({state:'final',payload:{kind:'assistant',text:data.response,recovery:data.recovery}})
    const out=await drain(persistTurn(ctxFor(db,me),env(82,'Add company relationship',{retry:true}),model(CHAT)))
    expect(out.at(-1)).toMatchObject({t:'done',data:{response:data.response,recovery:data.recovery,lifecycle:'needs_input'}})
    expect(out.some(e=>e.t==='delta')).toBe(false)
  })
  it('stores CRM ask answers and an effective follow-up request before the browser saves, then replays without model calls',async()=>{
    const answer='What subject and body should I use?'
    const effective='Send email directly to first@acme.org via @gmail.'
    const data={answer,approvals:[],steps:[],clarification:{question:answer,recipientRequest:effective},turn:{capability:'crm.ask'}}
    await drain(persistTurn(ctxFor(db,me),env(83,'Gmail'),model([{t:'route',intent:'MUTATE',ms:1},{t:'result',data}])))
    expect(await stored('r83')).toMatchObject({state:'final',payload:{kind:'assistant',text:answer,awaitingDetail:{question:answer,request:effective}}})
    const before=asked
    const out=await drain(persistTurn(ctxFor(db,me),env(83,'Gmail',{retry:true}),model(CHAT)))
    expect(asked).toBe(before)
    expect(out.at(-1)).toMatchObject({t:'result',data:{answer,clarification:{question:answer,recipientRequest:effective},turn:{capability:'crm.ask',replayed:true}}})
    await drain(persistTurn(ctxFor(db,me),env(84,'List my contacts'),model([{t:'route',intent:'READ',ms:1},{t:'result',data:{answer:'First and Second',approvals:[],steps:[]}}])))
    expect(await stored('r84')).toMatchObject({state:'final',payload:{text:'First and Second'}})
  })
  it('loads an older pending schema card without changing the recent history window',async()=>{
    const old={id:'old_pending',kind:'serverRun',request:'Add a relationship',ops:[{op:'field.add'}],planHash:'b'.repeat(64),threadId:'old_plan',lifecycle:'awaiting_approval',response:'Review',actions:[]}
    const filler=Array.from({length:65},(_,i)=>({item:{id:'filler_'+i,kind:'assistant',text:'ordinary message '+i},base:0}))
    await ctxFor(db,me).repo.call('genius_thread_sync',{p_workspace:'w1',p_thread:'thread_turns',p_items:[{item:old,base:0},...filler],p_removed:[],p_title:null})
    const open=await ctxFor(db,me).repo.call<any>('genius_thread_open',{p_workspace:'w1',p_thread:'thread_turns',p_limit:2})
    expect(open.messages).toHaveLength(2)
    expect(open.pendingPlans).toEqual(expect.arrayContaining([expect.objectContaining({id:'old_pending',item:expect.objectContaining({lifecycle:'awaiting_approval'})})]))
    expect(open.messages.some((m:any)=>m.id==='old_pending')).toBe(false)
  })
  it('keeps a 40,000 character message exactly, and takes out only credentials', async () => {
    const long = `${'😀 نمبر 0300 1234567, '.repeat(1800)}`.slice(0, 39_990)
    await drain(persistTurn(ctxFor(db, me), env(7, long), model(CHAT)))
    expect((await stored('u7')).payload.text).toBe(long)
    expect(withoutCredentials('my password is hunter2, call 03001234567 03001234568')).toBe('my password is [redacted] call 03001234567 03001234568')
    expect(withoutCredentials('card 4242 4242 4242 4242 ok sk-abcdefghijklmnopqrstuv')).toBe('card [redacted] ok [redacted]')
    const list = Array.from({ length: 500 }, (_, i) => `${i}. Ali ${1000 + i} https://example.com/a/very/long/path/that/is/not/a/secret/${i}`).join('\n')
    expect(withoutCredentials(list)).toBe(list)
  })
})

describe('a database without the migration', () => {
  it('changes nothing about a turn, says so to the page, and does not ask again for each message', async () => {
    const old = await createTestDb({ upTo: '0990_genius_executions.sql' })
    const u = await old.addUser('old@x.test')
    await rpcClient(old, { user: u }).rpc('crm_workspace_create', { p_id: 'w1', p_name: 'One' })
    const ctx = ctxFor(old, u)
    expect(await handleThreads(ctx, { action: 'open', workspaceId: 'w1' })).toEqual({ ok: true, available: false, support: { privacy: false, threads: false } })
    calls = []
    const out = await drain(persistTurn(ctx, env(1, 'hi'), model(CHAT)))
    expect(out).toEqual(CHAT)
    expect(calls).toEqual([])
    resetThreadsHealth()
    const first = await drain(persistTurn(ctx, env(2, 'hi'), model(CHAT, 5)))
    expect(first.at(-1).data.saved).toBe(false)
    await old.close()
  }, 120_000)
  it('is switched off with GENIUS_THREADS=off', async () => {
    process.env.GENIUS_THREADS = 'off'
    try { expect(await handleThreads(ctxFor(db, me), { action: 'open', workspaceId: 'w1' })).toEqual({ ok: true, available: false, support: { privacy: true, threads: false, off: true } }) } finally { delete process.env.GENIUS_THREADS }
  })
  it('other failures are not mistaken for a missing migration', async () => {
    await expect(handleThreads(ctxFor(db, me), { action: 'page', workspaceId: 'w1', threadId: 'thread_unknown', before: 5 })).rejects.toBeInstanceOf(ApiError)
    expect(await handleThreads(ctxFor(db, me), { action: 'open', workspaceId: 'w1' })).toMatchObject({ available: true, thread: { id: 'thread_turns' } })
  })
})
