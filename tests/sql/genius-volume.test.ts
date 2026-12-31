import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadsBody } from '#/genius/threads/contracts'
import { handleMemory } from '#/server/ai/api'
import { CrmRepository } from '#/server/crm/repository'
import { listChatFiles, readChatFile, sweepFiles } from '#/server/genius/chatFiles'
import { handleThreads } from '#/server/genius/threads'
import { listFiles } from '#/server/storage'
import { createTestDb, rpcClient, type TestDb } from './harness'
import { FakeStorage, fileCtx } from './fakeStorage'
import { restBridge } from './restBridge'

/**
 * More than 1,200 of everything a person can export: the page's own export functions, the real server code and the real SQL. Only the network
 * between them is replaced, and the object storage is SIMULATED (a local folder). Synthetic data only.
 */
const N = 1205
const net = vi.hoisted(() => ({ who: '', serve: (async () => ({})) as (path: string, body: unknown) => Promise<unknown> }))
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<object>()), api: (path: string, o: { body?: unknown } = {}) => net.serve(path, o.body) }))
vi.mock('#/genius/ai/cache', async (orig) => {
  const m = await orig<typeof import('#/genius/ai/cache')>()
  return { ...m, RateLimiter: class extends m.RateLimiter { constructor(limit: number, windowMs: number) { super(limit, windowMs, () => Date.now()) } } }
})
import { exportChats, exportDesigns, exportPrefs, listThreads, searchThreads } from '#/genius/service/chatThreads'
import { listMyFiles } from '#/genius/service/chatFiles'

const SB = 'http://volume.local'
let db: TestDb, store: FakeStorage, dir = '', ann = '', ben = ''
const crm = (u: string) => ({ config: { supabaseUrl: SB }, userId: u, repo: new CrmRepository(rpcClient(db, { user: u }) as never, u) }) as never
const threads = (u: string, body: object) => handleThreads(crm(u), body as ThreadsBody) as Promise<any>
const memory = (u: string, body: object) => handleMemory({ ...fileCtx(db, store, u), config: { supabaseUrl: SB, serviceRoleKey: 's', ai: {} } } as never, body as never, restBridge(db, SB)) as Promise<any>
const distinct = (rows: Record<string, unknown>[], ...k: string[]) => new Set(rows.map((r) => k.map((x) => r[x]).join('/'))).size
const sorted = (rows: Record<string, unknown>[], k: string) => rows.every((r, i) => !i || String(rows[i - 1][k]) >= String(r[k]))
const count = async (from: string, p: unknown[] = []) => (await db.q<{ n: number }>(`select count(*)::int n from ${from}`, p))[0].n
/** `n` stored files of one person in one chat; the rows are made in SQL, the bytes of the first three exist */
async function files(owner: string, ws: string, thread: string, n: number, tag: string) {
  await db.q(`with u as (insert into user_files (owner_id, object_path, file_name, mime_type, size_bytes, status) select $1::uuid, $1 || '/${tag}' || i || '.txt', '${tag}' || i || '.txt', 'text/plain', 1, 'ready' from generate_series(1, $4::int) i returning id, file_name)
    insert into genius_files (file_id, workspace_id, thread_id, owner_id, name, kind, sha256, version) select id, $2, $3, $1::uuid, file_name, 'txt', repeat('a', 64), 1 from u`, [owner, ws, thread, n])
  await db.q('select recalculate_storage($1)', [owner])
}

beforeAll(async () => {
  db = await createTestDb()
  dir = mkdtempSync(join(tmpdir(), 'zedue-volume-'))
  store = new FakeStorage(dir, () => db)
  ;[ann, ben] = [await db.addUser('ann@v.test'), await db.addUser('ben@v.test')]
  net.who = ann
  net.serve = (path, body) => {
    if (path === '/api/genius-threads') return threads(net.who, body as object)
    const q = new URL(path, SB).searchParams
    return listChatFiles(fileCtx(db, store, net.who), q.get('ws')!, q.get('thread'), q.get('after')) as Promise<unknown>
  }
  for (const w of ['w1', 'w2']) await rpcClient(db, { user: ann }).rpc('crm_workspace_create', { p_id: w, p_name: w })
  await rpcClient(db, { user: ann }).rpc('crm_member_upsert', { p_workspace: 'w1', p_user: ben, p_role: 'admin' })
  // N chats with one message each, all at the same moment: the hardest case for going page by page
  for (let i = 0; i < N; i++) await rpcClient(db, { user: ann }).rpc('genius_thread_sync', { p_workspace: 'w1', p_thread: `volume_${i}`, p_items: [{ base: 0, item: { id: 'm1', kind: 'user', text: `walnut order ${i}` } }], p_removed: [] })
  await db.q(`update genius_threads set last_activity_at = '2026-11-01T00:00:00Z'`); await db.q(`update genius_messages set created_at = '2026-11-01T00:00:00Z'`)
  for (const [u, n, tag] of [[ann, N, 'ann'], [ben, 3, 'ben']] as const) {
    await db.q(`insert into ai_facts (tenant_id, user_id, kind, key, text, updated_at) select $1, $1, 'fact', 'k' || i, '${tag} fact ' || i, now() - i * interval '1 minute' from generate_series(1, $2::int) i`, [u, n])
    await db.q(`insert into ai_summaries (tenant_id, user_id, conversation_ref, summary) select $1, $1, 'geni:w1:volume_' || i, '${tag} summary ' || i from generate_series(1, $2::int) i`, [u, n])
    await db.q(`insert into ai_knowledge (tenant_id, user_id, ref, title, body) select $1, $1, 'r' || i, 't', '${tag} body ' || i from generate_series(1, $2::int) i`, [u, n])
    await db.q(`insert into ai_conversations (tenant_id, user_id, conversation_ref, role, content) select $1, $1, 'geni:w1:volume_' || i, 'user', '${tag} line ' || i from generate_series(1, $2::int) i`, [u, n])
    await db.q(`insert into memstrata_facts (workspace_id, subject, predicate, kind, value, valid_from, recorded_from, recorded_to) select 'w1', 'member:' || $1, 'pref_' || i, 'preference', to_jsonb('${tag} ' || i), '2026-01-01', '2026-01-01', case when i % 2 = 0 then '2026-02-01'::timestamptz end from generate_series(1, $2::int) i`, [u, n])
    await db.q(`insert into genius_designs (workspace_id, user_id, id, kind, title, revision, thread_id) select 'w1', $1::uuid, 'design_' || i, 'blueprint', '${tag}', $2::int, 'volume_1' from generate_series(1, 5) i`, [u, n / 5 | 0 || 1])
    await db.q(`insert into genius_design_revisions (workspace_id, user_id, design_id, revision, content) select 'w1', $1::uuid, 'design_' || i, r, jsonb_build_object('by', '${tag}', 'r', r) from generate_series(1, 5) i, generate_series(1, $2::int) r`, [u, n / 5 | 0 || 1])
  }
  await files(ann, 'w1', 'volume_0', N, 'a'); await files(ann, 'w2', 'elsewhere_1', 2, 'other')
}, 240_000)
let minute = 0
beforeEach(() => { vi.restoreAllMocks(); const now = Date.now, plus = ++minute * 61_000; vi.spyOn(Date, 'now').mockImplementation(() => now.call(Date) + plus); net.who = ann })
afterAll(async () => { vi.restoreAllMocks(); await db?.close(); if (dir) rmSync(dir, { recursive: true, force: true }) })

describe(`complete with ${N} of each`, () => {
  it('facts, summaries, knowledge and conversations of the AI memory: all, once, newest first, only one’s own', async () => {
    const { data } = await memory(ann, { action: 'export' })
    for (const [k, by] of [['facts', 'updated_at'], ['summaries', 'updated_at'], ['knowledge', 'updated_at'], ['conversations', 'created_at']]) {
      expect(data[k], k).toHaveLength(N); expect(data.counts[k]).toBe(N); expect(distinct(data[k], 'id')).toBe(N); expect(sorted(data[k], by), k).toBe(true)
    }
    expect(JSON.stringify(data)).not.toContain('ben ')
    expect((await memory(ben, { action: 'export' })).data.counts).toEqual({ facts: 3, summaries: 3, knowledge: 3, conversations: 3 })
  })
  it('the memory panel lists every fact, and the last one can be forgotten', async () => {
    const { facts } = await memory(ann, { action: 'list' })
    expect(facts).toHaveLength(N); expect(sorted(facts, 'updated_at')).toBe(true)
    await memory(ann, { action: 'forgetFact', id: facts[N - 1].id })
    expect((await memory(ann, { action: 'list' })).facts).toHaveLength(N - 1)
  })
  it('chats with their messages, and what is written while it runs is not in it', async () => {
    const first = net.serve
    let once = true
    net.serve = async (p, b) => { const r = await first(p, b); if (once && (b as { action?: string })?.action === 'manifest') { once = false; await threads(ann, { action: 'sync', workspaceId: 'w1', threadId: 'volume_7', items: [{ base: 0, item: { id: 'late', kind: 'user', text: 'later' } }], removed: [] }) } return r }
    const r = await exportChats('w1'); net.serve = first
    expect(r.manifest!.threads).toHaveLength(N); expect(r.messages).toHaveLength(N)
    expect(distinct(r.messages, 'threadId', 'seq')).toBe(N); expect(JSON.stringify(r.messages)).not.toContain('later')
    await threads(ann, { action: 'sync', workspaceId: 'w1', threadId: 'volume_7', items: [], removed: ['late'] })
  })
  it('the list of chats and the search go on to the end, also when everything has the same time', async () => {
    await db.q(`update genius_threads set last_activity_at = '2026-11-01T00:00:00Z'`)
    const ids = new Set<string>(); let rows = 0
    for (let before: { at: string; id: string } | undefined; ;) {
      const page = await listThreads('w1', { before }); if (!page.length) break
      page.forEach((t) => ids.add(t.id)); rows += page.length; before = { at: page[page.length - 1].lastActivityAt, id: page[page.length - 1].id }
    }
    expect([rows, ids.size]).toEqual([N, N])
    const hits = new Set<string>(); let found = 0
    for (let after: { at: string; threadId: string; seq: number } | undefined; ;) {
      const page = await searchThreads('w1', 'walnut', { after }); if (!page.length) break
      page.forEach((h) => hits.add(h.threadId)); found += page.length; const l = page[page.length - 1]; after = { at: l.at, threadId: l.threadId, seq: l.seq }
    }
    expect([found, hits.size]).toEqual([N, N])
  }, 60_000)
  it('design revisions in order, and preferences with those that were replaced', async () => {
    const d = (await exportDesigns('w1'))!
    expect(d).toHaveLength(N); expect(distinct(d, 'designId', 'revision')).toBe(N)
    expect(d.every((x, i) => !i || d[i - 1].designId !== x.designId || Number(x.revision) === Number(d[i - 1].revision) + 1)).toBe(true)
    expect(d[0]).toMatchObject({ designId: 'design_1', revision: 1, content: { by: 'ann', r: 1 } }); expect(JSON.stringify(d)).not.toContain('"ben"')
    const p = (await exportPrefs('w1'))!
    expect(p).toHaveLength(N); expect(distinct(p, 'id')).toBe(N); expect(p.filter((x) => x.replaced)).toHaveLength((N - 1) / 2); expect(JSON.stringify(p)).not.toContain('ben ')
  })
  it('attachments with name, size and checksum, and the Files page', async () => {
    const f = (await listMyFiles('w1'))!
    expect(f).toHaveLength(N); expect(distinct(f as never, 'id')).toBe(N); expect(f[0]).toMatchObject({ threadId: 'volume_0', size: 1, sha256: 'a'.repeat(64), mime: 'text/plain' })
    const all = await listFiles(fileCtx(db, store, ann))
    expect(all).toHaveLength(N + 2); expect(distinct(all as never, 'id')).toBe(N + 2)
  })
  it('another person, and the same person in another workspace, get none of it', async () => {
    expect(await listMyFiles('w2')).toHaveLength(2); expect(await exportDesigns('w2')).toEqual([]); expect(await exportPrefs('w2')).toEqual([]); expect((await exportChats('w2')).messages).toEqual([])
    net.who = ben // the account changes on the same page
    expect(await listMyFiles('w1')).toEqual([]); expect(await exportDesigns('w1')).toHaveLength(5); expect(await exportPrefs('w1')).toHaveLength(3); expect((await exportChats('w1')).messages).toEqual([])
    await expect(exportDesigns('w2')).rejects.toBeTruthy(); await expect(exportPrefs('w2')).rejects.toBeTruthy(); await expect(listMyFiles('w2')).rejects.toBeTruthy()
    for (const fn of ['genius_designs_export', 'genius_prefs_export']) expect((await rpcClient(db, 'anon').rpc(fn, { p_workspace: 'w1', p_until: new Date().toISOString() })).error?.message).toMatch(/permission denied/)
  })
  it('a page that fails fails the export, and an older database is said to be one', async () => {
    const ok = net.serve; let n = 0
    net.serve = async (p, b) => { if (++n === 3) throw new Error('cut off'); return ok(p, b) }
    await expect(exportDesigns('w1')).rejects.toThrow('cut off')
    net.serve = async () => ({ ok: true, available: true, designs: null, preferences: null, next: null })
    expect([await exportDesigns('w1'), await exportPrefs('w1')]).toEqual([null, null]); net.serve = ok
  })
})

describe('deleting reaches everything, and nothing comes back', () => {
  it('a chat: messages, search, designs, what the AI memory copied from chats, cached answers, all its files', async () => {
    await db.q(`insert into ai_qa_cache (tenant_id, user_id, route, question, question_norm, answer, expires_at) values ($1, $1, 'memory_recall', 'q', 'q', 'walnut', now() + interval '1 hour')`, [ann])
    await threads(ann, { action: 'delete', workspaceId: 'w1', threadId: 'volume_0', confirm: true })
    expect((await searchThreads('w1', 'walnut order 0')).some((h) => h.threadId === 'volume_0')).toBe(false)
    expect(await listMyFiles('w1')).toEqual([])
    expect(await count('ai_conversations where user_id = $1', [ann])).toBe(0); expect(await count('ai_summaries where user_id = $1', [ann])).toBe(0); expect(await count('ai_qa_cache where user_id = $1', [ann])).toBe(0)
    // another person's memory of the same workspace is not touched
    expect(await count('ai_conversations where user_id = $1', [ben])).toBe(3)
    expect(await count('storage_purges')).toBe(N)
    let removed = 0; for (let i = 0; i < 20 && (await count('storage_purges')); i++) removed += (await sweepFiles(fileCtx(db, store, ann).admin, 500))!.removed
    expect(removed).toBe(N)
    expect((await db.q<{ n: number }>('select used_bytes::int n from storage_usage where user_id = $1', [ann]))[0].n).toBe(2)
    // a page that was open all the time sends its copy again
    const again = await threads(ann, { action: 'sync', workspaceId: 'w1', threadId: 'volume_0', items: [{ base: 0, item: { id: 'm1', kind: 'user', text: 'walnut again' } }], removed: [] }).then(() => 'saved', (e: { code?: string }) => e.code)
    expect(again).not.toBe('saved'); expect(await count(`genius_threads where id = 'volume_0'`)).toBe(0)
  })
  it('a chat takes its designs; a deleted design cannot be saved back by an open page', async () => {
    const save = (u: string, id: string) => rpcClient(db, { user: u }).rpc('genius_design_save', { p_workspace: 'w1', p_id: id, p_kind: 'blueprint', p_title: 't', p_state: {}, p_expected: 0, p_content: { a: 1 } })
    expect((await save(ann, 'solo')).error).toBeNull()
    await rpcClient(db, { user: ann }).rpc('genius_design_delete', { p_workspace: 'w1', p_id: 'solo' })
    expect((await save(ann, 'solo')).error?.message).toBeTruthy(); expect(await count(`genius_designs where id = 'solo'`)).toBe(0)
    expect((await save(ben, 'solo')).error).toBeNull() // the mark is about one person's design
    await threads(ann, { action: 'delete', workspaceId: 'w1', threadId: 'volume_1', confirm: true })
    expect(await exportDesigns('w1')).toEqual([])
  })
  it('a preference goes with its past; "forget everything" leaves no fact, copy or preference, and a late write of an old turn is refused', async () => {
    await rpcClient(db, { user: ann }).rpc('genius_pref_forget', { p_workspace: 'w1', p_key: 'pref_2' })
    expect((await exportPrefs('w1'))!.some((p) => p.key === 'pref_2')).toBe(false); expect(await exportPrefs('w1')).toHaveLength(N - 1)
    await db.q(`insert into ai_conversations (tenant_id, user_id, conversation_ref, role, content) select $1, $1, 'geni:w1:volume_5', 'user', 'x' || i from generate_series(1, $2::int) i`, [ann, N])
    const began = new Date(Date.now() - minute * 61_000 - 60_000).toISOString()
    await memory(ann, { action: 'forget', confirm: true })
    for (const t of ['ai_facts', 'ai_summaries', 'ai_knowledge', 'ai_conversations', 'ai_qa_cache']) expect(await count(`${t} where user_id = $1`, [ann]), t).toBe(0)
    expect(await exportPrefs('w1')).toEqual([])
    await db.q(`insert into ai_facts (tenant_id, user_id, kind, key, text, provenance) values ($1, $1, 'fact', 'late', 'from before', $2)`, [ann, JSON.stringify({ startedAt: began })]).catch(() => null)
    expect(await count('ai_facts where user_id = $1', [ann])).toBe(0)
    expect(await count('ai_facts where user_id = $1', [ben])).toBe(3)
    // "forget everything" is about memory: chats and files stay
    expect(await count('genius_threads where owner_id = $1', [ann])).toBe(N - 2)
    const f = (await listChatFiles(fileCtx(db, store, ann), 'w2', null, null)).files
    expect(f).toHaveLength(2)
    await expect(readChatFile(fileCtx(db, store, ben), 'w2', f[0].id)).rejects.toMatchObject({ status: 404 })
  })
})
