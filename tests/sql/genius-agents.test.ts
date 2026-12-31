import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcAgents } from '#/genius/agents/store'
import { createTestDb, rpcClient, type TestDb } from './harness'

describe('agent runtime (real database)', () => {
  let db: TestDb
  beforeAll(async () => { db = await createTestDb() }, 120_000)
  afterAll(async () => db?.close())
  const store = () => new RpcAgents(rpcClient(db, 'service_role'))
  const make = (id = 'scout', limits = {}) => store().create({ id, workspaceId: 'w1', ownerUserId: 'o1', name: id, role: 'r', allow: ['studio.propose'], limits })

  it('creates an identity once, with limits, and lists it per workspace', async () => {
    expect(await make('scout', { max_turns_per_hour: 5 })).toMatchObject({ id: 'scout', state: 'idle', max_turns_per_hour: 5, allow: ['studio.propose'] })
    expect(await make('scout')).toBeNull()
    expect((await store().list('w1')).map((a) => a.id)).toContain('scout')
    expect(await store().list('w2')).toEqual([])
  })
  it('inbox: idempotent send, lease, retry with backoff, dead-letter, and nothing for a stopped agent', async () => {
    await make('mail')
    const a = await store().send('mail', { sender: 'user:o1', thread: 't', kind: 'task', payload: { x: 1 }, key: 'k1' })
    expect(a).toMatchObject({ queued: true })
    expect(await store().send('mail', { sender: 'user:o1', thread: 't', kind: 'task', payload: { x: 2 }, key: 'k1' })).toMatchObject({ queued: false, duplicate: true, id: a.id })
    for (let n = 1; n <= 5; n++) {
      const got = await store().receive('mail', 1)
      expect(got, `attempt ${n}`).toHaveLength(1)
      expect(got[0].attempts).toBe(n)
      expect(await store().ack(a.id!, false, 'boom')).toBe(n < 5 ? 'retry' : 'dead')
      expect(await store().receive('mail', 1)).toHaveLength(0)
      await db.q(`update genius_agent_messages set next_attempt_at = now() where id = '${a.id}'`)
    }
    expect(await store().receive('mail', 1)).toHaveLength(0)
    expect((await store().snapshots('w1')).find((s) => s.agent.id === 'mail')).toMatchObject({ dead_letters: 1, queued: 0 })
    await store().setState('mail', 'idle', 'stopped')
    expect(await store().send('mail', { sender: 'u', thread: '', kind: 'task', payload: {}, key: 'z' })).toMatchObject({ queued: false, reason: 'stopped' })
  })
  it('state changes are compare-and-set, restarts are counted, and heartbeats move', async () => {
    await make('life')
    expect(await store().setState('life', 'idle', 'waking')).toBe(true)
    expect(await store().setState('life', 'idle', 'waking')).toBe(false) // already moved: the second worker loses
    expect(await store().setState('life', 'waking', 'idle')).toBe(false) // not a legal transition (never reaches the database)
    await store().setState('life', 'waking', 'failed', 'x'); await store().setState('life', 'failed', 'waking')
    expect(await store().get('life')).toMatchObject({ state: 'waking', restarts: 1, last_error: 'x' })
    await db.q(`update genius_agents set last_heartbeat_at = now() - interval '1 hour' where id = 'life'`)
    await store().beat('life')
    expect((await store().get('life'))!.last_heartbeat_at).not.toBeNull()
    expect(Date.now() - Date.parse((await store().get('life'))!.last_heartbeat_at!)).toBeLessThan(60_000)
  })
  it('keeps a persistent run history per agent, newest first', async () => {
    await make('hist')
    const m = await store().send('hist', { sender: 'u', thread: '', kind: 'task', payload: {}, key: 'a' })
    const r1 = await store().runStart('hist', m.id!, null, null)
    await store().runFinish(r1, true, null, { turnId: 'turn-1', capability: 'studio.propose' })
    const r2 = await store().runStart('hist', m.id!, null, null)
    await store().runFinish(r2, false, 'boom')
    const h = await store().history('hist', 10)
    expect(h.map((r) => r.status)).toEqual(['failed', 'done'])
    expect(h[1]).toMatchObject({ turn_id: 'turn-1', capability: 'studio.propose' })
    expect((await store().snapshots('w1')).find((s) => s.agent.id === 'hist')).toMatchObject({ runs_last_hour: 2, failures_last_hour: 1 })
  })
  it('is closed to signed-in users and anon', async () => {
    const id = await db.addUser('agent@example.com')
    for (const sql of [`select * from public.genius_agents`, `select * from public.genius_agent_messages`, `select public.zedue_agent_get('scout')`]) await expect(db.as({ user: id }, (q) => q(sql)), sql).rejects.toThrow()
  })
})
