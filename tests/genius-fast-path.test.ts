import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { classifyIntent, CHAT_SYSTEM, ROUTER_SYSTEM, routerPrompt, sseDeltas, streamChat, thinkingFor } from '#/server/ai/fast'
import { turnEvents, type StreamEvent } from '#/server/genius/fastPath'

const ai = { apiKey: 'k', model: 'gemini-3-flash-preview' }
const enc = new TextEncoder()
const sse = (...texts: (string | { thought: string })[]) => new Response(new ReadableStream<Uint8Array>({ start(c) { for (const t of texts) c.enqueue(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [typeof t === 'string' ? { text: t } : { text: t.thought, thought: true }] } }] })}\n\n`)); c.close() } }))
const enumReply = (word: string, status = 200) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: word }] } }] }), { status })
const never = (signal?: AbortSignal) => new Promise<Response>((_, rej) => signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))))
const collect = async (g: AsyncGenerator<StreamEvent>) => { const out: (StreamEvent & { at: number })[] = []; const t0 = Date.now(); for await (const e of g) out.push({ ...e, at: Date.now() - t0 }); return out }
afterEach(() => vi.unstubAllGlobals())

describe('the router: one enum, no thinking, tiny prompt', () => {
  it('sends a minimal, tool-free, zero-hydration request with a strict output budget', async () => {
    const f = vi.fn(async () => enumReply('CHAT'))
    expect(await classifyIntent(ai, { message: 'hello there', recent: ['user: a', 'assistant: b', 'user: c'] }, { fetch: f as never })).toBe('CHAT')
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(init.body as string)
    expect(url).toContain(':generateContent')
    expect(body.tools).toBeUndefined() // no tools, no functions
    expect(body.generationConfig).toMatchObject({ temperature: 0, candidateCount: 1, responseMimeType: 'text/x.enum', thinkingConfig: { thinkingLevel: 'minimal' } })
    expect(body.generationConfig.maxOutputTokens).toBeLessThanOrEqual(8)
    expect(body.generationConfig.responseSchema).toEqual({ type: 'STRING', enum: ['CHAT', 'READ', 'MUTATE'] })
    expect(body.systemInstruction.parts[0].text.length).toBeLessThan(700)
    expect(JSON.stringify(body)).not.toMatch(/workspace_id|snapshot|modules/i)
    expect(routerPrompt({ message: 'x', recent: ['1', '2', '3', '4'] })).not.toContain('1\n') // only the last two lines of history go along
    expect(ROUTER_SYSTEM.length).toBeLessThan(700)
  })
  it('uses the right zero-thinking switch per model family', () => {
    expect(thinkingFor('gemini-2.5-flash')).toEqual({ thinkingBudget: 0 })
    expect(thinkingFor('gemini-3.1-flash-lite')).toEqual({ thinkingLevel: 'minimal' })
  })
  it('answers null (take the full path) on a wrong word, an error, or a timeout, and never hangs', async () => {
    expect(await classifyIntent(ai, { message: 'x' }, { fetch: (async () => enumReply('MAYBE')) as never })).toBeNull()
    expect(await classifyIntent(ai, { message: 'x' }, { fetch: (async () => enumReply('CHAT', 500)) as never })).toBeNull()
    const t0 = Date.now()
    expect(await classifyIntent(ai, { message: 'x' }, { fetch: ((_u: string, i: RequestInit) => never(i.signal as AbortSignal)) as never, timeoutMs: 40 })).toBeNull()
    expect(Date.now() - t0).toBeLessThan(400)
  })
  it('asks once more without the thinking hint if the model rejects it', async () => {
    const f = vi.fn(async (_u: string, i: RequestInit) => (JSON.parse(i.body as string).generationConfig.thinkingConfig ? enumReply('', 400) : enumReply('READ')))
    expect(await classifyIntent(ai, { message: 'how many deals' }, { fetch: f as never })).toBe('READ')
    expect(f).toHaveBeenCalledTimes(2)
  })
})

describe('streamed chat', () => {
  it('passes text through as it arrives, skips thought parts, and sends no tools', async () => {
    const f = vi.fn(async () => sse({ thought: 'thinking...' }, 'Hel', 'lo ', 'there'))
    const got: string[] = []
    const r = await streamChat(ai, { message: 'hi', history: ['user: earlier', 'assistant: reply'] }, (d) => got.push(d), { fetch: f as never })
    expect(got).toEqual(['Hel', 'lo ', 'there'])
    expect(r.text).toBe('Hello there')
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(init.body as string)
    expect(url).toContain('streamGenerateContent?alt=sse')
    expect(body.tools).toBeUndefined()
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'minimal' })
    expect(body.systemInstruction.parts[0].text).toBe(CHAT_SYSTEM)
    expect(body.contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user'])
  })
  it('abandons a model that sends nothing within the first-token budget and uses the next, before any text is shown', async () => {
    const f = vi.fn((u: string, i: RequestInit) => (u.includes('slow-model') ? never(i.signal as AbortSignal) : Promise.resolve(sse('ok'))))
    const got: string[] = []
    const t0 = Date.now()
    const r = await streamChat(ai, { message: 'hi' }, (d) => got.push(d), { fetch: f as never, models: ['slow-model', 'fast-model'], firstTokenMs: 40 })
    expect(r).toMatchObject({ text: 'ok', model: 'fast-model' })
    expect(Date.now() - t0).toBeLessThan(500)
    expect(got).toEqual(['ok'])
  })
  it('keeps what already arrived when the stream breaks mid-answer, and never restarts a reply the person is reading', async () => {
    let pulls = 0
    const broken = new Response(new ReadableStream<Uint8Array>({ pull(c) { if (!pulls++) c.enqueue(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Half' }] } }] })}\n\n`)); else c.error(new Error('reset')) } }))
    const f = vi.fn(async () => broken)
    const got: string[] = []
    // what arrived was handed on; the answer itself is reported as cut off, not as finished
    await expect(streamChat(ai, { message: 'hi' }, (d) => got.push(d), { fetch: f as never, models: ['a', 'b'] })).rejects.toMatchObject({ code: 'ai_interrupted' })
    expect(got).toEqual(['Half'])
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('parses events split across chunks', async () => {
    const line = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'whole' }] } }] })}\n`
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(line.slice(0, 20))); c.enqueue(enc.encode(`${line.slice(20)}\n`)); c.close() } })
    const out: string[] = []
    for await (const d of sseDeltas(body)) out.push(d)
    expect(out).toEqual(['whole'])
  })
})

describe('intent-driven lazy hydration', () => {
  /** a context whose repository fails the test the moment anything reads the workspace */
  const hydrated: string[] = []
  const repo = new Proxy({}, { get: (_t, name) => () => { hydrated.push(String(name)); throw new Error(`workspace was read: ${String(name)}`) } })
  const ctx = (extra: object = {}) => ({ userId: 'u1', repo, config: { ai, supabaseUrl: 'https://x', anonKey: 'a', ...extra } }) as never
  const text = (extra: object = {}) => ({ surface: 'studio' as const, workspaceId: 'ws1', stream: true, input: { type: 'text' as const, text: 'hello, how are you?', ...extra } })

  it('routes a grounded provider-only email follow-up to the full path, not tool-less chat',async()=>{
    const classify=vi.fn(async()=> 'CHAT' as const)
    const handle=vi.fn(async()=>({output:{response:'What email should I send?'},turnId:'t',traceId:'d',kind:'compound',capability:'crm.ask',replayed:false}))
    const history=['user: Send email to first@acme.org','assistant: I could not find a connected-app tool that can do that. Nothing was changed.']
    const ev=await collect(turnEvents(ctx(),text({text:'Gmail',history}),{classify,handle:handle as never}))
    expect(classify).not.toHaveBeenCalled()
    expect(handle).toHaveBeenCalledTimes(1)
    expect(ev).toContainEqual(expect.objectContaining({t:'route',intent:'FULL'}))
  })
  it('a structured recurring rule always uses the full approval-aware path without asking a classifier', async () => {
    const classify = vi.fn(async () => 'CHAT' as const)
    const handle = vi.fn(async () => ({ output: {ok:true}, turnId:'t', traceId:'x',kind:'automate',capability:'crm.ask',replayed:false }) as never)
    for(const message of ['sales rule: {}','simulate sales rule: {}']){
      const ev=await collect(turnEvents(ctx(),text({text:message}),{classify,handle:handle as never}))
      expect(ev[0]).toMatchObject({t:'route',intent:'FULL'})
      expect(ev.at(-1)?.t).toBe('result')
    }
    expect(classify).not.toHaveBeenCalled()
    expect(handle).toHaveBeenCalledTimes(2)
  })

  it('CHAT: routes first, then streams with ZERO workspace access; first token well under 500 ms', async () => {
    hydrated.length = 0
    vi.stubGlobal('fetch', vi.fn(async () => { await new Promise((r) => setTimeout(r, 25)); return sse('Hi', ' there!') }))
    const execs = new ExecutionManager({ store: new MemoryExecs() })
    const ev = await collect(turnEvents(ctx(), text(), { classify: async () => { await new Promise((r) => setTimeout(r, 30)); return 'CHAT' }, execs }))
    const main = ev.filter((e) => e.t !== 'activity')
    expect(main.map((e) => e.t)).toEqual(['route', 'delta', 'delta', 'done'])
    expect(main[0]).toMatchObject({ t: 'route', intent: 'CHAT' })
    const firstDelta = ev.find((e) => e.t === 'delta')!
    expect(firstDelta.at).toBeLessThan(500)
    expect(hydrated).toEqual([]) // no membership lookup, no schema snapshot, no tools
    expect((ev.at(-1) as unknown as { data: { response: string; turn: { capability: string } } }).data).toMatchObject({ response: 'Hi there!', route: 'conversation', turn: { capability: 'chat.reply' } })
  })
  it('discuss-only chat takes the same lane (it needs no workspace either)', async () => {
    hydrated.length = 0
    vi.stubGlobal('fetch', vi.fn(async () => sse('Sure.')))
    const ev = await collect(turnEvents(ctx(), text({ discussOnly: true }), { classify: async () => 'CHAT', execs: new ExecutionManager({ store: new MemoryExecs() }) }))
    expect(ev.at(-1)).toMatchObject({ t: 'done' })
    expect(hydrated).toEqual([])
  })
  it('the journal is written AFTER the last token and never delays the answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse('ok')))
    const store = new MemoryExecs()
    const slow = Object.assign(Object.create(Object.getPrototypeOf(store)), store, { begin: async (i: never) => { await new Promise((r) => setTimeout(r, 150)); return store.begin(i) } })
    const t0 = Date.now(); let doneAt = 0
    for await (const e of turnEvents(ctx(), text(), { classify: async () => 'CHAT', execs: new ExecutionManager({ store: slow }) })) if (e.t === 'done') doneAt = Date.now() - t0
    expect(doneAt).toBeLessThan(100) // the 150 ms journal write came after
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150)
    expect([...store.rows.values()][0]).toMatchObject({ kind: 'turn', state: 'succeeded' })
  })
  it('READ and MUTATE take the full path (and only then is the workspace touched), with heartbeats while it works', async () => {
    for (const intent of ['READ', 'MUTATE'] as const) {
      const handle = vi.fn(async () => { await new Promise((r) => setTimeout(r, 40)); return { output: { route: 'write', ok: true }, turnId: 't1', traceId: 'x', kind: 'build', capability: 'studio.propose', replayed: false } as never })
      const ev = await collect(turnEvents(ctx(), text({ text: 'track the phone of every contact' }), { classify: async () => intent, handle: handle as never, heartbeatMs: 10 }))
      expect(ev.find((e) => e.t === 'route')).toMatchObject({ t: 'route', intent })
      expect(ev.some((e) => e.t === 'hb')).toBe(true)
      expect(ev.at(-1)).toMatchObject({ t: 'result', data: { route: 'write', turn: { id: 't1' } } })
      expect(handle).toHaveBeenCalledTimes(1)
    }
  })
  it('a router that cannot answer (null) or an AI that is not configured sends anything that is not plain conversation to the full path', async () => {
    const handle = vi.fn(async () => ({ output: { ok: true }, turnId: 't', traceId: 'x', kind: 'read', capability: 'studio.propose', replayed: false }) as never)
    const classify = vi.fn(async () => null)
    const build = { text: 'track the phone of every contact' }
    const a = await collect(turnEvents(ctx(), text(build), { classify, handle: handle as never }))
    expect(classify).toHaveBeenCalledTimes(1)
    expect(a.find((e) => e.t === 'route')).toMatchObject({ t: 'route', intent: 'FULL' })
    const noAi = vi.fn(async () => 'CHAT' as const)
    const b = await collect(turnEvents(ctx({ ai: { apiKey: '', model: '' } }), text(build), { classify: noAi, handle: handle as never }))
    expect(noAi).not.toHaveBeenCalled()
    expect(b[0]).toMatchObject({ intent: 'FULL' }) // no classify stage either: nothing was asked
    expect(handle).toHaveBeenCalledTimes(2)
  })
  it('a CRM to build goes to the builder by rule (no classifier call)', async () => {
    const handle = vi.fn(async () => ({ output: { ok: true }, turnId: 't', traceId: 'x', kind: 'build', capability: 'studio.propose', replayed: false }) as never)
    const classify = vi.fn(async () => 'CHAT' as const)
    const ev = await collect(turnEvents(ctx(), text({ text: 'I need a CRM for my agency' }), { classify, handle: handle as never }))
    expect(ev.find((e) => e.t === 'route')).toMatchObject({ intent: 'MUTATE' })
    expect(classify).not.toHaveBeenCalled()
  })
  it('a capability addressed by name (approve, decide...) has nothing to route and goes straight to the full path', async () => {
    const handle = vi.fn(async () => ({ output: { ok: true }, turnId: 't', traceId: 'x', kind: 'schema_change', capability: 'studio.status', replayed: false }) as never)
    const classify = vi.fn(async () => 'CHAT' as const)
    const ev = await collect(turnEvents(ctx(), { surface: 'studio', workspaceId: 'ws1', stream: true, input: { type: 'capability', capability: 'studio.status', args: { runId: 'r' } } }, { classify, handle: handle as never }))
    expect(classify).not.toHaveBeenCalled()
    expect(ev.at(-1)).toMatchObject({ t: 'result' })
  })
  it('failures arrive as an error event the client can show, never as a hung stream', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    const chatFail = await collect(turnEvents(ctx(), text(), { classify: async () => 'CHAT', execs: new ExecutionManager({ store: new MemoryExecs() }) }))
    expect(chatFail.at(-1)).toMatchObject({ t: 'error' })
    const handle = vi.fn(async () => { throw Object.assign(new Error('x'), { status: 403 }) })
    const full = await collect(turnEvents(ctx(), text(), { classify: async () => 'MUTATE', handle: handle as never }))
    expect(full.at(-1)).toMatchObject({ t: 'error' })
  })
})
