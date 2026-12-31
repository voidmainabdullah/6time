import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import { chatSupport, handleThreads, resetThreadsHealth } from '#/server/genius/threads'
import type { ThreadsBody } from '#/genius/threads/contracts'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** Going back and forward again with real chats in the database: newer messages and privacy survive, and nothing is imported twice. */
describe('rollback of the chat migrations', () => {
  let db: TestDb, me: string, other: string, repo: CrmRepository, others: CrmRepository
  const sql = (f: string) => readFileSync(`supabase/${f}`, 'utf8')
  const call = (body: ThreadsBody, r = repo) => handleThreads({ config: { supabaseUrl: 'http://rollback' }, userId: me, repo: r } as never, body) as Promise<Record<string, any>>
  const item = (id: string) => ({ item: { id, kind: 'user', text: `text ${id}` }, base: 0 })
  const chatId = () => `chat_${me.replaceAll('-', '')}`

  beforeAll(async () => {
    resetThreadsHealth()
    db = await createTestDb()
    me = await db.addUser('me@x.test'); other = await db.addUser('other@x.test')
    repo = new CrmRepository(rpcClient(db, { user: me }) as never, me)
    others = new CrmRepository(rpcClient(db, { user: other }) as never, other)
    await rpcClient(db, { user: me }).rpc('crm_workspace_create', { p_id: 'w1', p_name: 'One' })
    expect((await rpcClient(db, { user: me }).rpc('crm_member_upsert', { p_workspace: 'w1', p_user: other, p_role: 'admin' })).error).toBeFalsy()
    await db.q(`insert into crm_objects(workspace_id, kind, id, name, doc, created_by) values ('w1', 'studio', $1, 'Genius chat', '{"items":[{"id":"o1","kind":"user","text":"text o1"}]}', $2)`, [chatId(), me])
  }, 120_000)
  afterAll(() => db.close())

  it('an import that is cut off leaves nothing half done, and the next one makes one conversation', async () => {
    await db.pg.exec('begin')
    await db.q(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`, [me])
    await db.q(`select genius_import_legacy('w1')`)
    await db.pg.exec('rollback')
    expect(await db.q('select 1 from genius_threads')).toEqual([])
    const [a, b] = await Promise.all([call({ action: 'open', workspaceId: 'w1' }), call({ action: 'open', workspaceId: 'w1' })])
    expect(a.thread.id).toBe(b.thread.id)
    expect(await db.q('select 1 from genius_threads')).toHaveLength(1)
    expect((await call({ action: 'open', workspaceId: 'w1' }, others)).thread ?? null).toBeNull()
  })

  it('messages written after the update are in the old document after 1010 was rolled back', async () => {
    const { thread } = await call({ action: 'open', workspaceId: 'w1' })
    await call({ action: 'sync', workspaceId: 'w1', threadId: thread.id, items: [item('n1'), item('n2')], removed: [] })
    await db.pg.exec(sql('rollback/1010_genius_threads.down.sql'))
    const [doc] = await db.q<{ doc: { items: { id: string }[] } }>(`select doc from crm_objects where id = $1`, [chatId()])
    expect(doc.doc.items.map((i) => i.id)).toEqual(['o1', 'n1', 'n2'])
    expect(await others.getObject('w1', 'studio', chatId()).catch((e: { code: string }) => e.code)).toBe('not_found')
  })

  it('1000 is not rolled back by accident; when it is, the app sees it and writes nothing private', async () => {
    await expect(db.pg.exec(sql('rollback/1000_genius_private_chats.down.sql'))).rejects.toThrow('Refused')
    expect(await repo.chatPrivacyReady()).toBe(true)
    await db.pg.exec(`begin; set local genius.accept_chat_exposure = 'yes'; ${sql('rollback/1000_genius_private_chats.down.sql')}; ${sql('migrations/0500_crm_data.sql')}; commit;`)
    expect(await chatSupport(repo)).toEqual({ privacy: false, threads: false })
    await expect(repo.upsertObject('w1', { kind: 'studio', id: chatId(), doc: { items: [{ id: 'o1' }, { id: 'secret' }] } })).rejects.toMatchObject({ code: 'chat_setup_required' })
  })

  it('applying both again keeps every message once, and the chat is private again', async () => {
    for (const f of ['1000_genius_private_chats.sql', '1010_genius_threads.sql']) await db.pg.exec(sql(`migrations/${f}`))
    resetThreadsHealth()
    expect(await chatSupport(repo)).toEqual({ privacy: true, threads: true })
    const { thread, messages } = await call({ action: 'open', workspaceId: 'w1' })
    expect(messages.map((m: { id: string }) => m.id)).toEqual(['o1', 'n1', 'n2'])
    expect(await db.q('select 1 from genius_threads')).toHaveLength(1)
    await expect(call({ action: 'open', workspaceId: 'w1', threadId: thread.id }, others)).rejects.toMatchObject({ code: 'not_found' })
    expect(await others.getObject('w1', 'studio', chatId()).catch((e: { code: string }) => e.code)).toBe('not_found')
  })
})
