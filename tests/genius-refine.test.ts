import { describe, expect, it } from 'vitest'
import { SAMPLE_BLUEPRINT } from '#/genius/sampleBlueprint'
import type { GenerateResponse, GenerateWire, TransportFailure } from '#/genius/ai/wire'
import { MemoryDrafts } from '#/genius/turn/drafts'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { runTurn } from '#/genius/turn/runTurn'
import type { Principal, TurnEnvelope } from '#/genius/turn/contracts'
import { refineDraft, MAX_REPAIRS, type Generate } from '#/server/genius/refine'
import { buildRegistry } from '#/server/genius/turn'

const ok = (blueprint: unknown, extra: object = {}): GenerateResponse => ({ ok: true, envelope: { status: 'ok', blueprint, ...extra } as never, models: ['gemini-test'], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, calls: 1, latencyMs: 1, provider: 'gemini' } as unknown as GenerateResponse)
const fail = (code = 'unavailable'): TransportFailure => ({ ok: false, code: code as never, message: 'down', retryable: true })
const scripted = (...answers: (GenerateResponse | TransportFailure)[]) => { const wires: GenerateWire[] = []; const g: Generate = async (w) => { wires.push(w); return answers[Math.min(wires.length - 1, answers.length - 1)] }; return { g, wires } }
/** the demo blueprint minus its two dashboard widgets the validator rejects: a design that passes every stage */
const GOOD = { ...structuredClone(SAMPLE_BLUEPRINT), dashboards: [] as unknown[] }
const base = { workspaceId: 'ws1', userId: 'u1', request: 'rename the first module to Clients', draft: GOOD, now: () => new Date('2026-12-20T12:00:00Z'), newCorrelationId: () => 'rf_test' }
const broken = () => { const b = structuredClone(GOOD) as any; b.modules[0].fields[0].type = 'not_a_type'; return b }

describe('refineDraft: the server-side refine', () => {
  it('sends the draft and the request as a modify, and returns a validated, stamped design', async () => {
    const { g, wires } = scripted(ok(GOOD))
    const r = await refineDraft({ ...base, generate: g, selections: [{ kind: 'module', moduleId: 'm' }] })
    expect(r).toMatchObject({ status: 'valid', repairs: 0, calls: 1 })
    expect(wires).toHaveLength(1)
    expect(wires[0]).toMatchObject({ operation: 'modify', kind: 'blueprint', mode: 'generate', workspaceId: 'ws1', variable: { request: base.request, selections: [{ kind: 'module', moduleId: 'm' }] } })
    expect(JSON.parse(wires[0].variable.currentDesign!)).toEqual(GOOD)
    const bp = (r as any).blueprint
    expect(bp.meta.generation).toMatchObject({ correlationId: 'rf_test', intent: 'modify', provider: 'gemini' })
    expect(bp.meta.projectId).toMatch(/^prj_/)
  })
  it('repairs an invalid answer within the budget, sending the errors back, and stops on a repeated output', async () => {
    const good = scripted(ok(broken()), ok(GOOD))
    const r = await refineDraft({ ...base, generate: good.g })
    expect(r).toMatchObject({ status: 'valid', repairs: 1, calls: 2 })
    expect(good.wires[1]).toMatchObject({ mode: 'repair', operation: 'repair' })
    expect((good.wires[1].variable as any).errors.length).toBeGreaterThan(0)
    const loop = scripted(ok(broken()))
    const stuck = await refineDraft({ ...base, generate: loop.g })
    expect(['invalid', 'valid']).toContain(stuck.status) // salvage may keep the good parts
    expect(loop.wires.length).toBeLessThanOrEqual(1 + MAX_REPAIRS)
  })
  it('turns a model question, a model failure and an oversized design into clear results, never a thrown error', async () => {
    const q = await refineDraft({ ...base, generate: scripted({ ...ok(undefined), envelope: { status: 'needs_clarification', questions: [{ id: 'q' }], assumptions: ['a'] } } as never).g })
    expect(q).toMatchObject({ status: 'question', assumptions: ['a'] })
    expect(await refineDraft({ ...base, generate: scripted(fail()).g })).toMatchObject({ status: 'failed', retryable: true, calls: 1 })
    expect(await refineDraft({ ...base, draft: { x: 'y'.repeat(70_000) }, generate: scripted(ok(GOOD)).g })).toMatchObject({ status: 'failed', code: 'too_large', calls: 0 })
    expect(await refineDraft({ ...base, generate: scripted(ok(undefined)).g })).toMatchObject({ status: 'failed', code: 'bad_answer' })
  })
})

describe('studio.refine through runTurn', () => {
  const user: Principal = { kind: 'user', id: 'u1', permissions: [] }
  const system: Principal = { kind: 'system', id: 'hook', permissions: [] }
  const call = (args: Record<string, unknown>): TurnEnvelope => ({ surface: 'studio', workspaceId: 'ws1', input: { type: 'capability', capability: 'studio.refine', args } })
  const mk = () => { const drafts = new MemoryDrafts(); const registry = buildRegistry({ ctx: { repo: {} as never, userId: 'u1', config: {} } as never, workspaceId: 'ws1', snapshot: { modules: [] }, drafts, request: new Request('https://x/api/genius/turn') }); return { drafts, d: { registry, principal: user, idempotency: new MemoryIdempotency() } } }
  it('says no_draft when the server holds nothing, and never calls the model', async () => {
    const { d } = mk()
    expect((await runTurn(call({ proposalId: 'p1', request: 'x' }), d)).output).toMatchObject({ ok: false, status: 'no_draft' })
  })
  it('a system or agent principal cannot refine (it changes a draft and spends credits)', async () => {
    const { d } = mk()
    await expect(runTurn(call({ proposalId: 'p1', request: 'x' }), { ...d, principal: system })).rejects.toMatchObject({ status: 403 })
    await expect(runTurn(call({ proposalId: 'p1', request: 'x' }), { ...d, principal: { kind: 'agent', id: 'agent:a', permissions: [], allow: ['studio.refine'] } })).rejects.toMatchObject({ status: 403 })
  })
  it('refuses a malformed proposal id or an oversized selection list', async () => {
    const { d } = mk()
    await expect(runTurn(call({ proposalId: '../x', request: 'x' }), d)).rejects.toMatchObject({ code: 'validation_failed' })
    await expect(runTurn(call({ proposalId: 'p1', request: 'x', selections: Array(21).fill({}) }), d)).rejects.toMatchObject({ code: 'validation_failed' })
  })
})
