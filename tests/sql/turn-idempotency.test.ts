import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcIdempotency } from '#/genius/turn/idempotency'
import { createTestDb, rpcClient, type TestDb } from './harness'

describe('turn idempotency: the unique constraint is the guarantee (real database)', () => {
  let db: TestDb
  beforeAll(async () => { db = await createTestDb() }, 120_000)
  afterAll(async () => db?.close())
  const store = () => new RpcIdempotency(rpcClient(db, 'service_role')) // a fresh instance = a restarted worker

  it('claims a step once; a second claim sees the first result and never re-runs it', async () => {
    expect(await store().claim('w1', 'k1', 'turn-a', 'studio.approve')).toEqual({ claimed: true })
    const dup = await store().claim('w1', 'k1', 'turn-b', 'studio.approve')
    expect(dup).toMatchObject({ claimed: false, status: 'claimed', turnId: 'turn-a' })
    await store().finish('w1', 'k1', 'done', { applied: 2 })
    expect(await store().claim('w1', 'k1', 'turn-c', 'studio.approve')).toMatchObject({ claimed: false, status: 'done', result: { applied: 2 } })
    expect((await db.q<{ n: number }>(`select count(*)::int n from genius_turn_steps where workspace_id='w1' and idempotency_key='k1'`))[0].n).toBe(1)
  })

  it('keys are per workspace, a failed step can be retried, and a dead worker\'s claim is taken over after 5 minutes', async () => {
    expect(await store().claim('w2', 'k1', 't', 'x.y')).toEqual({ claimed: true })
    await store().claim('w3', 'k2', 't', 'x.y')
    await store().finish('w3', 'k2', 'failed', null)
    expect(await store().claim('w3', 'k2', 't2', 'x.y')).toEqual({ claimed: true })
    await store().claim('w3', 'k3', 'dead', 'x.y')
    expect(await store().claim('w3', 'k3', 't3', 'x.y')).toMatchObject({ claimed: false })
    await db.q(`update genius_turn_steps set updated_at = now() - interval '6 minutes' where workspace_id='w3' and idempotency_key='k3'`)
    expect(await store().claim('w3', 'k3', 't3', 'x.y')).toEqual({ claimed: true })
  })

  it('is not reachable by signed-in users or anon, only by the service role', async () => {
    const id = await db.addUser('turn@example.com')
    await expect(db.as({ user: id }, (q) => q(`select public.zedue_turn_claim('w9','k','t','c')`))).rejects.toThrow()
    await expect(db.as({ user: id }, (q) => q(`select * from public.genius_turn_steps`))).rejects.toThrow()
  })
})
