import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Capability, Principal, TurnEnvelope, TurnEvent } from '#/genius/turn/contracts'
import { MemoryIdempotency, stepKey } from '#/genius/turn/idempotency'
import { authorize } from '#/genius/turn/policy'
import { CapabilityRegistry } from '#/genius/turn/registry'
import { runTurn, TurnError } from '#/genius/turn/runTurn'
import { classifyText } from '#/genius/turn/router'

const user: Principal = { kind: 'user', id: 'u1', permissions: ['records.read'] }
const system: Principal = { kind: 'system', id: 'automation:1', permissions: ['records.read'] }
const HASH = 'a'.repeat(64)

/** a registry with a read, a planned write, and a verified write that can fail */
function fixture(o: { verify?: boolean } = {}) {
  const writes: string[] = []
  const compensated: string[] = []
  const reg = new CapabilityRegistry()
  const common = { surfaces: ['studio', 'crm', 'automation'] as const, kinds: ['converse', 'read', 'schema_change'] as const }
  const read: Capability<{ q: string }, { answer: string }> = { ...common, id: 'crm.lookup', description: 'Look up one record by a short query in the workspace data.', input: z.object({ q: z.string() }), effect: 'read', approval: 'none', textEntry: true, fromText: (t) => ({ q: t.text }), run: async (_c, i) => ({ answer: `found ${i.q}` }), idempotencyKey: (i) => i.q }
  const write: Capability<{ planHash: string; v: string }, { ok: boolean }> = {
    ...common, id: 'studio.apply', description: 'Apply a reviewed plan by its hash and read every change back.', input: z.object({ planHash: z.string(), v: z.string() }), effect: 'write', approval: 'planHash',
    run: async (_c, i) => { writes.push(i.v); return { ok: true } },
    verify: async () => (o.verify === false ? { ok: false, problem: 'read-back disagrees' } : { ok: true }),
    compensate: async (_c, i) => { compensated.push(i.v) },
    idempotencyKey: (i) => i.planHash,
  }
  reg.register(read).register(write)
  return { reg, writes, compensated }
}
const cap = (capability: string, args: Record<string, unknown>, surface: TurnEnvelope['surface'] = 'studio'): TurnEnvelope => ({ surface, workspaceId: 'ws1', input: { type: 'capability', capability, args } })

describe('runTurn: admission, gate, idempotency, verification', () => {
  it('issues a server turn id for every turn, and the client cannot choose one', async () => {
    const { reg } = fixture()
    const ids = ['t-1', 't-2']
    const r1 = await runTurn(cap('crm.lookup', { q: 'ali' }), { registry: reg, principal: user, idempotency: new MemoryIdempotency(), newId: () => ids.shift()! })
    expect(r1.turnId).toBe('t-1')
    expect(r1.events[0]).toEqual({ t: 'turn.admitted', turnId: 't-1' })
    // an envelope that tries to carry its own turnId is refused by the schema
    const { TurnEnvelope } = await import('#/genius/turn/contracts')
    expect(TurnEnvelope.safeParse({ ...cap('crm.lookup', {}), turnId: 'mine' }).success).toBe(false)
  })

  it('a write is only reached after the gate allowed it, and the gate event precedes the step (trajectory)', async () => {
    const { reg, writes } = fixture()
    const events: TurnEvent[] = []
    await runTurn(cap('studio.apply', { planHash: HASH, v: 'x' }), { registry: reg, principal: user, idempotency: new MemoryIdempotency(), onEvent: (e) => events.push(e) })
    const order = events.map((e) => e.t)
    expect(writes).toEqual(['x'])
    expect(order.indexOf('gate.allowed')).toBeGreaterThan(-1)
    expect(order.indexOf('gate.allowed')).toBeLessThan(order.indexOf('step.started'))
    expect(order.indexOf('step.started')).toBeLessThan(order.indexOf('step.verified'))
    expect(order.at(-1)).toBe('turn.done')
  })

  it('denies a write without the reviewed plan hash, and never runs it', async () => {
    const { reg, writes } = fixture()
    await expect(runTurn(cap('studio.apply', { planHash: 'short', v: 'x' }), { registry: reg, principal: user, idempotency: new MemoryIdempotency() })).rejects.toMatchObject({ status: 403, code: 'policy_denied' })
    expect(writes).toEqual([])
  })

  it('a system principal (automation, webhook) can read but can never write or approve its own plan', async () => {
    const { reg, writes } = fixture()
    const r = await runTurn(cap('crm.lookup', { q: 'x' }, 'automation'), { registry: reg, principal: system, idempotency: new MemoryIdempotency() })
    expect(r.output).toEqual({ answer: 'found x' })
    await expect(runTurn(cap('studio.apply', { planHash: HASH, v: 'x' }, 'automation'), { registry: reg, principal: system, idempotency: new MemoryIdempotency() })).rejects.toMatchObject({ status: 403 })
    expect(writes).toEqual([])
  })

  it('replaying the same approved plan never writes twice (idempotency key), and says so', async () => {
    const { reg, writes } = fixture()
    const store = new MemoryIdempotency()
    const a = await runTurn(cap('studio.apply', { planHash: HASH, v: 'x' }), { registry: reg, principal: user, idempotency: store })
    const b = await runTurn(cap('studio.apply', { planHash: HASH, v: 'x' }), { registry: reg, principal: user, idempotency: store })
    expect(writes).toEqual(['x'])
    expect(b.replayed).toBe(true)
    expect(b.output).toEqual(a.output)
    expect(b.events.some((e) => e.t === 'step.replayed')).toBe(true)
  })

  it('kill and resume: a claim whose worker died blocks duplicates, then is taken over after the TTL without a double write', async () => {
    const { reg, writes } = fixture()
    let now = 1_000_000
    const store = new MemoryIdempotency(() => now)
    // worker 1 claimed the step and was killed before finishing
    await store.claim('ws1', stepKey(['ws1', 'studio.apply', HASH]), 'dead-turn', 'studio.apply')
    await expect(runTurn(cap('studio.apply', { planHash: HASH, v: 'x' }), { registry: reg, principal: user, idempotency: store })).rejects.toMatchObject({ status: 409, code: 'turn_in_progress', retryable: true })
    expect(writes).toEqual([])
    now += 6 * 60_000
    await runTurn(cap('studio.apply', { planHash: HASH, v: 'x' }), { registry: reg, principal: user, idempotency: store })
    await runTurn(cap('studio.apply', { planHash: HASH, v: 'x' }), { registry: reg, principal: user, idempotency: store })
    expect(writes).toEqual(['x'])
  })

  it('a failed read-back compensates, reports step.failed, and lets a corrected retry run', async () => {
    const { reg, compensated } = fixture({ verify: false })
    const events: TurnEvent[] = []
    const store = new MemoryIdempotency()
    await expect(runTurn(cap('studio.apply', { planHash: HASH, v: 'x' }), { registry: reg, principal: user, idempotency: store, onEvent: (e) => events.push(e) })).rejects.toMatchObject({ status: 502, code: 'verification_failed' })
    expect(compensated).toEqual(['x'])
    expect(events.map((e) => e.t)).toEqual(expect.arrayContaining(['step.failed', 'step.compensated', 'turn.error']))
    // failed steps are re-claimable (the unique constraint stops duplicates, not honest retries)
    expect((await store.claim('ws1', stepKey(['ws1', 'studio.apply', HASH]), 't2', 'studio.apply')).claimed).toBe(true)
  })

  it('refuses unknown capabilities and capabilities not offered on the surface', async () => {
    const { reg } = fixture()
    await expect(runTurn(cap('nope.nothing', {}), { registry: reg, principal: user, idempotency: new MemoryIdempotency() })).rejects.toMatchObject({ status: 404 })
    const r2 = new CapabilityRegistry()
    r2.register({ id: 'crm.only', description: 'A capability that only the crm surface may use in tests.', input: z.object({}), surfaces: ['crm'], kinds: ['read'], effect: 'read', approval: 'none', run: async () => ({}), idempotencyKey: () => 'k' })
    await expect(runTurn(cap('crm.only', {}, 'studio'), { registry: r2, principal: user, idempotency: new MemoryIdempotency() })).rejects.toMatchObject({ status: 403 })
    expect(TurnError).toBeDefined()
  })

  it('opens one trace per turn and closes it, with the browser traceparent honoured', async () => {
    const { reg } = fixture()
    const traces: { name: string; opts: any; ended: boolean }[] = []
    const tracer = { trace: vi.fn((name: string, opts: any) => { const t = { name, opts, ended: false }; traces.push(t); return { id: 't', span: vi.fn(), generation: vi.fn(), event: vi.fn(), update: vi.fn(), score: vi.fn(), end: () => { t.ended = true } } }), flush: async () => undefined }
    const tp = `00-${'ab'.repeat(16)}-${'cd'.repeat(8)}-01`
    const r = await runTurn({ ...cap('crm.lookup', { q: 'a' }), traceparent: tp }, { registry: reg, principal: user, idempotency: new MemoryIdempotency(), tracer: tracer as never })
    expect(traces).toHaveLength(1)
    expect(traces[0].ended).toBe(true)
    expect(r.traceId).toBe('ab'.repeat(16))
  })
})

describe('policy gate', () => {
  const base = { principal: user, tenantId: 'ws1', workspaceId: 'ws1', capability: { id: 'x.y' }, effect: 'write' as const, approval: 'planHash' as const, planHash: HASH }
  it('defaults to deny', () => expect(authorize({ ...base, effect: 'external', approval: 'planHash', planHash: undefined })).toMatchObject({ allow: false }))
  it('forbid overrides permit across tenants', () => expect(authorize({ ...base, workspaceId: 'ws2' })).toMatchObject({ allow: false, rule: 'cross-tenant' }))
  it('a system principal cannot decide a plan', () => expect(authorize({ ...base, principal: system, decision: 'approve' })).toMatchObject({ allow: false }))
  it('permits a user write that carries the reviewed hash', () => expect(authorize(base)).toMatchObject({ allow: true }))
  it('refuses an anonymous principal even for reads', () => expect(authorize({ ...base, principal: { kind: 'user', id: '', permissions: [] }, effect: 'read', approval: 'none' })).toMatchObject({ allow: false, rule: 'no-anonymous' }))
})

describe('deterministic routing (no model call)', () => {
  it('maps messages to the six kinds', () => {
    expect(classifyText('hello, how are you?').kind).toBe('converse')
    expect(classifyText('show me overdue fees').kind).toBe('read')
    const w = classifyText('create a students module with a parent phone field')
    expect(w.mutating).toBe(true)
    expect(['build', 'schema_change', 'compound']).toContain(w.kind)
  })
  it('discuss-only turns never classify as a mutation that can run', () => {
    expect(classifyText('create a students module', { discussOnly: true }).mutating).toBe(false)
  })
})
