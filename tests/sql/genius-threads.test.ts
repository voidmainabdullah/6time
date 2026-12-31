import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, pgError, rpcClient, type TestDb } from './harness'

/** Conversations in the real schema on PGlite, with synthetic people. No model is involved anywhere. */
const T = 'thread_one_1'
const H = (n: number) => String(n).padStart(64, '0')
const user = (id: string, text: string) => ({ id, kind: 'user', text })
const reply = (id: string, text: string) => ({ id, kind: 'assistant', text })

let db: TestDb
let alice: string, bob: string, admin: string, eve: string
type Rpc = (who: string, fn: string, args?: Record<string, unknown>) => Promise<any>
const call: Rpc = async (who, fn, args = {}) => {
  const r = await rpcClient(db, { user: who }).rpc(fn, args)
  if (r.error) throw Object.assign(new Error(r.error.message), { full: JSON.stringify(r.error), code: r.error.code, detail: r.error.details })
  return r.data
}
const W = (args: Record<string, unknown> = {}, ws = 'w1') => ({ p_workspace: ws, ...args })
const sync = (who: string, thread: string, items: object[], removed: string[] = [], ws = 'w1') => call(who, 'genius_thread_sync', W({ p_thread: thread, p_items: items.map((i) => ('item' in i ? i : { item: i, base: 0 })), p_removed: removed }, ws))
const accept = (who: string, thread: string, req: string, hash: string, m: object, replyId: string, rail?: string) => call(who, 'genius_turn_accept', W({ p_thread: thread, p_request: req, p_hash: hash, p_message: m, p_reply_id: replyId, p_rail_id: rail ?? null }))

beforeAll(async () => {
  db = await createTestDb()
  ;[alice, bob, admin, eve] = [await db.addUser('a@x.test'), await db.addUser('b@x.test'), await db.addUser('c@x.test'), await db.addUser('e@x.test')]
  await call(alice, 'crm_workspace_create', { p_id: 'w1', p_name: 'One' })
  await call(alice, 'crm_workspace_create', { p_id: 'w2', p_name: 'Two' })
  await call(eve, 'crm_workspace_create', { p_id: 'w9', p_name: 'Eve' })
  await call(alice, 'crm_member_upsert', W({ p_user: bob, p_role: 'viewer' }))
  await call(alice, 'crm_member_upsert', W({ p_user: admin, p_role: 'admin' }))
}, 120_000)
afterAll(() => db.close())

describe('a long conversation', () => {
  it('keeps 1,000 messages through 90 days, and a fresh device opens it without reading it all', async () => {
    for (let i = 0; i < 1000; i += 200) await sync(alice, T, Array.from({ length: 200 }, (_, k) => (k % 2 ? reply : user)(`m${i + k}`, `message number ${i + k} ${i + k === 500 ? 'zebra crossing' : ''}`)))
    await call(alice, 'genius_thread_state_put', W({ p_thread: T, p_state: { objective: 'a CRM for the school', standing: ['no invoices'] }, p_through: 1000, p_version: 0 }))
    await db.q(`update genius_messages set created_at = created_at - interval '90 days', updated_at = updated_at - interval '90 days'`)
    await db.q(`update genius_threads set last_activity_at = last_activity_at - interval '90 days', created_at = created_at - interval '90 days'`)
    const open = await call(alice, 'genius_thread_open', W())
    expect(open.thread).toMatchObject({ id: T, lastSeq: 1000 })
    expect(open.messages).toHaveLength(60)
    expect(open.messages.at(-1).item.text).toBe('message number 999 ')
    expect(open.state).toMatchObject({ version: 1, throughSeq: 1000, state: { objective: 'a CRM for the school', standing: ['no invoices'] } })
    const all: string[] = open.messages.map((m: any) => m.id)
    for (let before = open.messages[0].seq; ;) {
      const page = await call(alice, 'genius_thread_page', W({ p_thread: T, p_before: before, p_limit: 200 }))
      if (!page.length) break
      all.unshift(...page.map((m: any) => m.id))
      before = page[0].seq
    }
    expect(all).toEqual(Array.from({ length: 1000 }, (_, i) => `m${i}`))
    const [hit] = await call(alice, 'genius_messages_search', W({ p_query: 'zebra' }))
    expect(hit).toMatchObject({ threadId: T, seq: 501 })
    expect(Date.now() - Date.parse(hit.at)).toBeGreaterThan(89 * 86_400_000)
    expect(await call(alice, 'genius_messages_search', W({ p_query: 'zebra', p_from: new Date(Date.now() - 7 * 86_400_000).toISOString() }))).toEqual([])
  }, 60_000)
  it('stores 12,001, 20,001 and 40,000 characters exactly, and refuses more before anything is saved', async () => {
    const texts = ['a b '.repeat(3000) + 'c', 'اردو '.repeat(4000) + 'x', '😀'.repeat(20_000)]
    await sync(alice, 'thread_long', texts.map((t, i) => user(`l${i}`, t)))
    const got = await call(alice, 'genius_thread_page', W({ p_thread: 'thread_long' }))
    expect(got.map((m: any) => m.item.text)).toEqual(texts)
    expect(texts.map((t) => t.length)).toEqual([12_001, 20_001, 40_000])
    expect((await pgError(sync(alice, 'thread_long', [user('ok1', 'fine'), user('big', 'x'.repeat(40_002))]))).message).toBe('message_too_long')
    expect(await call(alice, 'genius_thread_page', W({ p_thread: 'thread_long' }))).toHaveLength(3)
  })
})

describe('sending', () => {
  const X = 'thread_send'
  it('stores the message, its claim and the place of the answer together; the same request again changes nothing', async () => {
    const a = await accept(alice, X, 'req_00000001', H(1), user('u1', 'hello'), 'r1', 's1')
    expect(a).toMatchObject({ state: 'pending', repeat: false })
    expect((await call(alice, 'genius_thread_open', W({ p_thread: X }))).turns).toMatchObject([{ requestId: 'req_00000001', state: 'pending', expired: false }])
    expect(await accept(alice, X, 'req_00000001', H(1), user('u1', 'hello'), 'r1', 's1')).toMatchObject({ state: 'pending', repeat: true, attempt: 2 })
    expect((await pgError(accept(alice, X, 'req_00000001', H(2), user('u1', 'other'), 'r1'))).message).toBe('request_conflict')
    await call(alice, 'genius_turn_finish', W({ p_thread: X, p_request: 'req_00000001', p_state: 'done', p_item: reply('r1', 'hi there') }))
    const again = await accept(alice, X, 'req_00000001', H(1), user('u1', 'hello'), 'r1', 's1')
    expect(again).toMatchObject({ state: 'done', repeat: true })
    expect(again.reply.item.text).toBe('hi there')
    // a late failure cannot undo a finished answer
    expect(await call(alice, 'genius_turn_finish', W({ p_thread: X, p_request: 'req_00000001', p_state: 'failed' }))).toMatchObject({ state: 'done', repeat: true })
    expect((await call(alice, 'genius_thread_page', W({ p_thread: X }))).map((m: any) => [m.id, m.state])).toEqual([['u1', 'final'], ['s1', 'pending'], ['r1', 'final']])
  })
  it('two messages with the same words are two messages', async () => {
    await accept(alice, X, 'req_00000002', H(1), user('u2', 'hello'), 'r2')
    expect((await call(alice, 'genius_thread_page', W({ p_thread: X }))).filter((m: any) => m.item.text === 'hello')).toHaveLength(2)
  })
  it('a cut-off answer keeps what was written, and a refused message leaves nothing behind', async () => {
    await call(alice, 'genius_turn_finish', W({ p_thread: X, p_request: 'req_00000002', p_state: 'failed', p_item: { ...reply('r2', 'half an ans'), incomplete: true }, p_error: 'ai_timeout' }))
    expect((await call(alice, 'genius_thread_page', W({ p_thread: X }))).at(-1)).toMatchObject({ state: 'partial', item: { text: 'half an ans', incomplete: true } })
    expect((await pgError(accept(alice, 'thread_none', 'req_00000003', H(3), user('u3', 'x'.repeat(40_001)), 'r3'))).code).toBe('ZD422')
    expect((await pgError(call(alice, 'genius_thread_open', W({ p_thread: 'thread_none' })))).code).toBe('ZD404')
  })
  it('an unanswered message is shown as interrupted after its lease, and is not sent again by anything', async () => {
    await accept(alice, X, 'req_00000004', H(4), user('u4', 'still there?'), 'r4')
    await db.q(`update genius_turn_requests set lease_until = now() - interval '1 second' where request_id = 'req_00000004'`)
    expect(await call(alice, 'genius_turn_get', W({ p_thread: X, p_request: 'req_00000004' }))).toMatchObject({ state: 'pending', expired: true, attempt: 1 })
  })
})

describe('two devices', () => {
  const X = 'thread_two'
  it('changes are read from a cursor without a gap: new, edited and deleted', async () => {
    const a = await sync(alice, X, [user('a', 'one'), reply('b', 'two')])
    const b = await sync(alice, X, [user('c', 'three')])
    const seen = await call(alice, 'genius_thread_changes', W({ p_thread: X, p_after: a.cursor }))
    expect(seen.messages.map((m: any) => m.id)).toEqual(['c'])
    expect(seen.cursor).toBe(b.cursor)
    await sync(alice, X, [{ item: reply('b', 'two, corrected'), base: 1 }], ['a'])
    const next = await call(alice, 'genius_thread_changes', W({ p_thread: X, p_after: b.cursor }))
    expect(next.messages).toMatchObject([{ id: 'b', rev: 2, item: { text: 'two, corrected' } }, { id: 'a', deleted: true }])
    // the content of a deleted message is gone, not hidden
    expect(await db.q(`select payload, body from genius_messages where thread_id = '${X}' and id = 'a'`)).toEqual([{ payload: {}, body: '' }])
  })
  it('an edit based on an old revision is handed back instead of overwriting', async () => {
    const r = await sync(alice, X, [{ item: reply('b', 'from the old tab'), base: 1 }, { item: user('d', 'also new'), base: 0 }])
    expect(r.conflicts).toMatchObject([{ id: 'b', rev: 2, item: { text: 'two, corrected' } }])
    expect(r.saved.map((s: any) => s.id)).toEqual(['d'])
  })
  it('a message is not resurrected by a tab that still shows it', async () => {
    expect((await sync(alice, X, [{ item: user('a', 'one'), base: 1 }])).conflicts).toMatchObject([{ id: 'a', deleted: true }])
  })
  it('every write takes the thread row first, which is what keeps the numbers in commit order', async () => {
    // PGlite has one connection, so two overlapping transactions cannot be run here; this checks the lock the ordering rests on
    const src = await db.q<{ n: string; s: string }>(`select proname n, prosrc s from pg_proc where proname in ('genius_thread_open_for_write', 'genius_turn_finish', 'genius_thread_state_put')`)
    for (const f of src) expect(f.s, f.n).toMatch(/genius_threads where workspace_id = p_workspace and id = p_thread for update/)
    const writers = await db.q<{ n: string; s: string }>(`select proname n, prosrc s from pg_proc where proname in ('genius_thread_sync', 'genius_turn_accept')`)
    for (const f of writers) expect(f.s.indexOf('genius_thread_open_for_write'), f.n).toBeLessThan(f.s.indexOf('t.last_seq'))
  })
  it('a summary worked out earlier or from less cannot replace a newer one', async () => {
    const put = (state: object, through: number, version: number) => call(alice, 'genius_thread_state_put', W({ p_thread: X, p_state: state, p_through: through, p_version: version }))
    await put({ objective: 'v1' }, 2, 0)
    await put({ objective: 'v2' }, 4, 1)
    expect((await pgError(put({ objective: 'stale' }, 4, 1))).code).toBe('ZD409')
    expect((await pgError(put({ objective: 'shorter' }, 3, 2))).code).toBe('ZD409')
    expect((await pgError(put({ objective: 'ahead' }, 99, 2))).code).toBe('ZD422')
    expect((await call(alice, 'genius_thread_open', W({ p_thread: X }))).state.state.objective).toBe('v2')
  })
})

describe('who can see what', () => {
  const X = 'thread_private'
  const reads = (who: string, thread = X): [string, Record<string, unknown>][] => [
    ['genius_thread_open', { p_thread: thread }], ['genius_thread_page', { p_thread: thread }], ['genius_thread_changes', { p_thread: thread, p_after: 0 }], ['genius_turn_get', { p_thread: thread, p_request: 'req_secret01' }],
    ['genius_thread_sync', { p_thread: thread, p_items: [], p_removed: ['x1'] }], ['genius_thread_state_put', { p_thread: thread, p_state: {}, p_through: 0, p_version: 0 }], ['genius_thread_update', { p_thread: thread, p_title: 'mine now' }],
    ['genius_thread_delete', { p_thread: thread }], ['genius_thread_share', { p_thread: thread, p_user: who, p_role: 'viewer' }], ['genius_turn_finish', { p_thread: thread, p_request: 'req_secret01', p_state: 'failed' }],
    ['genius_turn_accept', { p_thread: thread, p_request: 'req_intrude1', p_hash: H(7), p_message: user('i', 'intruder'), p_reply_id: 'j' }],
  ]
  const lists = async (who: string) => JSON.stringify([await call(who, 'genius_threads_list', W()), await call(who, 'genius_threads_list', W({ p_query: 'salary' })), await call(who, 'genius_messages_search', W({ p_query: 'salary' })), await call(who, 'genius_export_page', W()), await call(who, 'genius_thread_open', W())])
  beforeAll(async () => { await sync(alice, X, [user('x1', 'my salary plan')]) })

  it('a private conversation does not exist for teammates, the workspace admin or strangers', async () => {
    for (const who of [bob, admin]) {
      for (const [fn, args] of reads(who)) expect((await pgError(call(who, fn, W(args)))).code, fn).toBe('ZD404')
      expect(await lists(who)).not.toMatch(/salary|thread_private/)
    }
    for (const [fn, args] of reads(eve)) expect((await pgError(call(eve, fn, W(args)))).code, fn).toBe('ZD404')
    for (const fn of ['genius_threads_list', 'genius_messages_search', 'genius_export_page', 'genius_import_legacy']) expect((await pgError(call(eve, fn, W(fn === 'genius_messages_search' ? { p_query: 'salary' } : {})))).code, fn).toBe('ZD404')
    // the same id in another workspace is another conversation
    expect((await pgError(call(alice, 'genius_thread_open', W({ p_thread: X }, 'w2')))).code).toBe('ZD404')
  })
  it('the tables themselves answer nobody, and the owner-only helpers are closed', async () => {
    for (const t of ['genius_threads', 'genius_messages', 'genius_turn_requests', 'genius_thread_state', 'genius_thread_members', 'genius_memory_prefs', 'genius_tombstones']) {
      for (const who of [{ user: alice }, 'anon'] as const) expect((await pgError(db.as(who, (q) => q(`select * from public.${t}`)))).code, t).toBe('42501')
    }
    for (const sql of ['genius_project_to_legacy()', `genius_purge_derived('${alice}', 'w1')`, `genius_mark_forgotten('${alice}', '${alice}')`, `genius_thread_role('w1', '${X}', '${alice}')`]) expect((await pgError(db.as({ user: bob }, (q) => q(`select public.${sql}`)))).code, sql).toBe('42501')
    expect((await pgError(db.as('anon', (q) => q(`select public.genius_threads_list('w1')`)))).code).toBe('42501')
  })
  it('sharing is per person, can be read-only, and ends with the workspace membership', async () => {
    await call(alice, 'genius_thread_share', W({ p_thread: X, p_user: bob, p_role: 'viewer' }))
    expect((await call(bob, 'genius_thread_page', W({ p_thread: X })))[0].item.text).toBe('my salary plan')
    expect((await pgError(sync(bob, X, [user('b1', 'hi')]))).code).toBe('ZD403')
    expect((await pgError(call(admin, 'genius_thread_page', W({ p_thread: X })))).code).toBe('ZD404') // shared with bob, not with everyone
    await call(alice, 'genius_thread_share', W({ p_thread: X, p_user: bob, p_role: 'editor' }))
    await sync(bob, X, [user('b1', 'hi')])
    expect((await sync(bob, X, [{ item: user('x1', 'rewritten'), base: 1 }])).conflicts).toHaveLength(1) // not his words
    expect((await pgError(call(alice, 'genius_thread_share', W({ p_thread: X, p_user: eve, p_role: 'viewer' })))).code).toBe('ZD422')
    // an export holds only what a person owns
    expect(JSON.stringify(await call(bob, 'genius_export_page', W()))).not.toContain('salary')
    await call(alice, 'crm_member_remove', W({ p_user: bob }))
    for (const [fn, args] of reads(bob)) expect((await pgError(call(bob, fn, W(args)))).code, fn).toBe('ZD404')
    await call(alice, 'crm_member_upsert', W({ p_user: bob, p_role: 'viewer' }))
    expect((await pgError(call(bob, 'genius_thread_page', W({ p_thread: X })))).code).toBe('ZD404') // coming back does not bring the share back
  })
})

describe('leaving, forgetting and deleting', () => {
  const service = <T,>(fn: (q: any) => Promise<T>) => db.as('service_role', fn)
  const said = (ref: string, startedAt?: string) => service((q) => q(`insert into ai_conversations (tenant_id, user_id, role, content, conversation_ref, provenance) values ($1, $1, 'user', 'I like tea', $2, $3) returning id`, [alice, ref, JSON.stringify(startedAt ? { startedAt } : {})])) as Promise<unknown[]>

  it('exports more than 500 messages completely', async () => {
    const got: string[] = []
    for (let next: any = {}; next;) {
      const r = await call(alice, 'genius_export_page', W({ p_after_thread: next.thread ?? null, p_after_seq: next.seq ?? 0 }))
      got.push(...r.messages.map((m: any) => `${m.threadId}/${m.id}`))
      next = r.next
    }
    const [{ n }] = await db.q<{ n: number }>(`select count(*)::int n from genius_messages m join genius_threads t on t.workspace_id = m.workspace_id and t.id = m.thread_id where t.owner_id = $1 and m.workspace_id = 'w1' and m.deleted_at is null`, [alice])
    expect(n).toBeGreaterThan(1000)
    expect(new Set(got).size).toBe(n)
    expect(got).toHaveLength(n)
  })
  it('a deleted conversation is gone everywhere at once, and neither an open tab nor an old job brings it back', async () => {
    await sync(alice, 'thread_gone', [user('g1', 'the pelican account')])
    expect(await said('geni:w1:main')).toHaveLength(1)
    const before = new Date(Date.now() - 5000).toISOString()
    await call(alice, 'genius_thread_delete', W({ p_thread: 'thread_gone' }))
    expect(await call(alice, 'genius_messages_search', W({ p_query: 'pelican' }))).toEqual([])
    expect(await db.q(`select 1 from genius_messages where thread_id = 'thread_gone'`)).toEqual([])
    expect(await db.q(`select 1 from ai_conversations where conversation_ref = 'geni:w1:main'`)).toEqual([])
    expect((await pgError(sync(alice, 'thread_gone', [user('g1', 'the pelican account')]))).message).toBe('thread_deleted')
    expect(await said('geni:w1:main', before)).toEqual([]) // a job that began before
    expect(await said('geni:w1:main')).toEqual([]) // a job that does not say when it began
    expect(await said('geni:w1:main', new Date(Date.now() + 5000).toISOString())).toHaveLength(1) // said afterwards
    expect(await said('geni:w2:main', before)).toHaveLength(1) // another workspace is not affected
    expect(await call(alice, 'genius_thread_delete', W({ p_thread: 'thread_gone' }))).toMatchObject({ deleted: true, repeat: true })
    expect(JSON.stringify(await db.q('select * from genius_tombstones'))).not.toContain('pelican')
  })
  it('with memory off nothing personal is written, whichever job tries', async () => {
    const at = new Date(Date.now() + 60_000).toISOString()
    await call(alice, 'genius_memory_prefs_set', { p_off: true })
    expect(await said('geni:w1:main', at)).toEqual([])
    expect(await service((q) => q(`select * from ai_upsert_fact($1, $1, 'fact', 'tea', 'likes tea', 'conversation', 0.8, '{}')`, [alice]))).toEqual([])
    await call(alice, 'genius_memory_prefs_set', { p_off: false })
    expect(await call(alice, 'genius_memory_prefs_get')).toEqual({ memoryOff: false })
    expect(await said('geni:w1:main', at)).toHaveLength(1)
  })
  it('after "forget", what was already running cannot write it back', async () => {
    const began = new Date(Date.now() - 1000).toISOString()
    await service((q) => q('select genius_mark_forgotten($1, $1)', [alice]))
    await service((q) => q('select ai_forget($1, $1)', [alice]))
    expect(await said('geni:w2:main', began)).toEqual([])
    expect(await db.q(`select 1 from ai_conversations where user_id = $1`, [alice])).toEqual([])
  })
})

describe('the chat saved before', () => {
  const chat = (u: string) => `chat_${u.replace(/-/g, '')}`
  it('becomes a conversation once, in order, for its proven owner only', async () => {
    const items = [...Array.from({ length: 80 }, (_, i) => (i % 2 ? reply : user)(`old${i}`, `old ${i}`))]
    await call(admin, 'crm_object_upsert', W({ p_kind: 'studio', p_id: chat(admin), p_doc: { v: 1, items, open: { openQuestion: { request: 'r', question: 'q?' } } } }))
    // a row under bob's id that somebody else made is not bob's
    await db.q('alter table crm_objects disable trigger crm_objects_private_chat_guard')
    await db.q(`insert into crm_objects (workspace_id, kind, id, doc, created_by) values ('w1', 'studio', $1, $2, $3)`, [chat(bob), JSON.stringify({ items: [user('p', 'planted')] }), admin])
    await db.q('alter table crm_objects enable trigger crm_objects_private_chat_guard')
    expect(await call(bob, 'genius_import_legacy', W())).toMatchObject({ imported: 0 })
    const r = await call(admin, 'genius_import_legacy', W())
    expect(r).toMatchObject({ imported: 80, repeat: false })
    expect(await call(admin, 'genius_import_legacy', W())).toMatchObject({ imported: 0, repeat: true })
    const open = await call(admin, 'genius_thread_open', W({ p_limit: 200 }))
    expect(open.thread).toMatchObject({ source: 'legacy', incomplete: true, title: 'old 0' })
    expect(open.messages.map((m: any) => m.id)).toEqual(items.map((i) => i.id))
    expect(open.state.state.open.openQuestion.question).toBe('q?')
  })
  it('going back keeps what was written since', async () => {
    const id = (await call(admin, 'genius_thread_open', W())).thread.id
    await sync(admin, id, [user('new1', 'written after the change')])
    await db.q('select genius_project_to_legacy()')
    const doc = (await call(admin, 'crm_get_object', W({ p_kind: 'studio', p_id: chat(admin) }))).doc
    expect(doc.items.at(-1)).toMatchObject({ id: 'new1' })
    expect(doc.items).toHaveLength(80)
  })
  it('deleting the imported conversation deletes the old copy with it', async () => {
    const id = (await call(admin, 'genius_thread_open', W())).thread.id
    await call(admin, 'genius_thread_delete', W({ p_thread: id }))
    expect(await call(admin, 'genius_import_legacy', W())).toMatchObject({ imported: 0 })
    expect(await call(admin, 'genius_thread_open', W())).toEqual({ thread: null })
    expect(await db.q(`select 1 from crm_objects where id = $1`, [chat(admin)])).toEqual([])
  })
})
