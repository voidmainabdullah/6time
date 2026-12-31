import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CrmRepository } from '#/server/crm/repository'
import { createTestDb, pgError, rpcClient, type TestDb } from './harness'

/** The saved Genius chat of one person, seen by the other people of the same workspace. Real migrations on PGlite, synthetic people. */
const chatId = (u: string) => `chat_${u.replace(/-/g, '')}`
const SECRET = 'my private plan for the Lahore branch'
const doc = (text = SECRET) => ({ v: 1, items: [{ id: 'm1', kind: 'user', text }] })

async function world(upTo?: string) {
  const db = await createTestDb({ upTo })
  const [alice, bob, vic, eve] = [await db.addUser('alice@x.test'), await db.addUser('bob@x.test'), await db.addUser('vic@x.test'), await db.addUser('eve@x.test')]
  const rpc = (user: string) => rpcClient(db, { user })
  const must = async (user: string, fn: string, args: Record<string, unknown>) => { const r = await rpc(user).rpc(fn, args); if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code }); return r.data as any }
  await must(alice, 'crm_workspace_create', { p_id: 'w1', p_name: 'Shared' })
  await must(alice, 'crm_member_upsert', { p_workspace: 'w1', p_user: bob, p_role: 'member' })
  await must(alice, 'crm_member_upsert', { p_workspace: 'w1', p_user: vic, p_role: 'viewer' })
  const save = (user: string, id = chatId(user), d: object = doc(), v?: number) => must(user, 'crm_object_upsert', { p_workspace: 'w1', p_kind: 'studio', p_id: id, p_doc: d, ...(v ? { p_expected_version: v } : {}) })
  const read = (user: string, id: string) => must(user, 'crm_get_object', { p_workspace: 'w1', p_kind: 'studio', p_id: id })
  return { db, alice, bob, vic, eve, must, save, read, rpc }
}

describe('before migration 1000 (the exposure this fixes)', () => {
  it('any member could read the owner\'s chat, and a member could not save their own', async () => {
    const w = await world('0990_genius_executions.sql')
    await w.save(w.alice)
    expect(JSON.stringify(await w.read(w.vic, chatId(w.alice)))).toContain(SECRET)
    expect(JSON.stringify(await w.must(w.bob, 'crm_snapshot', { p_workspace: 'w1' }))).toContain(SECRET)
    expect((await pgError(w.save(w.bob))).code).toBe('ZD403')
    // the app server refuses to hand it on even while the database still would
    const repo = new CrmRepository(w.rpc(w.bob), w.bob)
    expect(JSON.stringify(await repo.snapshot('w1'))).not.toContain(SECRET)
    await expect(repo.getObject('w1', 'studio', chatId(w.alice))).rejects.toMatchObject({ status: 404 })
    // a repository that does not know who is asking gives out no chat at all
    await expect(new CrmRepository(w.rpc(w.alice)).getObject('w1', 'studio', chatId(w.alice))).rejects.toMatchObject({ status: 404 })
    expect(JSON.stringify(await new CrmRepository(w.rpc(w.alice), w.alice).getObject('w1', 'studio', chatId(w.alice)))).toContain(SECRET)
    await w.db.close()
  }, 120_000)
})

describe('a private chat', () => {
  let w: Awaited<ReturnType<typeof world>>
  let db: TestDb
  beforeAll(async () => { w = await world(); db = w.db; await w.save(w.alice) }, 120_000)
  afterAll(() => db.close())

  it('is read by its owner only, on every path', async () => {
    expect(JSON.stringify(await w.read(w.alice, chatId(w.alice)))).toContain(SECRET)
    for (const who of [w.bob, w.vic]) {
      expect(await w.read(who, chatId(w.alice))).toBeNull()
      expect(JSON.stringify(await w.must(who, 'crm_snapshot', { p_workspace: 'w1' }))).not.toContain(SECRET)
      expect(JSON.stringify(await w.must(who, 'crm_changes_since', { p_workspace: 'w1', p_cursor: 0 }))).not.toContain('chat_')
      expect(await db.as({ user: who }, (q) => q(`select * from public.crm_change_feed where entity_id like 'chat%'`))).toEqual([])
    }
    expect((await pgError(w.read(w.eve, chatId(w.alice)))).code).toBe('ZD404')
    // the policy is the second layer, should a grant on the table ever come back
    await db.q('grant select on public.crm_objects to authenticated')
    expect(await db.as({ user: w.bob }, (q) => q(`select id from public.crm_objects where kind = 'studio'`))).toEqual([])
    expect(await db.as({ user: w.alice }, (q) => q(`select id from public.crm_objects where kind = 'studio'`))).toHaveLength(1)
    await db.q('revoke select on public.crm_objects from authenticated')
  })
  it('is saved by any member, also one who may not change the schema, and leaves no trace for others', async () => {
    const before = await db.q<{ e: number; a: number; f: number }>(`select (select count(*)::int from genius_outbox) e, (select count(*)::int from crm_audit_events) a, (select count(*)::int from crm_change_feed) f`)
    for (const who of [w.bob, w.vic]) {
      const r = await w.save(who, chatId(who), doc(`mine ${who}`))
      await w.save(who, chatId(who), doc(`mine again ${who}`), r.version)
      expect((await w.read(who, chatId(who))).doc.items[0].text).toBe(`mine again ${who}`)
    }
    expect(await db.q(`select (select count(*)::int from genius_outbox) e, (select count(*)::int from crm_audit_events) a, (select count(*)::int from crm_change_feed) f`)).toEqual(before)
    // everything else of kind studio, and every other shared object, still needs its permission
    expect((await pgError(w.save(w.bob, 'layout_1'))).code).toBe('ZD403')
  })
  it('cannot be written, replaced or deleted by anyone else, not even the workspace owner', async () => {
    expect((await pgError(w.save(w.alice, chatId(w.bob), doc('planted'), 2))).code).toBe('ZD404')
    expect((await pgError(w.must(w.alice, 'crm_object_delete', { p_workspace: 'w1', p_kind: 'studio', p_id: chatId(w.bob), p_expected_version: 2 }))).code).toBe('ZD404')
    // the browser-storage migration is another way in
    const run = await w.must(w.alice, 'crm_migration_start', { p_source: 'namespaced', p_source_key: `u:${w.alice}`, p_device: 'd', p_manifest: {} })
    const items = JSON.stringify([{ id: chatId(w.eve), workspaceId: 'w1', kind: 'studio', doc: doc('planted'), createdAt: '2026-01-01T00:00:00Z' }])
    const sum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(items)))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const res = await w.must(w.alice, 'crm_migration_apply_batch', { p_run: run.runId, p_kind: 'object', p_batch_no: 0, p_checksum: sum, p_items_text: items })
    expect(res.applied).toBe(0)
    expect(res.errors).toHaveLength(1)
  })
  it('a row someone planted under a person\'s id earlier is never shown as theirs, and their first save replaces it', async () => {
    await w.must(w.alice, 'crm_member_upsert', { p_workspace: 'w1', p_user: w.eve, p_role: 'member' })
    await db.q(`insert into crm_objects (workspace_id, kind, id, doc, created_by) values ('w1', 'studio', $1, $2, $3)`, [chatId(w.eve), JSON.stringify(doc('planted')), w.alice])
    expect(await w.read(w.eve, chatId(w.eve))).toBeNull()
    await w.save(w.eve, chatId(w.eve), doc('really mine'))
    expect((await w.read(w.eve, chatId(w.eve))).doc.items[0].text).toBe('really mine')
  })
  it('is out of reach once the membership is gone, and is still there when it comes back', async () => {
    await w.must(w.alice, 'crm_member_remove', { p_workspace: 'w1', p_user: w.bob })
    expect((await pgError(w.read(w.bob, chatId(w.bob)))).code).toBe('ZD404')
    await w.must(w.alice, 'crm_member_upsert', { p_workspace: 'w1', p_user: w.bob, p_role: 'member' })
    expect((await w.read(w.bob, chatId(w.bob))).doc.items[0].text).toContain('mine again')
  })
  it('applying it twice changes nothing', async () => {
    await db.pg.exec(readFileSync('supabase/migrations/1000_genius_private_chats.sql', 'utf8'))
    expect(JSON.stringify(await w.read(w.alice, chatId(w.alice)))).toContain(SECRET)
  })
})
