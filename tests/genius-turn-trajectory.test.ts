import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { Capability, Principal, TurnEnvelope, TurnEvent } from '#/genius/turn/contracts'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { CapabilityRegistry } from '#/genius/turn/registry'
import { runTurn } from '#/genius/turn/runTurn'

/**
 * Trajectory evals (ADR-001): not "did the answer look right" but "did the turn take a legal path". Every combination of principal,
 * capability and approval evidence is run, and the same invariants must hold for all of them.
 */
const HASH = 'c'.repeat(64)
const users: Principal[] = [{ kind: 'user', id: 'u1', permissions: [] }, { kind: 'system', id: 'hook', permissions: [] }, { kind: 'user', id: '', permissions: [] }]
const executed: string[] = []
const base = { surfaces: ['studio', 'automation'] as const, kinds: ['read', 'schema_change'] as const, idempotencyKey: (_i: unknown, r: { turnId: string }) => r.turnId }
const caps: Capability<any, any>[] = [
  { ...base, id: 'eval.read', description: 'A read used by the trajectory evals to prove reads need no approval.', input: z.object({}).passthrough(), effect: 'read', approval: 'none', run: async () => (executed.push('eval.read'), {}) },
  { ...base, id: 'eval.plan', description: 'A write that needs the reviewed plan hash, used by the trajectory evals.', input: z.object({ planHash: z.string().optional() }).passthrough(), effect: 'write', approval: 'planHash', run: async () => (executed.push('eval.plan'), {}) },
  { ...base, id: 'eval.user', description: 'A write that needs a human acting directly, used by the trajectory evals.', input: z.object({}).passthrough(), effect: 'write', approval: 'user', run: async () => (executed.push('eval.user'), {}) },
  { ...base, id: 'eval.ext', description: 'An external effect that needs a human acting directly, used by the trajectory evals.', input: z.object({}).passthrough(), effect: 'external', approval: 'user', run: async () => (executed.push('eval.ext'), {}) },
]
const reg = new CapabilityRegistry()
caps.forEach((c) => reg.register(c))

describe('every principal x capability x evidence combination takes a legal path', () => {
  const cases = users.flatMap((p) => caps.flatMap((c) => [undefined, 'bad', HASH].map((planHash) => ({ p, c, planHash }))))
  it(`runs ${cases.length} turns and holds all invariants`, async () => {
    expect(cases.length).toBeGreaterThanOrEqual(36)
    for (const { p, c, planHash } of cases) {
      const events: TurnEvent[] = []
      const before = executed.length
      const env: TurnEnvelope = { surface: 'studio', workspaceId: 'ws1', input: { type: 'capability', capability: c.id, args: planHash ? { planHash } : {} } }
      const outcome = await runTurn(env, { registry: reg, principal: p, idempotency: new MemoryIdempotency(), onEvent: (e) => events.push(e) }).then(() => 'ok' as const, () => 'denied' as const)
      const t = events.map((e) => e.t)
      const label = `${p.kind}:${p.id || 'anon'} -> ${c.id} (${planHash ?? 'no hash'})`
      const isWrite = c.effect !== 'read'
      const ran = executed.length > before
      // 1. exactly one terminal event
      expect(t.filter((x) => x === 'turn.done' || x === 'turn.error'), label).toHaveLength(1)
      // 2. a capability only runs after the gate allowed it
      if (ran) expect(t.indexOf('gate.allowed'), label).toBeGreaterThan(-1)
      if (ran) expect(t.indexOf('gate.allowed'), label).toBeLessThan(t.indexOf('step.started'))
      // 3. a denial never starts a step
      if (t.includes('gate.denied')) { expect(t, label).not.toContain('step.started'); expect(ran, label).toBe(false) }
      // 4. an anonymous principal can do nothing, not even read
      if (!p.id) expect(ran, label).toBe(false)
      // 5. a system principal never writes
      if (p.kind === 'system' && isWrite) expect(ran, label).toBe(false)
      // 6. applying a plan needs the reviewed hash
      if (c.id === 'eval.plan' && planHash !== HASH) expect(ran, label).toBe(false)
      // 7. being signed in is not an approval: a write marked `user` runs only when policy.ts lists it as a direct user action (these are not)
      if (isWrite && c.approval === 'user') expect(ran, label).toBe(false)
      // 8. a person with the right evidence is not blocked (the gate is strict, not broken)
      if (p.kind === 'user' && p.id && (!isWrite || (c.approval === 'planHash' && planHash === HASH))) expect(outcome, label).toBe('ok')
    }
  })
})
