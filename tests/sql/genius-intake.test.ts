import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcIntake, sha256Hex } from '#/genius/turn/intake'
import { createTestDb, rpcClient, type TestDb } from './harness'

describe('intake outbox (real database)', () => {
  let db: TestDb
  beforeAll(async () => {
    db = await createTestDb()
    await db.q(`insert into genius_intake_sources (id, workspace_id, owner_user_id, secret_hash, label) values ('zendesk','w1','owner1','${await sha256Hex('s')}','z'), ('off','w1','owner1','${await sha256Hex('t')}','x')`)
    await db.q(`update genius_intake_sources set enabled = false where id = 'off'`)
  }, 120_000)
  afterAll(async () => db?.close())
  const store = () => new RpcIntake(rpcClient(db, 'service_role'))

  it('finds enabled sources only, and queues a delivery id once', async () => {
    expect(await store().source('zendesk')).toMatchObject({ workspace_id: 'w1', owner_user_id: 'owner1' })
    expect(await store().source('off')).toBeNull()
    const a = await store().enqueue('zendesk', 'd1', 'w1', { x: 1 })
    expect(a).toMatchObject({ queued: true, status: 'queued' })
    expect(await store().enqueue('zendesk', 'd1', 'w1', { x: 2 })).toMatchObject({ queued: false, event_id: a.event_id })
  })
  it('claims, backs off exponentially, dies at the fifth failure, and finishes done', async () => {
    const q = await store().enqueue('zendesk', 'd2', 'w1', {})
    for (let n = 1; n <= 5; n++) {
      const got = await store().claim(q.event_id, 1)
      expect(got, `attempt ${n}`).toHaveLength(1)
      expect(got[0].attempts).toBe(n)
      expect(await store().finish(q.event_id, false, 'boom', null)).toBe(n < 5 ? 'retry' : 'dead')
      if (n < 5) {
        expect(await store().claim(q.event_id, 1)).toHaveLength(0) // not due yet
        await db.q(`update genius_intake_events set next_attempt_at = now() where id = '${q.event_id}'`)
      }
    }
    await db.q(`update genius_intake_events set next_attempt_at = now() where id = '${q.event_id}'`)
    expect(await store().claim(q.event_id, 1)).toHaveLength(0) // dead stays dead
    const ok = await store().enqueue('zendesk', 'd3', 'w1', {})
    await store().claim(ok.event_id, 1)
    expect(await store().finish(ok.event_id, true, null, 'turn-9')).toBe('done')
    expect(await store().enqueue('zendesk', 'd3', 'w1', {})).toMatchObject({ queued: false, status: 'done', turn_id: 'turn-9' })
  })
  it('takes over an expired lease and is closed to users', async () => {
    const q = await store().enqueue('zendesk', 'd4', 'w1', {})
    await store().claim(q.event_id, 1)
    expect(await store().claim(q.event_id, 1)).toHaveLength(0)
    await db.q(`update genius_intake_events set lease_until = now() - interval '1 minute' where id = '${q.event_id}'`)
    expect(await store().claim(q.event_id, 1)).toHaveLength(1)
    const id = await db.addUser('intake@example.com')
    await expect(db.as({ user: id }, (x) => x(`select * from public.genius_intake_events`))).rejects.toThrow()
    await expect(db.as({ user: id }, (x) => x(`select public.zedue_intake_source('zendesk')`))).rejects.toThrow()
  })
})
