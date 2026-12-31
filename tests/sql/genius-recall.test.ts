import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** Migration 1020 with ordinary signed-in people; the server-only functions run as the service role. Synthetic data, no model. */
let db: TestDb
let ann: string, ben: string, eve: string
const as = async (who: string, fn: string, args: Record<string, unknown> = {}): Promise<any> => {
  const r = await rpcClient(db, { user: who }).rpc(fn, args)
  if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code })
  return r.data
}
const W = (args: Record<string, unknown> = {}, ws = 'w1') => ({ p_workspace: ws, ...args })
const say = (who: string, thread: string, items: object[], ws = 'w1') => as(who, 'genius_thread_sync', W({ p_thread: thread, p_items: items.map((item) => ({ item, base: 0 })), p_removed: [] }, ws))
const user = (id: string, text: string) => ({ id, kind: 'user', text })
const one = async (sql: string, p: unknown[] = []) => (await db.q(sql, p) as Record<string, any>[])[0]
const server = async (fn: string, args: unknown[]) => (await one(`select public.${fn}(${args.map((_, i) => `$${i + 1}`).join(',')}) as r`, args)).r
const fact = (who: string, key: string, text: string, prov: object = {}) => db.q(`insert into ai_facts (tenant_id, user_id, kind, key, text, source, provenance) values ($1, $1, 'fact', $2, $3, 'conversation', $4) returning id`, [who, key, text, JSON.stringify(prov)]) as Promise<{ id: string }[]>

beforeAll(async () => {
  db = await createTestDb()
  ;[ann, ben, eve] = [await db.addUser('ann@x.test'), await db.addUser('ben@x.test'), await db.addUser('eve@x.test')]
  await as(ann, 'crm_workspace_create', { p_id: 'w1', p_name: 'One' })
  await as(ann, 'crm_workspace_create', { p_id: 'w2', p_name: 'Two' })
  await as(eve, 'crm_workspace_create', { p_id: 'w9', p_name: 'Eve' })
  await as(ann, 'crm_member_upsert', W({ p_user: ben, p_role: 'admin' }))
}, 120_000)
afterAll(() => db.close())

describe('search', () => {
  it('finds unfinished words, and pages through equal times without a gap or a repeat', async () => {
    await say(ann, 'search_one', Array.from({ length: 45 }, (_, i) => user(`s${i}`, `add onboarding step ${i}`)))
    await db.q(`update genius_messages set created_at = '2026-10-01T00:00:00Z' where thread_id = 'search_one'`)
    const seen: string[] = []
    for (let last: any = null, n = 0; n < 10; n++) {
      const hits = await as(ann, 'genius_search', W({ p_query: 'onboard', ...(last ? { p_before: last.at, p_before_thread: last.threadId, p_before_seq: last.seq } : {}) }))
      if (!hits.length) break
      seen.push(...hits.map((h: any) => h.id)); last = hits.at(-1)
    }
    expect(seen).toEqual(Array.from({ length: 45 }, (_, i) => `s${44 - i}`))
  })
  it('shows the piece that matched, treats operators as words, and never another person’s chat', async () => {
    await say(ann, 'search_two', [user('long', `${'x '.repeat(400)}the zebra invoice ${'y '.repeat(400)}`)])
    const [hit] = await as(ann, 'genius_search', W({ p_query: 'zebra' }))
    expect(hit.text).toContain('zebra invoice'); expect(hit.text.length).toBeLessThan(210)
    expect(await as(ann, 'genius_search', W({ p_query: `zebra' | !x & (` }))).toHaveLength(1)
    expect(await as(ann, 'genius_search', W({ p_query: '  !! ' }))).toEqual([])
    // an administrator of the same workspace, the same person in another workspace, somebody from outside
    expect(await as(ben, 'genius_search', W({ p_query: 'zebra' }))).toEqual([])
    expect(await as(ann, 'genius_search', W({ p_query: 'zebra' }, 'w2'))).toEqual([])
    await expect(as(eve, 'genius_search', W({ p_query: 'zebra' }))).rejects.toThrow()
  })
})

describe('export', () => {
  it.each([0, 499, 500, 501, 1201])('hands over all %i messages of the moment it began, and nothing later', async (n) => {
    const who = await db.addUser(`export${n}@x.test`), ws = `wx${n}`
    await as(who, 'crm_workspace_create', { p_id: ws, p_name: 'X' })
    for (let i = 0; i < n; i += 200) await say(who, `export_${n}`, Array.from({ length: Math.min(200, n - i) }, (_, k) => user(`e${i + k}`, `=cmd ${i + k}`)), ws)
    const m = await as(who, 'genius_export_manifest', W({}, ws))
    const last = new Map(m.threads.map((t: any) => [t.id, t.lastSeq]))
    expect(m.threads.reduce((s: number, t: any) => s + t.messages, 0)).toBe(n)
    if (n) await say(who, `export_${n}`, [user('late', 'written while the export runs')], ws)
    const got: string[] = []
    for (let after: any = null; ;) {
      const p = await as(who, 'genius_export_page', W({ p_after_thread: after?.thread ?? null, p_after_seq: after?.seq ?? 0 }, ws))
      got.push(...p.messages.filter((x: any) => x.seq <= (last.get(x.threadId) as number)).map((x: any) => x.id))
      if (!p.next) break
      after = p.next
    }
    expect(got).toEqual(Array.from({ length: n }, (_, i) => `e${i}`))
  }, 60_000)
  it('stops at the next page when access is taken away in between', async () => {
    const who = await db.addUser('gone@x.test')
    await as(ann, 'crm_member_upsert', W({ p_user: who, p_role: 'viewer' }))
    for (let i = 0; i < 600; i += 200) await say(who, 'gone_chat', Array.from({ length: 200 }, (_, k) => user(`g${i + k}`, 'words')))
    const p = await as(who, 'genius_export_page', W({ p_after_thread: null, p_after_seq: 0 }))
    expect(p.next).toBeTruthy()
    await db.q(`delete from workspace_members where workspace_id = 'w1' and user_id = $1`, [who])
    await expect(as(who, 'genius_export_page', W({ p_after_thread: p.next.thread, p_after_seq: p.next.seq }))).rejects.toThrow()
    await expect(as(who, 'genius_export_manifest', W())).rejects.toThrow()
  }, 60_000)
})

describe('one fact', () => {
  it('forgets it with its copies, keeps the message, and refuses a job that began before', async () => {
    const before = new Date(Date.now() - 60_000).toISOString()
    await say(ann, 'fact_chat', [user('f1', 'remember that Acme renews in March')])
    const [{ id: turn }] = await db.q(`insert into ai_conversations (tenant_id, user_id, conversation_ref, role, content) values ($1, $1, 'geni:w1:fact_chat', 'user', 'remember that Acme renews in March') returning id`, [ann]) as { id: string }[]
    await db.q(`insert into ai_summaries (tenant_id, user_id, conversation_ref, summary, turn_count) values ($1, $1, 'geni:w1:fact_chat', 'Acme renews in March', 2)`, [ann])
    const [{ id }] = await fact(ann, 'acme', 'Acme renews in March', { turn, conversation: 'geni:w1:fact_chat' })
    // somebody else's id does nothing
    expect(await server('genius_fact_forget', [ben, ben, id])).toEqual({ found: false })
    expect(await server('genius_fact_forget', [ann, ann, id])).toMatchObject({ found: true, derived: 2 })
    for (const t of ['ai_facts', 'ai_conversations', 'ai_summaries']) expect(await db.q(`select 1 from ${t} where user_id = $1`, [ann])).toEqual([])
    expect(await as(ann, 'genius_search', W({ p_query: 'renews' }))).toHaveLength(1)
    expect(await fact(ann, 'acme', 'Acme renews in March', { startedAt: before })).toEqual([])
    // said again afterwards, it is a new fact
    expect(await fact(ann, 'acme', 'Acme renews in March', { startedAt: new Date(Date.now() + 1000).toISOString() })).toHaveLength(1)
  })
  it('a correction stays, whatever was still running', async () => {
    const [{ id }] = await fact(ann, 'globex', 'Globex pays monthly', { startedAt: new Date().toISOString() })
    expect(await server('genius_fact_correct', [ann, ann, id, 'Globex pays yearly'])).toMatchObject({ found: true })
    await db.q(`update ai_facts set text = 'Globex pays monthly', source = 'conversation', provenance = $2 where id = $1`, [id, JSON.stringify({ startedAt: new Date(Date.now() - 60_000).toISOString() })])
    const now = await db.q(`select text, source from ai_facts where user_id = $1 and key = 'globex' and deleted_at is null`, [ann])
    expect(now).toEqual([{ text: 'Globex pays yearly', source: 'user_edit' }])
  })
})

describe('memory off, and forgetting everything', () => {
  it('stops new rows and rewritten summaries, and nothing is filled in later', async () => {
    await db.q(`insert into ai_summaries (tenant_id, user_id, conversation_ref, summary, turn_count) values ($1, $1, 'geni:w1:x', 'old words', 2)`, [ben])
    await as(ben, 'genius_memory_prefs_set', { p_off: true })
    expect(await server('genius_memory_state', [ben, ben])).toMatchObject({ off: true })
    expect(await server('genius_memory_state', [ann, ann])).toMatchObject({ off: false })
    await db.q(`update ai_summaries set summary = 'new words' where user_id = $1`, [ben])
    expect((await one(`select summary from ai_summaries where user_id = $1`, [ben])).summary).toBe('old words')
    // the log of how a turn went stays, without what was said
    await db.q(`insert into ai_audit_log (tenant_id, user_id, surface, query, outcome) values ($1, $1, 'geni', 'private words', 'ok')`, [ben])
    expect(await db.q(`select query, outcome from ai_audit_log where user_id = $1`, [ben])).toEqual([{ query: null, outcome: 'ok' }])
    expect(await fact(ben, 'k', 'something said while memory is off')).toEqual([])
    expect(await as(ben, 'genius_pref_set', W({ p_key: 'currency', p_value: 'EUR' }))).toEqual({ saved: false, memoryOff: true })
    await as(ben, 'genius_memory_prefs_set', { p_off: false })
    expect(await db.q(`select 1 from ai_facts where user_id = $1`, [ben])).toEqual([])
  })
  it('forgets everything of one person only, preferences included, and queued work cannot bring it back', async () => {
    await as(ben, 'genius_pref_set', W({ p_key: 'currency', p_value: 'EUR' }))
    await as(ann, 'genius_pref_set', W({ p_key: 'currency', p_value: 'GBP' }))
    await fact(ben, 'k2', 'Ben likes short answers', { startedAt: new Date().toISOString() })
    const began = new Date(Date.now() - 5000).toISOString()
    await server('genius_forget_all', [ben, ben])
    expect(await as(ben, 'genius_prefs', W())).toEqual([])
    expect(await db.q(`select 1 from ai_facts where user_id = $1`, [ben])).toEqual([])
    expect(await fact(ben, 'k3', 'late job', { startedAt: began })).toEqual([])
    expect(await as(ann, 'genius_prefs', W())).toMatchObject([{ key: 'currency', value: 'GBP' }])
    // the ledger stays append-only for everybody and everything else
    await expect(db.q(`delete from memstrata_facts where subject = $1`, [`member:${ann}`])).rejects.toThrow(/append-only/)
  })
})

describe('dated preferences', () => {
  const at = (prefs: any[], t: string) => prefs.find((p) => Date.parse(p.from) <= Date.parse(t) && (!p.to || Date.parse(p.to) > Date.parse(t)))?.value
  it('"Use GBP", then "from 1 March use USD": February and March are both right', async () => {
    await as(ann, 'genius_pref_forget', W({ p_key: 'currency' }))
    await as(ann, 'genius_pref_set', W({ p_key: 'currency', p_value: 'GBP' }))
    const r = await as(ann, 'genius_pref_set', W({ p_key: 'currency', p_value: 'USD', p_from: '2027-03-01T00:00:00Z' }))
    expect(at(r.prefs, '2027-02-15')).toBe('GBP'); expect(at(r.prefs, '2027-03-01')).toBe('USD')
    // another member and another workspace have nothing of it
    expect(await as(ben, 'genius_prefs', W())).toEqual([])
    expect(await as(ann, 'genius_prefs', W({}, 'w2'))).toEqual([])
  })
  it('"GBP was always wrong" changes the past too, and forgetting removes it completely', async () => {
    const r = await as(ann, 'genius_pref_set', W({ p_key: 'currency', p_wrong: 'GBP' }))
    expect(at(r.prefs, '2027-02-15')).toBe('USD')
    expect(await as(ann, 'genius_pref_forget', W({ p_key: 'currency' }))).toMatchObject({ forgotten: expect.any(Number) })
    expect(await db.q(`select 1 from memstrata_facts where subject = $1`, [`member:${ann}`])).toEqual([])
  })
})

describe('rights and the way back', () => {
  it('server-only functions are closed to signed-in people, and nothing at all is open to visitors', async () => {
    for (const [fn, args] of [['genius_fact_forget', { p_tenant: ann, p_user: ann, p_id: ann }], ['genius_forget_all', { p_tenant: ann, p_user: ann }], ['genius_memory_state', { p_tenant: ann, p_user: ann }]] as const) await expect(as(eve, fn, args)).rejects.toThrow(/permission denied/)
    const open = await db.q(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'genius%' and p.prorettype <> 'trigger'::regtype and has_function_privilege('anon', p.oid, 'execute')`)
    expect(open).toEqual([])
  })
  it('every server-only function of 1020 is closed to signed-in people and visitors, also for their own rows', async () => {
    const rows = await db.q(`select p.proname, has_function_privilege('authenticated', p.oid, 'execute') as person, has_function_privilege('anon', p.oid, 'execute') as visitor from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('genius_fact_forget', 'genius_fact_correct', 'genius_forget_all', 'genius_memory_state', 'genius_purge_fact', 'genius_memory_gate', 'genius_audit_words') order by 1`)
    expect(rows).toHaveLength(7)
    expect(rows.filter((r: any) => r.person || r.visitor)).toEqual([])
    await expect(as(ann, 'genius_fact_correct', { p_tenant: ann, p_user: ann, p_id: ann, p_text: 'x' })).rejects.toThrow(/permission denied/)
  })
  it('an administrator exports only their own chats and cannot touch another member’s preferences', async () => {
    await say(ann, 'only_ann', [user('oa1', 'words only ann may read')])
    await as(ann, 'genius_pref_set', W({ p_key: 'language', p_value: 'German' }))
    const m = await as(ben, 'genius_export_manifest', W())
    expect(m.threads).toEqual([])
    expect((await as(ben, 'genius_export_page', W({ p_after_thread: null, p_after_seq: 0 }))).messages).toEqual([])
    expect(await as(ben, 'genius_pref_forget', W({ p_key: 'language' }))).toEqual({ forgotten: 0 })
    expect(await as(ann, 'genius_prefs', W())).toMatchObject([{ key: 'language', value: 'German' }])
    // the ledger table itself shows a member nothing about another one
    expect(await db.as({ user: ben }, (q) => q(`select subject from memstrata_facts where subject = $1`, [`member:${ann}`])).catch(() => [])).toEqual([])
  })
  it('somebody from outside, and a member who was removed, get an error from every function a person may call', async () => {
    const was = await db.addUser('was@x.test')
    await as(ann, 'crm_member_upsert', W({ p_user: was, p_role: 'viewer' }))
    await say(was, 'was_chat', [user('wc1', 'zebra of a member who leaves')])
    await as(was, 'genius_pref_set', W({ p_key: 'currency', p_value: 'EUR' }))
    expect(await as(was, 'genius_search', W({ p_query: 'zebra' }))).toHaveLength(1)
    await db.q(`delete from workspace_members where workspace_id = 'w1' and user_id = $1`, [was])
    for (const who of [eve, was]) for (const [fn, args] of [['genius_search', { p_query: 'zebra' }], ['genius_export_manifest', {}], ['genius_prefs', {}], ['genius_pref_set', { p_key: 'currency', p_value: 'USD' }], ['genius_pref_forget', { p_key: 'currency' }]] as const) await expect(as(who, fn, W(args)), `${fn}`).rejects.toThrow()
  })
  it('after its rollback nothing of a person is readable for others, and forgetting everything still works', async () => {
    const sql = (p: string) => readFileSync(new URL(`../../supabase/${p}`, import.meta.url), 'utf8')
    const facts = (await one('select count(*)::int as n from memstrata_facts')).n
    await db.pg.exec(sql('rollback/1020_genius_recall.down.sql'))
    // a second time changes nothing and does not fail
    await db.pg.exec(sql('rollback/1020_genius_recall.down.sql'))
    await db.pg.exec(sql('migrations/1010_genius_threads.sql'))
    expect((await one('select count(*)::int as n from memstrata_facts')).n).toBe(facts)
    expect(await as(ben, 'genius_messages_search', W({ p_query: 'ann' }))).toEqual([])
    await expect(as(ann, 'genius_forget_all', { p_tenant: ann, p_user: ann })).rejects.toThrow(/permission denied/)
    expect(await server('genius_forget_all', [ann, ann])).toMatchObject({ preferences: expect.any(Number) })
    expect(await db.q(`select 1 from memstrata_facts where subject = $1`, [`member:${ann}`])).toEqual([])
    await db.pg.exec(sql('migrations/1020_genius_recall.sql'))
    expect(await as(ann, 'genius_search', W({ p_query: 'zebra' }))).toHaveLength(1)
  }, 60_000)
  it('runs twice, and its rollback with 1010 after it leaves chats and the old gate', async () => {
    const sql = (p: string) => readFileSync(new URL(`../../supabase/${p}`, import.meta.url), 'utf8')
    await db.pg.exec(sql('migrations/1020_genius_recall.sql'))
    const before = (await one('select count(*)::int as n from genius_messages')).n
    await db.pg.exec(sql('rollback/1020_genius_recall.down.sql'))
    await db.pg.exec(sql('migrations/1010_genius_threads.sql'))
    expect((await one('select count(*)::int as n from genius_messages')).n).toBe(before)
    await expect(as(ann, 'genius_search', W({ p_query: 'zebra' }))).rejects.toThrow()
    expect(await as(ann, 'genius_messages_search', W({ p_query: 'zebra' }))).toHaveLength(1)
    await db.pg.exec(sql('migrations/1020_genius_recall.sql'))
    expect(await as(ann, 'genius_search', W({ p_query: 'zebra' }))).toHaveLength(1)
  }, 60_000)
})
