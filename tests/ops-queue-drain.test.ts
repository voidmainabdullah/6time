import { describe, expect, it } from 'vitest'
import { drain, MAX_ATTEMPTS, VISIBILITY_TIMEOUT_SEC, type QueueMessage } from '#/server/execution/queue'

/**
 * /api/queue-drain's PGMQ consumer against an in-memory model of PGMQ's contract (PGlite has no pgmq, and the live queue is not
 * reachable here): read sets a visibility timeout and bumps read_ct, ack deletes, an unacked message comes back once its
 * timeout passes. The handler stands in for billingEventHandler: it dedupes on a unique key, as persistBillingEvent does (23505).
 */
function pgmq(now: () => number) {
  const msgs = new Map<number, { m: QueueMessage; visibleAt: number }>()
  const dead: QueueMessage['message'][] = []
  let id = 0
  const admin = {
    async rpc(fn: string, a: Record<string, unknown> = {}) {
      if (fn === 'zedue_dequeue') {
        const out: QueueMessage[] = []
        for (const [, x] of msgs) {
          if (x.visibleAt > now() || out.length >= Number(a.p_qty ?? 10)) continue
          x.m = { ...x.m, read_ct: x.m.read_ct + 1 }
          x.visibleAt = now() + Number(a.p_vt ?? VISIBILITY_TIMEOUT_SEC) * 1000
          out.push(structuredClone(x.m))
        }
        return { data: out, error: null }
      }
      if (fn === 'zedue_ack') return { data: msgs.delete(Number(a.p_msg_id)), error: null }
      if (fn === 'zedue_dead_letter') { msgs.delete(Number(a.p_msg_id)); dead.push(a.p_message as never); return { data: true, error: null } }
      return { data: null, error: { message: `unknown ${fn}` } }
    },
  }
  const send = (message: QueueMessage['message']) => { msgs.set(++id, { m: { msg_id: id, read_ct: 0, message }, visibleAt: 0 }); return id }
  return { admin: admin as typeof admin & Parameters<typeof drain>[0], send, msgs, dead }
}

/** the side effect, applied once per dedupe key (the database's unique constraint) */
function ledger() {
  const applied = new Map<string, number>()
  const calls: string[] = []
  return {
    applied, calls,
    handler: async (m: QueueMessage['message']) => { calls.push(m.dedupe); if (!applied.has(m.dedupe)) applied.set(m.dedupe, 1) },
  }
}

describe('/api/queue-drain: PGMQ consumer under duplicate and crashed invocations (simulated queue)', () => {
  it('two overlapping drains: each message is handled by one of them and acked once', async () => {
    let t = 0
    const q = pgmq(() => t)
    for (let i = 0; i < 6; i++) q.send({ kind: 'billing.event', dedupe: `evt_${i}` })
    const l = ledger()
    const [a, b] = await Promise.all([drain(q.admin, { 'billing.event': l.handler }), drain(q.admin, { 'billing.event': l.handler })])
    expect(a.acked + b.acked).toBe(6)
    expect(l.calls).toHaveLength(6)
    expect(q.msgs.size).toBe(0)
  })

  it('a drain that dies after the effect but before the ack: the message comes back after the visibility timeout and is applied once', async () => {
    let t = 0
    const q = pgmq(() => t)
    q.send({ kind: 'billing.event', dedupe: 'evt_crash' })
    const l = ledger()
    const dying = { rpc: async (fn: string, a?: Record<string, unknown>) => { if (fn === 'zedue_ack') throw new Error('worker killed'); return q.admin.rpc(fn, a) } }
    await drain(dying as never, { 'billing.event': l.handler }).catch(() => undefined)
    expect(q.msgs.size).toBe(1) // never acked
    // a second invocation right away does not see it (still invisible)
    expect(await drain(q.admin, { 'billing.event': l.handler })).toMatchObject({ acked: 0, retried: 0 })
    t += VISIBILITY_TIMEOUT_SEC * 1000 + 1
    expect(await drain(q.admin, { 'billing.event': l.handler })).toMatchObject({ acked: 1 })
    expect(l.calls).toEqual(['evt_crash', 'evt_crash']) // delivered twice (at-least-once) ...
    expect(l.applied.get('evt_crash')).toBe(1) //       ... applied once, because the handler is idempotent
  })

  it('the in-process dedupe set only spans one invocation: across invocations idempotency must come from the handler', async () => {
    let t = 0
    const q = pgmq(() => t)
    q.send({ kind: 'billing.event', dedupe: 'same' }); q.send({ kind: 'billing.event', dedupe: 'same' })
    const l = ledger()
    await drain(q.admin, { 'billing.event': l.handler })
    expect(l.calls).toEqual(['same']) // within one invocation the second copy is skipped and acked
    q.send({ kind: 'billing.event', dedupe: 'same' })
    await drain(q.admin, { 'billing.event': l.handler })
    expect(l.calls).toEqual(['same', 'same']) // a later invocation calls the handler again
    expect(l.applied.get('same')).toBe(1)
  })

  it('a failing message is retried after its visibility timeout and dead-lettered after MAX_ATTEMPTS, never lost or looped', async () => {
    let t = 0
    const q = pgmq(() => t)
    q.send({ kind: 'billing.event', dedupe: 'poison' })
    const boom = async () => { throw new Error('bad payload') }
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const r = await drain(q.admin, { 'billing.event': boom })
      expect(r, `pass ${i}`).toMatchObject(i < MAX_ATTEMPTS ? { retried: 1 } : { deadLettered: 1 })
      t += VISIBILITY_TIMEOUT_SEC * 1000 + 1
    }
    expect(q.msgs.size).toBe(0)
    expect(q.dead.map((m) => m.dedupe)).toEqual(['poison'])
  })
})
