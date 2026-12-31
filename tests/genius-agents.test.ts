import { describe, expect, it } from 'vitest'
import type { Snapshot } from '#/genius/agents/contracts'
import { DEAD_AFTER_S, STALE_AFTER_S, evaluateHealth } from '#/genius/agents/health'
import { canTransition, TRANSITIONS } from '#/genius/agents/lifecycle'
import { tickAgent, tickAll, type RuntimeDeps } from '#/genius/agents/runtime'
import { MemoryAgents } from '#/genius/agents/store'
import { decide, restartBackoffS } from '#/genius/agents/supervisor'
import { authorize } from '#/genius/turn/policy'

const T0 = Date.parse('2026-12-20T12:00:00Z')
function world() {
  let now = T0
  const store = new MemoryAgents(() => now)
  const delivered: string[] = []
  let fail = false
  const deps: RuntimeDeps = { store, now: () => now, deliver: async (a, m) => { if (fail) throw new Error('boom'); delivered.push(`${a.id}:${m.id}`); return { turnId: `turn-${m.id}`, capability: 'studio.propose' } } }
  return { store, deps, delivered, advance: (s: number) => { now += s * 1000 }, failing: (f: boolean) => { fail = f }, now: () => now }
}
const mk = async (w: ReturnType<typeof world>, id = 'scout', limits: object = {}) => (await w.store.create({ id, workspaceId: 'ws1', ownerUserId: 'o1', name: id, role: '', allow: ['studio.propose'], limits }))!
const send = (w: ReturnType<typeof world>, to: string, key: string, sender = 'user:o1') => w.store.send(to, { sender, thread: 't', kind: 'task', payload: { n: key }, key })
const snap = async (w: ReturnType<typeof world>, id = 'scout') => (await w.store.snapshots('ws1')).find((s) => s.agent.id === id) as Snapshot

describe('lifecycle state machine', () => {
  it('allows only the documented transitions, and people alone leave stopped and quarantined', () => {
    expect(canTransition('idle', 'waking')).toBe(true)
    expect(canTransition('idle', 'running')).toBe(false)
    expect(canTransition('quarantined', 'waking')).toBe(false)
    expect(canTransition('stopped', 'waking')).toBe(false)
    expect(Object.keys(TRANSITIONS)).toHaveLength(8)
  })
})

describe('independent identities and the gate', () => {
  it('an agent is a non-human principal: it can read within its allow-list, never write, and never outside the list', () => {
    const agent = { kind: 'agent' as const, id: 'agent:scout', permissions: [], allow: ['studio.propose'] }
    const base = { principal: agent, tenantId: 'ws1', workspaceId: 'ws1', approval: 'none' as const }
    expect(authorize({ ...base, capability: { id: 'studio.propose' }, effect: 'read' })).toMatchObject({ allow: true })
    expect(authorize({ ...base, capability: { id: 'crm.ask' }, effect: 'read' })).toMatchObject({ allow: false, rule: 'agent-allowlist' })
    expect(authorize({ ...base, capability: { id: 'studio.propose' }, effect: 'write', approval: 'user' })).toMatchObject({ allow: false })
  })
})

describe('heartbeat and health', () => {
  it('goes healthy, degraded, stale, dead as beats stop and failures pile up', async () => {
    const w = world(); await mk(w)
    expect(evaluateHealth(await snap(w), w.now()).health).toBe('healthy')
    w.advance(STALE_AFTER_S + 1)
    expect(evaluateHealth(await snap(w), w.now())).toMatchObject({ health: 'stale' })
    w.advance(DEAD_AFTER_S)
    expect(evaluateHealth(await snap(w), w.now()).health).toBe('dead')
    await w.store.beat('scout')
    const s = await snap(w)
    expect(evaluateHealth({ ...s, failures_last_hour: 3 }, w.now())).toMatchObject({ health: 'degraded', reasons: [expect.stringContaining('failed runs')] })
    expect(evaluateHealth({ ...s, agent: { ...s.agent, state: 'stopped' } }, w.now()).health).toBe('inactive')
  })
})

describe('inbox, wake-up and persistent history', () => {
  it('an idle agent with mail wakes, delivers, records the run, and goes back to idle', async () => {
    const w = world(); await mk(w)
    await send(w, 'scout', 'k1')
    expect(await send(w, 'scout', 'k1')).toMatchObject({ queued: false, duplicate: true })
    const rep = await tickAgent(w.deps, await snap(w))
    expect(rep).toMatchObject({ decision: 'wake', delivered: 1, failed: 0 })
    expect(w.delivered).toEqual(['scout:m1'])
    expect((await w.store.get('scout'))!.state).toBe('idle')
    const h = await w.store.history('scout', 10)
    expect(h).toHaveLength(1)
    expect(h[0]).toMatchObject({ status: 'done', turn_id: 'turn-m1', capability: 'studio.propose' })
    expect(w.store.messages[0].status).toBe('done')
  })
  it('two workers cannot wake the same agent (compare-and-set)', async () => {
    const w = world(); await mk(w); await send(w, 'scout', 'k1')
    const s = await snap(w)
    const [a, b] = await Promise.all([tickAgent(w.deps, s), tickAgent(w.deps, s)])
    expect([a.decision, b.decision].sort()).toEqual(['none', 'wake'])
    expect(w.delivered).toHaveLength(1)
  })
  it('agents message each other: the sender of a task gets a result in its own inbox', async () => {
    const w = world(); await mk(w, 'scout'); await mk(w, 'writer')
    await send(w, 'scout', 'k1', 'agent:writer')
    await tickAgent(w.deps, await snap(w, 'scout'))
    const back = w.store.messages.find((m) => m.agent_id === 'writer')!
    expect(back).toMatchObject({ kind: 'result', sender: 'agent:scout', payload: { inReplyTo: 'm1', ok: true, turnId: 'turn-m1' } })
    expect((await send(w, 'scout', 'k1', 'agent:writer')).duplicate).toBe(true)
  })
  it('a stopped agent takes no mail; a person starting it again restores it', async () => {
    const w = world(); await mk(w)
    await w.store.setState('scout', 'idle', 'stopped')
    expect(await send(w, 'scout', 'k')).toMatchObject({ queued: false, reason: 'stopped' })
    expect(await w.store.setState('scout', 'stopped', 'idle')).toBe(true)
    expect(await send(w, 'scout', 'k')).toMatchObject({ queued: true })
  })
})

describe('supervisor: resources, restarts, quarantine', () => {
  it('enforces the hourly turn budget and the concurrency cap', async () => {
    const w = world(); await mk(w, 'scout', { max_turns_per_hour: 2, max_concurrent: 1 })
    for (const k of ['a', 'b', 'c', 'd']) await send(w, 'scout', k)
    expect(await tickAgent(w.deps, await snap(w))).toMatchObject({ decision: 'wake', delivered: 1 }) // one slot: one message per wake
    expect(await tickAgent(w.deps, await snap(w))).toMatchObject({ decision: 'wake', delivered: 1 })
    const third = await tickAgent(w.deps, await snap(w))
    expect(third).toMatchObject({ decision: 'none', delivered: 0 })
    expect(third.why).toMatch(/budget spent/)
    w.advance(3601)
    expect((await tickAgent(w.deps, await snap(w))).delivered).toBe(1) // the window moved
  })
  it('repeated failures fail the agent, it restarts with backoff, and is quarantined when the restart budget is spent', async () => {
    const w = world(); await mk(w, 'scout', { max_restarts: 2 })
    for (const k of ['a', 'b', 'c', 'd', 'e', 'f']) await send(w, 'scout', k)
    w.failing(true)
    expect(await tickAgent(w.deps, await snap(w))).toMatchObject({ decision: 'wake', failed: 1 })
    // keep ticking, advancing past each backoff; the agent must end quarantined, never loop forever
    const seen = new Set<string>()
    for (let i = 0; i < 40; i++) {
      w.advance(restartBackoffS(2) + 600)
      const s = await snap(w)
      const r = await tickAgent(w.deps, s)
      seen.add(`${s.agent.state}->${r.decision}`)
      if ((await w.store.get('scout'))!.state === 'quarantined') break
    }
    const a = (await w.store.get('scout'))!
    expect(a.state).toBe('quarantined')
    expect(a.restarts).toBeLessThanOrEqual(2)
    expect([...seen].some((x) => x.endsWith('restart'))).toBe(true)
    // quarantined: no mail, and the supervisor leaves it alone
    expect(await send(w, 'scout', 'z')).toMatchObject({ queued: false, reason: 'quarantined' })
    expect(decide(await snap(w), w.now())).toMatchObject({ do: 'none' })
    expect((await w.store.history('scout', 50)).every((r) => r.status === 'failed')).toBe(true)
  })
  it('a worker that vanished mid-run (heartbeat lost) is marked failed, and its message is retried after the lease', async () => {
    const w = world(); await mk(w); await send(w, 'scout', 'k')
    await w.store.setState('scout', 'idle', 'waking'); await w.store.setState('scout', 'waking', 'running')
    await w.store.receive('scout', 1) // leased, then the worker died: no beats from now on
    w.advance(DEAD_AFTER_S + 5)
    expect(decide(await snap(w), w.now())).toMatchObject({ do: 'fail', health: 'dead' })
    await tickAgent(w.deps, await snap(w))
    expect((await w.store.get('scout'))!.state).toBe('failed')
    w.advance(restartBackoffS(0) + 1)
    const rep = await tickAgent(w.deps, await snap(w))
    expect(rep).toMatchObject({ decision: 'restart', delivered: 1 }) // the lease expired, so the message came back
    expect((await w.store.get('scout'))!.restarts).toBe(1)
  })
  it('an idle agent goes to sleep after its idle time and wakes when mail arrives', async () => {
    const w = world(); await mk(w, 'scout', { idle_sleep_seconds: 60 })
    w.advance(61)
    await w.store.beat('scout')
    expect(await tickAgent(w.deps, await snap(w))).toMatchObject({ decision: 'sleep' })
    expect((await w.store.get('scout'))!.state).toBe('sleeping')
    await send(w, 'scout', 'k')
    expect(await tickAgent(w.deps, await snap(w))).toMatchObject({ decision: 'wake', delivered: 1 })
  })
  it('tickAll reports every agent and survives one agent throwing', async () => {
    const w = world(); await mk(w, 'a1'); await mk(w, 'a2')
    const orig = w.store.receive.bind(w.store)
    w.store.receive = async (id, n) => { if (id === 'a1') throw new Error('db down'); return orig(id, n) }
    await send(w, 'a1', 'k'); await send(w, 'a2', 'k')
    const reps = await tickAll(w.deps, 'ws1')
    expect(reps.map((r) => r.agent).sort()).toEqual(['a1', 'a2'])
    expect(reps.find((r) => r.agent === 'a2')!.delivered).toBe(1)
  })
})
