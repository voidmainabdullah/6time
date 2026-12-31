import { beforeEach, describe, expect, it } from 'vitest'
import type { GenerateResponse, GenerateWire, Transport, TransportFailure } from '#/genius/ai/wire'
import { SAMPLE_BLUEPRINT } from '#/genius/sampleBlueprint'
import type { GeniSelection } from '#/genius/selection'
import { runGenius, type RunOutput } from '#/genius/service/run'
import { refineDraft, type RefineResult } from '#/server/genius/refine'
import { buildRegistry } from '#/server/genius/turn'
import { resetWorld, WS } from './helpers'

/**
 * Parity evidence for retiring the browser's local refine (runGenius with an open design) in favour of studio.refine (ADR-001
 * named exception). The same scripted model answers go through both; where they agree the server covers the case, and where the
 * server has no equivalent the test pins the gap so the local path is not deleted while it is still the only path.
 */
const ok = (blueprint: unknown): GenerateResponse => ({ ok: true, envelope: { status: 'ok', blueprint }, models: ['gemini-test'], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, calls: 1, latencyMs: 1, provider: 'gemini' }) as unknown as GenerateResponse
const question = (): GenerateResponse => ({ ...ok(undefined), envelope: { status: 'needs_clarification', questions: [{ id: 'q1', question: 'Which currency?', options: ['USD', 'EUR'] }], assumptions: ['a'] } }) as unknown as GenerateResponse
const down = (): TransportFailure => ({ ok: false, code: 'unavailable' as never, message: 'down', retryable: true })
const GOOD = { ...structuredClone(SAMPLE_BLUEPRINT), dashboards: [] as unknown[] }
const BROKEN = () => { const b = structuredClone(GOOD) as any; b.modules[0].fields[0].type = 'not_a_type'; return b }
const email: GeniSelection = { kind: 'field', moduleId: 'residents', fieldId: 'email', label: 'Email', config: { type: 'email', required: false } }

/** one script, answered by request mode: the first design call, then repairs; fragment repairs are refused so both sides use full repair */
function script(first: GenerateResponse | TransportFailure, repair: GenerateResponse | TransportFailure = ok(GOOD)) {
  const wires: GenerateWire[] = []
  const answer = async (w: GenerateWire) => {
    wires.push(w)
    if (w.kind === 'fragment') return down()
    return w.mode === 'repair' ? repair : first
  }
  return { wires, transport: answer as Transport, generate: answer }
}

const local = (s: ReturnType<typeof script>, request = 'make the email field required') =>
  runGenius({ workspaceId: WS, request, selections: [email], baseBlueprint: structuredClone(GOOD) as never }, { transport: s.transport })
const server = (s: ReturnType<typeof script>, request = 'make the email field required') =>
  refineDraft({ workspaceId: WS, userId: 'u1', request, draft: structuredClone(GOOD), selections: [email], generate: s.generate })

const verdict = (o: RunOutput): string => (o.kind === 'proposal' ? (o.valid ? 'valid' : 'invalid') : o.kind === 'clarify' ? 'question' : o.kind === 'error' ? 'failed' : o.kind)
const verdictS = (r: RefineResult): string => r.status
const designOf = (o: RunOutput) => (o.kind === 'proposal' ? (o.proposal as { blueprint?: { modules?: { id: string }[] } }).blueprint : undefined)

describe('parity: cases studio.refine covers exactly like the local refine', () => {
  beforeEach(() => resetWorld())

  it('a valid revised design: both accept it, with the same modules', async () => {
    const a = script(ok(GOOD)); const b = script(ok(GOOD))
    const l = await local(a); const s = await server(b)
    expect(verdict(l)).toBe('valid')
    expect(verdictS(s)).toBe('valid')
    expect(designOf(l)?.modules?.map((m) => m.id)).toEqual(((s as { blueprint: typeof GOOD }).blueprint.modules as { id: string }[]).map((m) => m.id))
  })

  it('both send the open design and the selection with the request (the model sees the same thing)', async () => {
    const a = script(ok(GOOD)); const b = script(ok(GOOD))
    await local(a); await server(b)
    const la = a.wires.find((w) => w.mode === 'generate')!; const sa = b.wires.find((w) => w.mode === 'generate')!
    expect(JSON.parse(la.variable.currentDesign!)).toEqual(JSON.parse(sa.variable.currentDesign!))
    expect(JSON.stringify(la.variable.selections)).toContain('email')
    expect(JSON.stringify(sa.variable.selections)).toContain('email')
    expect(la.kind).toBe(sa.kind)
  })

  it('an invalid answer: both repair it and end with a valid design', async () => {
    const l = await local(script(ok(BROKEN()))); const s = await server(script(ok(BROKEN())))
    expect(verdict(l)).toBe('valid')
    expect(verdictS(s)).toBe('valid')
  })

  it('a model question: both stop and ask instead of guessing', async () => {
    const l = await local(script(question())); const s = await server(script(question()))
    expect(verdict(l)).toBe('question')
    expect(verdictS(s)).toBe('question')
  })

  it('the model is down: both report a retryable failure, never a design', async () => {
    const l = await local(script(down())); const s = await server(script(down()))
    expect(l).toMatchObject({ kind: 'error', retryable: true })
    expect(s).toMatchObject({ status: 'failed', retryable: true })
  })
})

describe('gaps: what the local refine does that studio.refine cannot (why it is NOT retired yet)', () => {
  beforeEach(() => resetWorld())
  const refineSchema = () => buildRegistry({ ctx: { userId: 'u', config: { ai: { apiKey: 'k', model: 'm' } } } as never, workspaceId: WS, snapshot: { modules: [] } }).get('studio.refine')!.input

  it('answers to a clarifying question: the local run takes them; studio.refine has no input for them', async () => {
    expect(refineSchema().safeParse({ proposalId: 'p1', request: 'x', answers: [{ questionId: 'q1', answer: 'USD' }] }).success).toBe(false)
    const a = script(ok(GOOD))
    const l = await runGenius({ workspaceId: WS, request: 'make the email field required', selections: [email], baseBlueprint: structuredClone(GOOD) as never, answers: [{ questionId: 'q1', answer: 'USD' } as never] }, { transport: a.transport })
    expect(verdict(l)).toBe('valid')
  })

  it('targeted fragment repair: the local run tries it before a full repair; the server only does full repairs', async () => {
    const a = script(ok(BROKEN())); const b = script(ok(BROKEN()))
    await local(a); await server(b)
    expect(a.wires.some((w) => w.kind === 'fragment')).toBe(true)
    expect(b.wires.some((w) => w.kind === 'fragment')).toBe(false)
  })

  it('the requirements brief: the local run sends the architect brief with the design; the server sends none', async () => {
    const a = script(ok(GOOD)); const b = script(ok(GOOD))
    await local(a); await server(b)
    expect(a.wires.find((w) => w.mode === 'generate')!.variable.architect).toMatch(/SELECTED TARGET/)
    expect(b.wires.find((w) => w.mode === 'generate')!.variable.architect).toBeUndefined()
  })
})
