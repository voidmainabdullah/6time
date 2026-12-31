import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcDrafts } from '#/genius/turn/drafts'
import { createTestDb, rpcClient, type TestDb } from './harness'

describe('server-held drafts (real database)', () => {
  let db: TestDb
  beforeAll(async () => { db = await createTestDb() }, 120_000)
  afterAll(async () => db?.close())
  const store = () => new RpcDrafts(rpcClient(db, 'service_role'))

  it('versions with optimistic concurrency, isolates users, and discards', async () => {
    expect(await store().put('w1', 'u1', 'p1', { a: 1 }, 'draft', 0)).toEqual({ ok: true, version: 1 })
    expect(await store().put('w1', 'u1', 'p1', { a: 2 }, 'validated', 1)).toEqual({ ok: true, version: 2 })
    expect(await store().put('w1', 'u1', 'p1', { a: 'stale' }, 'draft', 1)).toEqual({ ok: false, version: 2 })
    expect(await store().get('w1', 'u1', 'p1')).toMatchObject({ version: 2, state: 'validated', blueprint: { a: 2 } })
    expect(await store().get('w1', 'u2', 'p1')).toBeNull()
    expect(await store().get('w2', 'u1', 'p1')).toBeNull()
    expect(await store().discard('w1', 'u1', 'p1')).toBe(true)
    expect(await store().get('w1', 'u1', 'p1')).toBeNull()
  })
  it('an expired draft is gone and can be started again', async () => {
    await store().put('w1', 'u1', 'p2', { a: 1 }, 'draft', 0)
    await db.q(`update genius_drafts set expires_at = now() - interval '1 minute' where proposal_id = 'p2'`)
    expect(await store().get('w1', 'u1', 'p2')).toBeNull()
    expect(await store().put('w1', 'u1', 'p2', { a: 2 }, 'draft', 0)).toEqual({ ok: true, version: 1 })
  })
  it('is closed to signed-in users and anon', async () => {
    const id = await db.addUser('draft@example.com')
    await expect(db.as({ user: id }, (q) => q(`select * from public.genius_drafts`))).rejects.toThrow()
    await expect(db.as({ user: id }, (q) => q(`select public.zedue_draft_get('w1','u1','p1')`))).rejects.toThrow()
  })
})
