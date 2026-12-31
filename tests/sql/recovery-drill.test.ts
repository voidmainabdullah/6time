import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import { deleteChatFile, listChatFiles, readChatFile, sweepFiles, uploadChatFile } from '#/server/genius/chatFiles'
import { handleThreads } from '#/server/genius/threads'
import { createTestDb, rpcClient, type TestDb } from './harness'
import { FakeStorage, fileCtx } from './fakeStorage'

/**
 * Recovery drill, isolated and local: a real Postgres engine in this process (PGlite), a real copy of its data directory as the backup, and
 * SIMULATED object storage (a folder on disk). It shows that the steps in docs/memory-continuity.md work and in which order; it does not show
 * how long Supabase takes, nor that a Supabase backup is complete. Synthetic data only. Times are printed at the end.
 */
let live: TestDb, back: TestDb, db: TestDb, store: FakeStorage, dir = ''
let ann = '', ben = '', cat = '', dan = '', eli = ''
let dump: Blob, journalFile = ''
const kept: Record<string, string> = {}
const times: Record<string, number> = {}
const timed = async <T>(name: string, run: () => Promise<T>) => { const t = performance.now(); try { return await run() } finally { times[name] = Math.round(performance.now() - t) } }
const ctx = (u: string) => fileCtx(db, store, u)
const threads = (u: string, body: object) => handleThreads({ config: { supabaseUrl: 'http://drill' }, userId: u, repo: new CrmRepository(rpcClient(db, { user: u }) as never, u) } as never, body as never) as Promise<any>
const say = (u: string, threadId: string, id = 'm1', text = `text of ${threadId}`) => threads(u, { action: 'sync', workspaceId: 'w1', threadId, items: [{ base: 0, item: { id, kind: 'user', text } }], removed: [] })
const rpc = async (u: string, fn: string, a: object) => { const r = await rpcClient(db, { user: u }).rpc(fn, a as never); if (r.error) throw new Error(`${fn}: ${r.error.message}`); return r.data as any }
const server = async (fn: string, a: object = {}) => { const r = await rpcClient(db, 'service_role').rpc(fn, a as never); if (r.error) throw new Error(`${fn}: ${r.error.message}`); return r.data as any }
const up = async (u: string, thread: string, name: string, body: string) => {
  const f = new FormData(); f.append('workspaceId', 'w1'); f.append('threadId', thread); f.append('file', new File([body], name))
  const r = await uploadChatFile(ctx(u), new Request('http://d.local', { method: 'POST', body: f })); if (!r.available) throw new Error('not available'); return r.file.id
}
const text = async (u: string, id: string) => (await readChatFile(ctx(u), 'w1', id)).text()
const count = async (from: string, p: unknown[] = []) => (await db.q<{ n: number }>(`select count(*)::int n from ${from}`, p))[0].n
const pathOf = async (id: string) => (await db.q<{ p: string }>('select object_path p from user_files where id = $1', [id]))[0].p
const fact = (u: string, key: string) => db.q<{ id: string }>(`insert into ai_facts (tenant_id, user_id, kind, key, text) values ($1, $1, 'fact', $2, 'about ' || $2) returning id`, [u, key])
const sql = (p: string) => readFileSync(`supabase/${p}`, 'utf8')

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'zedue-drill-'))
  journalFile = join(dir, 'journal.json')
  db = live = await createTestDb()
  store = new FakeStorage(join(dir, 'bucket'), () => db)
  ;[ann, ben, cat, dan] = [await db.addUser('ann@d.test'), await db.addUser('ben@d.test'), await db.addUser('cat@d.test'), await db.addUser('dan@d.test')]
  eli = await db.addUser('eli@d.test')
  await rpc(ann, 'crm_workspace_create', { p_id: 'w1', p_name: 'One' })
  for (const u of [ben, cat, dan]) await rpc(ann, 'crm_member_upsert', { p_workspace: 'w1', p_user: u, p_role: 'member' })
  // ------------------------------------------------ what exists when the backup is made
  for (const t of ['chat_keep1', 'chat_gone1', 'chat_share']) await say(ann, t)
  for (let i = 0; i < 200; i++) await say(ann, `chat_bulk${i}`)
  await say(cat, 'chat_cat01')
  kept.keep = await up(ann, 'chat_keep1', 'keep.txt', 'keep me'); kept.lost = await up(ann, 'chat_keep1', 'lost.txt', 'object gets lost')
  kept.gone = await up(ann, 'chat_gone1', 'gone.txt', 'goes with its chat'); kept.single = await up(ann, 'chat_keep1', 'single.txt', 'deleted alone'); kept.cats = await up(cat, 'chat_cat01', 'cat.txt', 'cat file')
  for (const k of ['globex', 'acme']) await fact(ann, k)
  await fact(ben, 'ben'); await fact(dan, 'dan')
  await db.q(`insert into ai_conversations (tenant_id, user_id, conversation_ref, role, content) values ($1, $1, 'geni:w1:chat_gone1', 'user', 'copied from the chat')`, [ann])
  await db.q(`insert into ai_qa_cache (tenant_id, user_id, route, question, question_norm, answer, expires_at) values ($1, $1, 'memory_recall', 'q', 'q', 'an answer that used the chat', now() + interval '1 day')`, [ann])
  await db.q(`insert into memstrata_facts (workspace_id, subject, predicate, kind, value, valid_from) values ('w1', 'member:' || $1, 'currency', 'preference', '"USD"', '2026-01-01'), ('w1', 'member:' || $1, 'language', 'preference', '"en"', '2026-01-01')`, [ann])
  for (const d of ['design_a', 'design_b']) await rpc(ann, 'genius_design_save', { p_workspace: 'w1', p_id: d, p_kind: 'blueprint', p_title: d, p_state: {}, p_expected: 0, p_content: { d } })
  await threads(ann, { action: 'share', workspaceId: 'w1', threadId: 'chat_share', userId: ben, role: 'viewer' })
  dump = await timed('backup database', () => live.pg.dumpDataDir('none') as Promise<Blob>)
  await timed('backup objects', async () => store.copyTo(join(dir, 'bucket-backup')))
  // ------------------------------------------------ what people did after it
  await threads(ann, { action: 'delete', workspaceId: 'w1', threadId: 'chat_gone1', confirm: true })
  await deleteChatFile(ctx(ann), 'w1', kept.single)
  const [globex] = await db.q<{ id: string }>(`select id from ai_facts where key = 'globex'`)
  await server('genius_fact_forget', { p_tenant: ann, p_user: ann, p_id: globex.id })
  await rpc(ann, 'genius_pref_forget', { p_workspace: 'w1', p_key: 'currency' }); await rpc(ann, 'genius_design_delete', { p_workspace: 'w1', p_id: 'design_a' })
  await server('genius_forget_all', { p_tenant: ben, p_user: ben }); await rpc(dan, 'genius_memory_prefs_set', { p_off: true })
  await rpc(ann, 'crm_member_remove', { p_workspace: 'w1', p_user: cat }); await rpc(ann, 'crm_member_upsert', { p_workspace: 'w1', p_user: dan, p_role: 'viewer' })
  await threads(ann, { action: 'share', workspaceId: 'w1', threadId: 'chat_share', userId: ben, role: null })
  kept.newer = await up(ann, 'chat_keep1', 'newer.txt', 'after the backup'); kept.newerPath = await pathOf(kept.newer)
  await db.q('delete from auth.users where id = $1', [eli])
  await sweepFiles(ctx(ann).admin)
  await timed('write the journal', async () => writeFileSync(journalFile, JSON.stringify(await server('genius_deletion_journal'))))
}, 240_000)
afterAll(async () => {
  console.info('[recovery drill, ms]', JSON.stringify(times))
  await live?.close(); await back?.close(); if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('restoring a backup from before the deletions', () => {
  it('the journal holds ids and times, and none of the content', () => {
    const j = readFileSync(journalFile, 'utf8')
    for (const s of ['goes with', 'gone.txt', 'text of', 'about ', 'USD', 'copied']) expect(j).not.toContain(s)
  })
  it('the backup alone brings deleted things back: nobody may be let in yet', async () => {
    db = back = await timed('restore database', () => createTestDb({ backup: dump }))
    expect(await count(`genius_threads where id = 'chat_gone1'`)).toBe(1); expect(await count(`ai_facts where key = 'globex'`)).toBe(1)
    expect(await count('workspace_members where user_id = $1', [cat])).toBe(1); expect(await count('genius_memory_prefs where memory_off')).toBe(0)
  })
  it('an interrupted run of the deletions changes nothing, and the next one does all of it', async () => {
    const j = readFileSync(journalFile, 'utf8')
    await db.pg.exec('begin'); await db.q('select genius_reapply_deletions($1)', [j]); await db.pg.exec('rollback')
    expect(await count(`genius_threads where id = 'chat_gone1'`)).toBe(1)
    const r = await timed('apply the deletions again', () => server('genius_reapply_deletions', { p_journal: JSON.parse(j) }))
    expect(r.applied).toBeGreaterThanOrEqual(6); expect(r.membersRemoved).toBe(1)
    expect(await server('genius_reapply_deletions', { p_journal: JSON.parse(j) })).toEqual({ applied: 0, membersRemoved: 0, sharesRemoved: 0, rolesChanged: 0, accountsToDelete: [eli] })
    expect(r).toMatchObject({ sharesRemoved: 1, rolesChanged: 1 })
  })
  it('chat, copies, cached answer, file, fact, preference and design are gone again; Memory Off and the removed member are back in force', async () => {
    expect(await count(`genius_threads where id = 'chat_gone1'`)).toBe(0); expect(await count('ai_conversations')).toBe(0); expect(await count('ai_qa_cache')).toBe(0)
    for (const f of [kept.gone, kept.single]) await expect(text(ann, f)).rejects.toMatchObject({ status: 404 })
    expect((await db.q<{ key: string }>('select key from ai_facts order by key')).map((x) => x.key)).toEqual(['acme', 'dan'])
    expect((await db.q<{ p: string }>('select predicate p from memstrata_facts')).map((x) => x.p)).toEqual(['language']); expect((await db.q<{ id: string }>('select id from genius_designs')).map((x) => x.id)).toEqual(['design_b'])
    expect(await count('genius_memory_prefs where memory_off and user_id = $1', [dan])).toBe(1)
    await expect(threads(cat, { action: 'list', workspaceId: 'w1' })).rejects.toMatchObject({ status: 404 }); await expect(text(cat, kept.cats)).rejects.toMatchObject({ status: 404 })
  })
  it('sharing that was ended is ended, and a role that was lowered is low again', async () => {
    expect((await db.q<{ role: string }>('select role from workspace_members where user_id = $1', [dan]))[0].role).toBe('viewer')
    const seen = await threads(ben, { action: 'open', workspaceId: 'w1', threadId: 'chat_share' }).then((r) => r.thread, () => null)
    expect(seen).toBeNull()
  })
  it('everything else is there and unchanged, private as before', async () => {
    expect(await count(`genius_threads where owner_id = $1`, [ann])).toBe(202)
    expect((await threads(ann, { action: 'open', workspaceId: 'w1', threadId: 'chat_bulk199' })).messages[0].item.text).toBe('text of chat_bulk199')
    expect(await text(ann, kept.keep)).toBe('keep me')
    await expect(text(ben, kept.keep)).rejects.toMatchObject({ status: 404 }); expect((await listChatFiles(ctx(ben), 'w1', null, null)).files).toEqual([])
  })
  it('a page that was open the whole time cannot bring a deleted chat or design back', async () => {
    expect(await say(ann, 'chat_gone1').then(() => 'saved', () => 'refused')).toBe('refused')
    await expect(rpc(ann, 'genius_design_save', { p_workspace: 'w1', p_id: 'design_a', p_kind: 'blueprint', p_title: 't', p_state: {}, p_expected: 0, p_content: {} })).rejects.toThrow('deleted')
    await expect(up(ann, 'chat_gone1', 'again.txt', 'x')).rejects.toMatchObject({ code: 'thread_deleted' })
    expect(await count(`genius_threads where id = 'chat_gone1'`)).toBe(0)
  })
})

describe('the objects after the restore (simulated storage)', () => {
  it('missing objects are found and named; one comes back from the copy of the bucket, and unknown ones are only reported', async () => {
    // the restored database lists objects as they were at the backup; the bucket itself kept going
    const lost = await pathOf(kept.lost)
    await db.q('insert into storage.objects (bucket_id, name) values ($1, $2)', ['user-files', kept.newerPath])
    await store.lose('user-files', lost)
    const c = await timed('compare files with objects', () => server('genius_files_check'))
    expect(c).toMatchObject({ missing: 1, missingFiles: [{ id: kept.lost, path: lost }], unknown: 1, unknownObjects: [kept.newerPath] })
    await expect(text(ann, kept.lost)).rejects.toMatchObject({ code: 'file_missing' })
    await store.from('user-files').upload(lost, new File([readFileSync(join(dir, 'bucket-backup', 'user-files', lost))], 'x'))
    expect(await text(ann, kept.lost)).toBe('object gets lost')
    await sweepFiles(ctx(ann).admin)
    expect(store.has('user-files', kept.newerPath)).toBe(true) // newer than the backup: a person decides
  })
  it('a worker that stops before or after removing the bytes: the next one finishes', async () => {
    const [a, b] = [await up(ann, 'chat_bulk1', 'a.txt', 'a'), await up(ann, 'chat_bulk1', 'b.txt', 'b')], paths = [await pathOf(a), await pathOf(b)]
    // a delete normally removes the bytes at once; here the storage cannot be reached, so they stay on the list
    store.broken = 'down'; await deleteChatFile(ctx(ann), 'w1', a); await deleteChatFile(ctx(ann), 'w1', b); store.broken = ''
    await server('genius_files_sweep') // took the work and stopped
    await store.from('user-files').remove([paths[0]]) // removed one and stopped before saying so
    expect(await count('storage_purges where object_path = any ($1::text[])', [paths])).toBe(2)
    await timed('finish an interrupted cleanup', () => sweepFiles(ctx(ann).admin))
    expect(await count('storage_purges')).toBe(0); expect(paths.some((p) => store.has('user-files', p))).toBe(false)
  })
  it('outage of the storage or of the database during an upload: no half file, no lost space, and it works again afterwards', async () => {
    const used = async () => (await db.q<{ n: number }>('select coalesce(sum(size_bytes), 0)::int n from user_files where owner_id = $1 and status <> $2', [ann, 'deleted']))[0].n
    const before = await used()
    store.broken = 'down'; await expect(up(ann, 'chat_bulk2', 'o.txt', 'outage')).rejects.toMatchObject({ code: 'upload_failed' }); await expect(text(ann, kept.keep)).rejects.toMatchObject({ code: 'storage_error' }); store.broken = ''
    // the database goes away after the space was reserved: neither finishing nor giving up reaches it
    const c = ctx(ann), call = c.admin.rpc.bind(c.admin)
    ;(c.admin as any).rpc = async (fn: string, a: never) => (/attach|abort/.test(fn) ? { data: null, error: { code: '08006', message: 'connection refused' } } : call(fn, a))
    const f = new FormData(); f.append('workspaceId', 'w1'); f.append('threadId', 'chat_bulk2'); f.append('file', new File(['outage'], 'o.txt'))
    await expect(uploadChatFile(c, new Request('http://d.local', { method: 'POST', body: f }))).rejects.toBeTruthy()
    await db.q(`update user_files set created_at = now() - interval '2 hours' where status = 'pending'`)
    await sweepFiles(ctx(ann).admin)
    expect(await used()).toBe(before)
    expect(await text(ann, await up(ann, 'chat_bulk2', 'o.txt', 'outage'))).toBe('outage')
  })
})

describe('a migration that was interrupted', () => {
  it('1040 in one transaction leaves nothing; cut off half way it leaves a working app; run again it is complete', async () => {
    const old = db = await createTestDb({ upTo: '1031' })
    try {
      const u = await old.addUser('mig@d.test'), whole = sql('migrations/1040_genius_files.sql')
      await rpc(u, 'crm_workspace_create', { p_id: 'w1', p_name: 'One' }); await say(u, 'chat_before')
      await old.pg.exec('begin'); await old.pg.exec(whole); await old.pg.exec('rollback')
      expect(await count(`pg_class where relname = 'genius_files'`)).toBe(0)
      await old.pg.exec(whole.slice(0, whole.indexOf('-- ---------------------------------------------------------------- storing')))
      const f = new FormData(); f.append('workspaceId', 'w1'); f.append('threadId', 'chat_before'); f.append('file', new File(['x'], 'x.txt'))
      expect(await uploadChatFile(ctx(u), new Request('http://d.local', { method: 'POST', body: f }))).toEqual({ available: false })
      await say(u, 'chat_during'); await threads(u, { action: 'delete', workspaceId: 'w1', threadId: 'chat_during', confirm: true })
      await timed('apply migration 1040', () => old.pg.exec(whole))
      expect((await threads(u, { action: 'open', workspaceId: 'w1', threadId: 'chat_before' })).messages).toHaveLength(1)
      expect(await text(u, await up(u, 'chat_before', 'x.txt', 'now'))).toBe('now')
    } finally { db = back; await old.close() }
  }, 90_000)
})
