import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import type { TurnEvent } from '#/genius/turn/contracts'

/** the execution binding must not even be loaded by a CHAT turn: this records whether anything imported it */
const loaded = vi.hoisted(() => ({ turn: 0, execs: 0 }))
vi.mock('#/server/genius/turn', async (orig) => { loaded.turn++; return orig() })
vi.mock('#/server/genius/execs', async (orig) => { loaded.execs++; return orig() })

const { chatRegistry, fallbackLane, ruleLane } = await import('#/server/genius/chatLane')
const { forgetChatReplies, turnEvents } = await import('#/server/genius/fastPath')
type StreamEvent = import('#/server/genius/fastPath').StreamEvent

const enc = new TextEncoder()
const sse = (...texts: string[]) => new Response(new ReadableStream<Uint8Array>({ start(c) { for (const t of texts) c.enqueue(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\n\n`)); c.close() } }))
const collect = async (g: AsyncGenerator<StreamEvent>) => { const out: StreamEvent[] = []; for await (const e of g) out.push(e); return out }

const CONVERSATION = ['Hi, how are you?', 'Give me an idea for a B2B SaaS CRM', 'What is the capital of France?', 'Explain what a sales pipeline is', 'thanks!', 'hi', 'tell me a joke', 'How do I write a good follow-up email?']
/** each of these needs the workspace (a data question) or would change it: never CHAT by rules */
const NOT_CHAT = ['I need a CRM for my agency', 'Build a CRM for my gym with members and bookings', 'build me a CRM', 'can you make something for my clients', 'add a field phone to contacts', 'delete all contacts', 'how many deals do I have?', 'show my latest leads', 'What fields does the Deals module have?', 'Is there a status field on deals?', 'Why did my last build fail?', 'Analyze my sales', 'yes', 'ok do it']

describe('rules-first lane: conversation is CHAT without a model call; anything about the workspace is not', () => {
  it.each(CONVERSATION)('%s → CHAT (also under Discuss Only)', (m) => {
    expect(ruleLane({ text: m })).toBe('CHAT')
    expect(ruleLane({ text: m, discussOnly: true })).toBe('CHAT')
  })
  it.each(NOT_CHAT)('%s → not decided by rules, and still not CHAT when the model router fails', (m) => {
    expect(ruleLane({ text: m })).toBeNull()
    expect(fallbackLane({ text: m })).toBeNull()
  })
  it('the CHAT registry holds chat.reply and nothing else: no write, plan, execute or workspace capability can be reached from it', () => {
    const r = chatRegistry({ userId: 'u', config: { ai: { apiKey: 'k', model: 'm' } } } as never)
    expect(r.all().map((c) => c.id)).toEqual(['chat.reply'])
    expect(r.all()[0]).toMatchObject({ effect: 'read', approval: 'none', kinds: ['converse'] })
  })
})

describe('CHAT end to end: streamed text, no workspace load, no planning, no execution binding', () => {
  const touched: string[] = []
  const repo = new Proxy({}, { get: (_t, name) => () => { touched.push(String(name)); throw new Error(`workspace was read: ${String(name)}`) } })
  const ctx = () => ({ userId: 'u-chat', repo, config: { ai: { apiKey: 'k', model: 'gemini-3-flash-preview' }, supabaseUrl: 'https://x', anonKey: 'a' } }) as never
  const text = (t: string, extra: object = {}) => ({ surface: 'studio' as const, workspaceId: 'ws1', stream: true, input: { type: 'text' as const, text: t, ...extra } })
  const execs = () => new ExecutionManager({ store: new MemoryExecs() })
  beforeEach(() => { touched.length = 0; forgetChatReplies(); vi.stubGlobal('fetch', vi.fn(async () => sse('Sure', ', here you go.'))) })
  afterEach(() => vi.unstubAllGlobals())

  const cases: [string, object][] = [
    ['Hi, how are you?', {}],
    ['Give me an idea for a B2B SaaS CRM', {}],
    ['What is the capital of France?', {}],
    ['Discuss only: what would a good onboarding flow look like?', { discussOnly: true }],
  ]
  it.each(cases)('%s', async (m, extra) => {
    const classify = vi.fn(async () => 'MUTATE' as const)
    const handle = vi.fn()
    const ev = await collect(turnEvents(ctx(), text(m, extra), { classify, handle: handle as never, execs: execs() }))
    const deltas = ev.filter((e) => e.t === 'delta').map((e) => (e as { text: string }).text)
    expect(deltas.join('')).toBe('Sure, here you go.')
    expect(ev.find((e) => e.t === 'route')).toMatchObject({ intent: 'CHAT' })
    expect(ev.at(-1)).toMatchObject({ t: 'done', data: { route: 'conversation', fast: true } })
    // no model router call, no full path (planning / mutation), no workspace read
    expect(classify).not.toHaveBeenCalled()
    expect(handle).not.toHaveBeenCalled()
    expect(touched).toEqual([])
    // only chat.reply ran: no other capability was routed to, gated or started
    const acts = ev.flatMap((e) => (e.t === 'activity' ? [e.ev as TurnEvent & { capability?: string; stepId?: string }] : []))
    expect(acts.filter((a) => a.capability).map((a) => a.capability)).toEqual(['chat.reply', 'chat.reply'])
    expect(acts.filter((a) => a.t === 'step.started').map((a) => a.stepId)).toEqual(['chat.reply'])
    expect(acts.some((a) => (a as { stage?: string }).stage === 'context')).toBe(false)
    expect(loaded.turn).toBe(0)
    expect(loaded.execs).toBe(0)
  })

  it('a conversational message still answers fast when the model router fails (null), instead of loading the workspace', async () => {
    const handle = vi.fn()
    const ev = await collect(turnEvents(ctx(), text('What should I call a newsletter about sales?'), { classify: async () => null, handle: handle as never, execs: execs() }))
    expect(ev.find((e) => e.t === 'route')).toMatchObject({ intent: 'CHAT' })
    expect(handle).not.toHaveBeenCalled()
    expect(touched).toEqual([])
  })

  it('an ambiguous build request still routes to MUTATE / FULL through the full path, with its gates', async () => {
    const result = { output: { ok: true }, turnId: 't', traceId: 'x', kind: 'build', capability: 'studio.propose', replayed: false }
    for (const [classify, want] of [[async () => 'MUTATE' as const, 'MUTATE'], [async () => null, 'FULL']] as const) {
      const handle = vi.fn(async () => result as never)
      const ev = await collect(turnEvents(ctx(), text('track the phone of every contact'), { classify, handle: handle as never, execs: execs() }))
      expect(ev.find((e) => e.t === 'route')).toMatchObject({ intent: want })
      expect(handle).toHaveBeenCalledTimes(1)
      expect(ev.at(-1)).toMatchObject({ t: 'result', data: { turn: { capability: 'studio.propose' } } })
    }
  })

  it('the full path needs the endpoint to hand it handleTurn: without it a write request fails cleanly, never as CHAT', async () => {
    const ev = await collect(turnEvents(ctx(), text('add a field phone to contacts'), { classify: async () => 'MUTATE', execs: execs() }))
    expect(ev.find((e) => e.t === 'route')).toMatchObject({ intent: 'MUTATE' })
    expect(ev.at(-1)).toMatchObject({ t: 'error', code: 'not_configured' })
    expect(loaded.turn).toBe(0)
  })

  it('(detector check) importing the execution binding is recorded, so the zero counts above are meaningful', async () => {
    await import('#/server/genius/turn')
    expect(loaded.turn).toBe(1)
  })

  it('a data question under Discuss Only is not answered blind by CHAT: the router decides, READ takes the full path', async () => {
    const handle = vi.fn(async () => ({ output: { ok: true }, turnId: 't', traceId: 'x', kind: 'read', capability: 'studio.propose', replayed: false }) as never)
    const classify = vi.fn(async () => 'READ' as const)
    const ev = await collect(turnEvents(ctx(), text('how many deals do I have?', { discussOnly: true }), { classify, handle: handle as never, execs: execs() }))
    expect(classify).toHaveBeenCalledTimes(1)
    expect(ev.find((e) => e.t === 'route')).toMatchObject({ intent: 'READ' })
    expect(handle).toHaveBeenCalledTimes(1)
  })
})
