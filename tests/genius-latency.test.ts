import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { fallbackLane, ruleLane } from '#/server/genius/chatLane'
import { forgetChatReplies, turnEvents, type StreamEvent } from '#/server/genius/fastPath'
import { streamChat } from '#/server/ai/fast'
import { nextReveal } from '#/components/studio/response/reveal'

describe('drawing a reply that is still arriving', () => {
  it('keeps growing while words arrive, and is never far behind them', () => {
    // a word of 6 letters every 25 ms, a tick every 16 ms
    let shown = 0, last = 0
    for (let ms = 16; ms <= 3000; ms += 16) {
      const total = 6 * (1 + Math.floor(ms / 25))
      shown = nextReveal(shown, total)
      expect(shown).toBeGreaterThanOrEqual(last)
      last = shown
      expect(total - shown).toBeLessThan(40)
    }
  })
  it('a whole reply that arrives at once is on screen within a second and a half', () => {
    let shown = 0, ticks = 0
    while (shown < 4000) { shown = nextReveal(shown, 4000); ticks++ }
    expect(ticks * 16).toBeLessThan(1500)
  })
})

/**
 * The slow-conversation incidents as fixtures: what a conversational turn may cost (model calls, workspace reads) and how it may end.
 * No network, no key, no clock-dependent thresholds beyond generous upper bounds.
 */
const enc = new TextEncoder()
const line = (text: string) => enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`)
const sse = (...texts: string[]) => new Response(new ReadableStream<Uint8Array>({ start(c) { for (const t of texts) c.enqueue(line(t)); c.close() } }))
const collect = async (g: AsyncGenerator<StreamEvent>) => { const out: StreamEvent[] = []; for await (const e of g) out.push(e); return out }
const ai = { apiKey: 'k', model: 'gemini-3-flash-preview' } as never
const touched: string[] = []
const repo = new Proxy({}, { get: (_t, n) => () => { touched.push(String(n)); throw new Error(`workspace was read: ${String(n)}`) } })
const ctx = () => ({ userId: 'u-lat', repo, config: { ai, supabaseUrl: 'https://x', anonKey: 'a' } }) as never
const turn = (t: string, extra: object = {}) => ({ surface: 'studio' as const, workspaceId: 'ws1', stream: true, input: { type: 'text' as const, text: t, ...extra } })
const execs = () => new ExecutionManager({ store: new MemoryExecs() })
const fullPath = () => vi.fn(async () => ({ output: { ok: true, response: 'from your workspace' }, turnId: 't', traceId: 'x', kind: 'read', capability: 'studio.propose', replayed: false }) as never)
const systemOf = (f: ReturnType<typeof vi.fn>, n = 0) => JSON.parse((f.mock.calls[n] as [string, RequestInit])[1].body as string).systemInstruction.parts[0].text as string

beforeEach(() => { touched.length = 0; forgetChatReplies() })
afterEach(() => vi.unstubAllGlobals())

const GENERAL = ['Hello', 'heuy bropoo', 'Kesa hai?', 'exalin me categories of bnest crm', 'Explain different types of CRM', 'Give me a B2B SaaS CRM idea', 'explain the best crm categories', 'what are the benefits of CRM', 'crm kya hota hai']

describe('general conversation costs one model call and nothing else', () => {
  it.each(GENERAL.flatMap((m) => [[m, true], [m, false]] as [string, boolean][]))('%s (Discuss Only %s)', async (m, discussOnly) => {
    const f = vi.fn(async () => sse('An ', 'answer.'))
    vi.stubGlobal('fetch', f)
    const classify = vi.fn(async () => 'READ' as const), handle = fullPath()
    const ev = await collect(turnEvents(ctx(), turn(m, { discussOnly }), { classify, handle, execs: execs() }))
    expect(ev.at(-1)).toMatchObject({ t: 'done', data: { response: 'An answer.' } })
    expect({ classify: classify.mock.calls.length, full: handle.mock.calls.length, generations: f.mock.calls.length, touched }).toEqual({ classify: 0, full: 0, generations: 1, touched: [] })
  })
  it.each(['Hello', 'exalin me categories of bnest crm', 'Explain different types of CRM'])('%s: the model is not even offered a way out into the workspace path', async (m) => {
    const f = vi.fn(async () => sse('ok'))
    vi.stubGlobal('fetch', f)
    await collect(turnEvents(ctx(), turn(m, { history: ['user: hi', 'assistant: hello'] }), { handle: fullPath(), execs: execs() }))
    expect(systemOf(f)).not.toContain('NEEDS_WORKSPACE')
  })
})

describe('what needs the workspace still gets it', () => {
  it.each(['What categories exist in my CRM?', 'Show my customers', 'Usko follow-up bhejo', 'Continue the previous CRM', 'continue', 'resume', 'tell me about the crm', 'summarise the pipeline', 'which deals are open'])('%s is never decided as conversation by a rule', (m) => {
    expect(ruleLane({ text: m })).toBeNull()
    expect(fallbackLane({ text: m })).toBeNull()
  })
  it('a question about someone by name can still be handed to the workspace, once', async () => {
    const f = vi.fn(async () => sse('NEEDS_WORKSPACE'))
    vi.stubGlobal('fetch', f)
    const handle = fullPath()
    const ev = await collect(turnEvents(ctx(), turn("What is Ali's phone number?"), { handle, execs: execs() }))
    expect(systemOf(f)).toContain('NEEDS_WORKSPACE')
    expect(handle).toHaveBeenCalledTimes(1)
    expect(ev.at(-1)).toMatchObject({ t: 'result' })
  })
  it('a short follow-up about something mentioned earlier can too', async () => {
    const f = vi.fn(async () => sse('NEEDS_WORKSPACE'))
    vi.stubGlobal('fetch', f)
    const handle = fullPath()
    await collect(turnEvents(ctx(), turn('and the city?', { history: ['user: what is the phone of Ahmed Traders', 'assistant: 0300'] }), { handle, execs: execs() }))
    expect(handle).toHaveBeenCalledTimes(1)
  })
})

describe('an interrupted model answer', () => {
  const half = (end: (c: ReadableStreamDefaultController<Uint8Array>) => void) => { let n = 0; return new Response(new ReadableStream<Uint8Array>({ pull(c) { if (!n++) c.enqueue(line('Half')); else end(c) } })) }
  it('keeps the partial text, ends as an error the person can retry, and is never started over or completed elsewhere', async () => {
    const f = vi.fn(async () => half((c) => c.error(new Error('reset'))))
    vi.stubGlobal('fetch', f)
    const handle = fullPath()
    const ev = await collect(turnEvents(ctx(), { ...turn('Explain lead scoring'), requestId: 'req_half' }, { handle, execs: execs() }))
    expect(ev.filter((e) => e.t === 'delta')).toEqual([{ t: 'delta', text: 'Half' }])
    expect(ev.at(-1)).toMatchObject({ t: 'error', code: 'ai_interrupted', retryable: true })
    expect(ev.some((e) => e.t === 'done' || e.t === 'result')).toBe(false)
    expect(f).toHaveBeenCalledTimes(1)
    expect(handle).not.toHaveBeenCalled()
    // the retry runs again: the half answer was not kept as if it were the reply
    vi.stubGlobal('fetch', vi.fn(async () => sse('Whole')))
    const again = await collect(turnEvents(ctx(), { ...turn('Explain lead scoring'), requestId: 'req_half' }, { handle, execs: execs() }))
    expect(again.at(-1)).toMatchObject({ t: 'done', data: { response: 'Whole' } })
  })
  it('an answer cut by the length limit is not called finished, and a normal end is', async () => {
    const ending = (finishReason: string) => vi.fn(async () => new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Half an' }] }, finishReason }] })}\n\n`))
    const cut = ending('MAX_TOKENS'), said: string[] = []
    await expect(streamChat(ai, { message: 'hi' }, (t) => said.push(t), { fetch: cut as never, models: ['a', 'b'] })).rejects.toMatchObject({ code: 'ai_interrupted' })
    expect(said.join('')).toBe('Half an')
    expect(cut).toHaveBeenCalledTimes(1)
    await expect(streamChat(ai, { message: 'hi' }, () => undefined, { fetch: ending('STOP') as never, models: ['a'] })).resolves.toMatchObject({ text: 'Half an' })
  })
  it('a model that goes silent mid-answer is stopped, not waited on for ever', async () => {
    const f = vi.fn(async (_u: string, i: RequestInit) => { let n = 0; return new Response(new ReadableStream<Uint8Array>({ start(c) { i.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) }, pull(c) { if (!n++) c.enqueue(line('Half')) } })) })
    await expect(streamChat(ai, { message: 'hi' }, () => undefined, { fetch: f as never, models: ['a', 'b'], idleMs: 40 })).rejects.toMatchObject({ code: 'ai_interrupted' })
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('all models together share one first-word budget, and every switch is reported', async () => {
    const never = (s: AbortSignal) => new Promise<Response>((_r, j) => s.addEventListener('abort', () => j(new DOMException('aborted', 'AbortError'))))
    const f = vi.fn((_u: string, i: RequestInit) => never(i.signal!))
    const seen: number[] = []
    const t0 = Date.now()
    await expect(streamChat(ai, { message: 'hi' }, () => undefined, { fetch: f as never, models: ['a', 'b', 'c'], firstTokenMs: 60, budgetMs: 100, onRetry: (n) => seen.push(n) })).rejects.toThrow()
    expect(Date.now() - t0).toBeLessThan(400)
    expect(f.mock.calls.length).toBe(2)
    expect(seen).toEqual([2])
  })
})
