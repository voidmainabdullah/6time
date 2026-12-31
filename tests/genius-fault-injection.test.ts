import { describe, expect, it } from 'vitest'
import { tickAll } from '#/genius/agents/runtime'
import { MemoryAgents } from '#/genius/agents/store'
import { ExecutionManager, ProcessCrash } from '#/genius/exec/manager'
import { verifyJournal } from '#/genius/exec/reducer'
import { runSaga, type SagaStep } from '#/genius/exec/saga'
import { MemoryExecs } from '#/genius/exec/store'
import { MemoryIntake, processEvent } from '#/genius/turn/intake'

/**
 * Fault injection (ADR-001 exit gate): kill the worker at random points, 100 times per runtime, and prove two things every time:
 * the work still finishes, and no external effect happens twice. The "external system" below only counts what it was asked to do;
 * effects are idempotent by key, exactly as the real ones are (idempotency keys, plan hashes, delivery ids).
 */
const rng = (seed: number) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const TRIALS = 100

class External {
  readonly applied = new Map<string, number>()
  readonly undone = new Map<string, number>()
  /** idempotent write: the same key is applied once, however many times it is asked for */
  write(key: string) { if (!this.applied.has(key)) this.applied.set(key, 1) }
  undo(key: string) { if (!this.undone.has(key)) this.undone.set(key, 1) }
}

function sagaWorld(seed: number, o: { failAt?: string } = {}) {
  const r = rng(seed)
  let now = 1_700_000_000_000
  const store = new MemoryExecs(() => now)
  const m = new ExecutionManager({ store, now: () => now })
  const ext = new External()
  const ids = ['s1', 's2', 's3', 's4', 's5', 's6']
  // a crash plan: up to 4 kills, each at a random (step, point). Each kill fires once.
  const plan = new Set<string>()
  for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i++) plan.add(`${ids[Math.floor(r() * ids.length)]}:${r() < 0.5 ? 'pre' : 'post'}`)
  const crash = (k: string) => { if (plan.delete(k)) throw new ProcessCrash(k) }
  let crashes = 0
  const steps = (): SagaStep[] => ids.map((id, i) => ({
    id, dependsOn: i ? [ids[i - 1]] : [],
    run: async () => { crash(`${id}:pre`); if (o.failAt === id) throw new Error('permanent failure'); ext.write(id); crash(`${id}:post`); return id },
    compensate: async () => { crash(`${id}:undo-pre`); ext.undo(id); crash(`${id}:undo-post`) },
  }))
  const exec = () => m.run({ workspaceId: 'ws1', kind: 'saga', ref: 'job', maxAttempts: 12, deadlineS: 1_000_000 }, (c) => runSaga(c, steps(), { sleep: async () => undefined }))
  m.register('saga', async () => { await exec() })
  return {
    ext, store, plan, crashes: () => crashes,
    async drive() {
      for (let guard = 0; guard < 40; guard++) {
        try { const r = await exec(); if (r.state !== 'queued' && r.state !== 'running') return r } catch (e) { if (!(e instanceof ProcessCrash)) throw e; crashes++ }
        now += 121_000 // the dead worker's lease lapses
        await m.recover().catch((e) => { if (!(e instanceof ProcessCrash)) throw e; crashes++ })
        const x = await store.get('x1')
        if (x && ['succeeded', 'failed', 'timed_out', 'cancelled'].includes(x.state)) return { id: x.id, state: x.state, error: x.error ?? undefined }
      }
      throw new Error('did not finish')
    },
  }
}

describe(`fault injection: ${TRIALS} random kills per runtime`, () => {
  it('saga: killed at random points, it still finishes and every effect happens exactly once', async () => {
    let totalCrashes = 0
    for (let seed = 1; seed <= TRIALS; seed++) {
      const w = sagaWorld(seed)
      const r = await w.drive()
      totalCrashes += w.crashes()
      expect(r.state, `seed ${seed}`).toBe('succeeded')
      expect([...w.ext.applied.keys()].sort(), `seed ${seed}`).toEqual(['s1', 's2', 's3', 's4', 's5', 's6'])
      expect(w.ext.undone.size, `seed ${seed}`).toBe(0)
      const x = (await w.store.get('x1'))!
      expect(verifyJournal(x, await w.store.events(x.id)), `journal seed ${seed}`).toEqual([])
    }
    expect(totalCrashes).toBeGreaterThanOrEqual(TRIALS) // every trial really was killed at least once
  })

  it('saga rollback: killed during the failure and during compensation, each completed step is undone exactly once', async () => {
    let compensationKills = 0
    for (let seed = 1; seed <= TRIALS; seed++) {
      const w = sagaWorld(seed + 1000, { failAt: 's4' })
      // add kills inside compensation on top of the random ones
      const r = rng(seed)
      for (const id of ['s1', 's2', 's3']) if (r() < 0.6) { w.plan.add(`${id}:undo-${r() < 0.5 ? 'pre' : 'post'}`); compensationKills++ }
      const res = await w.drive()
      expect(res.state, `seed ${seed}`).toBe('failed')
      expect([...w.ext.applied.keys()].sort(), `seed ${seed}`).toEqual(['s1', 's2', 's3'])
      expect([...w.ext.undone.keys()].sort(), `seed ${seed}`).toEqual(['s1', 's2', 's3']) // everything done was rolled back, nothing else
      expect(w.ext.applied.has('s4') || w.ext.applied.has('s5')).toBe(false)
    }
    expect(compensationKills).toBeGreaterThan(50)
  })

  it('intake: workers die mid-delivery; every delivery is handled exactly once, none is lost', async () => {
    for (let seed = 1; seed <= TRIALS; seed++) {
      const r = rng(seed + 5000)
      let now = 0
      const store = new MemoryIntake(() => now)
      const ext = new External()
      const N = 5
      for (let i = 0; i < N; i++) { await store.enqueue('src', `d${i}`, 'ws1', {}); await store.enqueue('src', `d${i}`, 'ws1', {}) } // webhook retries: duplicates collapse
      expect(store.events).toHaveLength(N)
      const failsLeft = new Map<string, number>()
      for (let guard = 0; guard < 60 && store.events.some((e) => e.status !== 'done'); guard++) {
        for (const e of await store.claim(null, 10)) {
          // at most 3 disturbances per delivery: a delivery that is killed 5 times is a poison message and dead-letters, by design
          const hits = failsLeft.get(e.id) ?? 0
          const roll = hits >= 3 ? 1 : r()
          if (roll < 0.6) failsLeft.set(e.id, hits + 1)
          if (roll < 0.25) continue // killed right after the claim: the lease lapses later
          if (roll < 0.45) { ext.write(e.delivery_id); continue } // killed after the effect, before recording it
          if (roll < 0.6) { await processEvent(store, e, async () => { throw new Error('transient') }); continue }
          await processEvent(store, e, async () => { ext.write(e.delivery_id); return { turnId: `t-${e.id}` } })
        }
        now += 17 * 60_000 // past every lease and backoff
      }
      expect(store.events.map((e) => e.status), `seed ${seed}`).toEqual(Array(N).fill('done'))
      expect([...ext.applied.keys()].sort(), `seed ${seed}`).toEqual(['d0', 'd1', 'd2', 'd3', 'd4'])
    }
  })

  it('agents: killed after delivering and before acknowledging, or after leasing, a message is still delivered once', async () => {
    for (let seed = 1; seed <= TRIALS; seed++) {
      const r = rng(seed + 9000)
      let now = Date.parse('2026-12-20T12:00:00Z')
      const store = new MemoryAgents(() => now)
      const ext = new External()
      await store.create({ id: 'scout', workspaceId: 'ws1', ownerUserId: 'o', name: 's', role: '', allow: ['studio.propose'], limits: { max_turns_per_hour: 1000, max_concurrent: 3, max_restarts: 50 } })
      for (let i = 0; i < 4; i++) await store.send('scout', { sender: 'user:o', thread: 't', kind: 'task', payload: {}, key: `k${i}` })
      const deps = { store, now: () => now, failAfter: 100, deliver: async (_a: unknown, m: { id: string }) => {
        const roll = r()
        if (roll < 0.2) throw new Error('crashed before the effect')
        ext.write(m.id)
        if (roll < 0.4) throw new Error('crashed after the effect, before the ack') // the ack never happens
        return { turnId: `t-${m.id}` }
      } }
      for (let guard = 0; guard < 80 && store.messages.some((m) => m.status !== 'done'); guard++) {
        // a worker that leased mail and died: the message is leased but nothing runs
        if (r() < 0.3) await store.receive('scout', 1)
        await tickAll(deps as never, 'ws1')
        now += 17 * 60_000
        // a person releases the agent if the supervisor quarantined it (the test is about messages, not restart policy)
        const a = (await store.get('scout'))!
        if (a.state === 'quarantined') await store.setState('scout', 'quarantined', 'idle')
        if (a.state === 'failed') a.restarts = 0
        const dead = store.messages.filter((m) => m.status === 'dead')
        for (const m of dead) { m.status = 'queued'; m.attempts = 0; m.due = now }
      }
      expect(store.messages.map((m) => m.status), `seed ${seed}`).toEqual(Array(4).fill('done'))
      expect(ext.applied.size, `seed ${seed}`).toBe(4)
    }
  })
})
