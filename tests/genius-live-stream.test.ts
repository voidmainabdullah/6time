import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { newRequestId, turnStream, type StreamHandlers } from '#/genius/service/turnClient'
import { applyActivity, applyFailure, applyFirstToken, applyResult, applyRetry, applyRoute, startTurn, workStep } from '#/genius/service/turnActivity'
import { serverPathUnavailable } from '#/genius/service/serverExec'
import { ACTIVITY_TYPES, parseActivity, toActivity, type ActivityEvent, type TurnEvent } from '#/genius/turn/contracts'
import { ApiFailure, classifyFailure } from '#/lib/api'
import { ApiError, setupRequired } from '#/server/http'
import { failure, forgetChatReplies, turnEvents, type StreamEvent } from '#/server/genius/fastPath'

const enc = new TextEncoder()
const line = (e: object | string) => (typeof e === 'string' ? e : `${JSON.stringify(e)}\n`)
/** a whole response body, sent and closed */
const body = (...events: (object | string)[]) => new Response(new ReadableStream<Uint8Array>({ start(c) { for (const e of events) c.enqueue(enc.encode(line(e))); c.close() } }))
/** a body that delivers these events, then the connection resets */
const broken = (...events: (object | string)[]) => { let i = 0; return new Response(new ReadableStream<Uint8Array>({ pull(c) { if (i < events.length) c.enqueue(enc.encode(line(events[i++]))); else c.error(new TypeError('network reset')) } })) }
const noSleep = async () => {}
const stream = (transport: (b: unknown, s: AbortSignal) => Promise<Response>, o: { requestId?: string; idleMs?: number; signal?: AbortSignal; retries?: number } = {}, on: StreamHandlers = {}) =>
  turnStream('studio', 'ws1', 'hello', { transport, sleep: noSleep, ...o }, on)
const fail = async (p: Promise<unknown>) => { try { await p } catch (e) { return e } throw new Error('expected a failure') }

describe('stream transport: a turn only succeeds on its terminal event', () => {
  it('a body that ends without done/result/error is an incomplete failure, never a silent success', async () => {
    const transport = vi.fn(async () => body({ t: 'route', intent: 'CHAT', ms: 3 }, { t: 'delta', text: 'Half an ans' }))
    const e = await fail(stream(transport)) as ApiFailure
    expect(e).toBeInstanceOf(ApiFailure)
    expect(e.code).toBe('stream_truncated')
    expect(e.data.partial).toBe(true)
    expect(classifyFailure(e)).toMatchObject({ kind: 'interrupted', retryable: true })
    expect(transport).toHaveBeenCalledTimes(1) // text was on screen: never re-sent automatically
  })
  it('a read that throws mid-stream is the same incomplete failure', async () => {
    const e = await fail(stream(async () => broken({ t: 'route', intent: 'CHAT', ms: 1 }, { t: 'delta', text: 'Hel' }))) as ApiFailure
    expect(e.code).toBe('stream_truncated')
    expect(e.data.partial).toBe(true)
  })
  it('a terminal event completes it, even if the connection resets right after', async () => {
    const r = await stream(async () => broken({ t: 'route', intent: 'CHAT', ms: 1 }, { t: 'delta', text: 'Hi' }, { t: 'done', data: { response: 'Hi' } }))
    expect(r).toMatchObject({ intent: 'CHAT', text: 'Hi', data: { response: 'Hi' }, attempts: 1 })
  })
  it('an error after partial output surfaces as the server error (not swallowed), with the text kept and no automatic re-send', async () => {
    const deltas: string[] = []
    const transport = vi.fn(async () => body({ t: 'route', intent: 'CHAT', ms: 1 }, { t: 'delta', text: 'Part' }, { t: 'error', status: 502, code: 'ai_provider_error', message: 'The AI model could not answer right now.', retryable: true, traceId: 'trace_abc' }))
    const e = await fail(stream(transport, {}, { onDelta: (d) => deltas.push(d) })) as ApiFailure
    expect(deltas).toEqual(['Part'])
    expect(e).toMatchObject({ status: 502, code: 'ai_provider_error' })
    expect(e.data).toMatchObject({ partial: true, traceId: 'trace_abc', serverEvent: true })
    expect(transport).toHaveBeenCalledTimes(1)
  })
  it('heartbeats are reported and keep a slow turn alive; a silent stream is dropped as stalled', async () => {
    let beats = 0
    const slow = () => { let n = 0; return new Response(new ReadableStream<Uint8Array>({ async pull(c) { await new Promise((r) => setTimeout(r, 15)); if (n++ < 5) c.enqueue(enc.encode(line({ t: 'hb' }))); else { c.enqueue(enc.encode(line({ t: 'result', data: { ok: true } }))); c.close() } } })) }
    const r = await stream(async () => slow(), { idleMs: 60 }, { onHeartbeat: () => beats++ })
    expect(beats).toBe(5)
    expect(r.data).toEqual({ ok: true })
    const silent = vi.fn(async (_b: unknown, signal: AbortSignal) => new Response(new ReadableStream<Uint8Array>({ start(c) { signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) } })))
    const e = await fail(stream(silent, { idleMs: 30, retries: 0 })) as ApiFailure
    expect(e.code).toBe('stream_stalled')
    expect(classifyFailure(e).kind).toBe('interrupted')
  })
  it('measures route and first-token latency, and reports real activity events only', async () => {
    const acts: ActivityEvent[] = []
    const r = await stream(async () => body(
      { t: 'activity', ev: { t: 'stage', ms: 1, stage: 'classify', status: 'running' } },
      { t: 'route', intent: 'CHAT', ms: 5 },
      { t: 'activity', ev: { t: 'gate.allowed', ms: 6, capability: 'chat.reply', effect: 'read', rule: 'read', approval: 'none' } },
      { t: 'activity', ev: { t: 'made.up', ms: 7 } },
      { t: 'activity', ev: { t: 'step.started' } },
      'not json\n',
      { t: 'delta', text: 'Hi' }, { t: 'done', data: {} },
    ), {}, { onActivity: (a) => acts.push(a) })
    expect(acts.map((a) => a.t)).toEqual(['stage', 'gate.allowed'])
    expect(r.ms.route).not.toBeNull()
    expect(r.ms.firstToken).not.toBeNull()
    expect(r.ms.total).toBeGreaterThanOrEqual(r.ms.firstToken!)
  })
  it('a dropped connection before anything was shown is retried with the SAME request id, and the trace id is kept', async () => {
    const bodies: { requestId: string; traceparent: string }[] = []
    const retries: number[] = []
    let n = 0
    const transport = vi.fn(async (b: unknown) => {
      bodies.push(b as never)
      if (n++ === 0) throw new ApiFailure(0, 'network', 'Could not reach the server.')
      if (n === 2) return body({ t: 'route', intent: 'READ', ms: 1 }) // cut off before any answer
      return body({ t: 'route', intent: 'READ', ms: 1 }, { t: 'result', data: { response: 'You have 3 leads.' } })
    })
    const r = await stream(transport, { requestId: 'req_same_one_1' }, { onRetry: (a) => retries.push(a) })
    expect(r).toMatchObject({ data: { response: 'You have 3 leads.' }, attempts: 3, requestId: 'req_same_one_1' })
    expect(new Set(bodies.map((b) => b.requestId))).toEqual(new Set(['req_same_one_1']))
    expect(new Set(bodies.map((b) => b.traceparent.split('-')[1])).size).toBe(1)
    expect(retries).toEqual([2, 3])
  })
  it('never auto-retries 401, 403, validation, setup or a server-reported error', async () => {
    for (const f of [new ApiFailure(401, 'unauthorized', 'x'), new ApiFailure(403, 'forbidden', 'x'), new ApiFailure(422, 'validation_failed', 'x'), new ApiFailure(503, 'setup_required', 'x'), new ApiFailure(429, 'rate_limited', 'x')]) {
      const transport = vi.fn(async () => { throw f })
      expect(await fail(stream(transport))).toBe(f)
      expect(transport).toHaveBeenCalledTimes(1)
    }
    const serverSaid = vi.fn(async () => body({ t: 'error', status: 503, code: 'auth_unavailable', message: 'x', retryable: true }))
    await fail(stream(serverSaid))
    expect(serverSaid).toHaveBeenCalledTimes(1)
  })
  it('gives up after the retry budget and the failure carries the request id', async () => {
    const transport = vi.fn(async () => { throw new ApiFailure(503, 'error', 'busy') })
    const e = await fail(stream(transport, { requestId: 'req_budget_01' })) as ApiFailure
    expect(transport).toHaveBeenCalledTimes(3)
    expect(classifyFailure(e)).toMatchObject({ kind: 'transient', requestId: 'req_budget_01' })
  })
  it('Stop aborts the stream as an AbortError (not a failure to retry)', async () => {
    const ctl = new AbortController()
    const transport = vi.fn(async (_b: unknown, signal: AbortSignal) => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(line({ t: 'route', intent: 'CHAT', ms: 1 }))); signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) } })))
    const p = stream(transport, { signal: ctl.signal }, { onRoute: () => ctl.abort() })
    const e = await fail(p) as DOMException
    expect(e.name).toBe('AbortError')
    expect(transport).toHaveBeenCalledTimes(1)
  })
  it('one request id per logical request; a new send gets a new one', () => {
    const a = newRequestId(), b = newRequestId()
    expect(a).not.toBe(b)
    expect(a).toMatch(/^req_[0-9a-f]{24}$/)
  })
})

describe('activity event contract', () => {
  it('covers exactly the agreed runTurn event types, plus server stages', () => {
    expect([...ACTIVITY_TYPES].sort()).toEqual(['intent.understood', 'task.progress', 'approval.required', 'gate.allowed', 'gate.denied', 'step.compensated', 'step.failed', 'step.started', 'step.verified', 'turn.admitted', 'turn.done', 'turn.error', 'turn.routed'].sort())
  })
  it('projects runTurn events safely: a failure carries no error text, an unknown field never travels', () => {
    const failed = toActivity({ t: 'step.failed', stepId: 'crm.ask', detail: { error: 'connect ECONNREFUSED db.internal:5432 password=hunter2' } }, 10)
    expect(failed).toEqual({ t: 'step.failed', ms: 10, stepId: 'crm.ask', verification: false })
    expect(JSON.stringify(failed)).not.toMatch(/ECONN|hunter2/)
    expect(toActivity({ t: 'step.failed', stepId: 'studio.saveDraft', detail: { verify: 'The draft was not stored.' } }, 1)).toMatchObject({ verification: true })
    expect(toActivity({ t: 'step.replayed', stepId: 'x' }, 1)).toBeNull()
    expect(parseActivity({ t: 'turn.done', ms: 1, turnId: 't1', secret: 'sk-live' })).toEqual({ t: 'turn.done', ms: 1, turnId: 't1' })
    expect(parseActivity({ t: 'gate.denied', ms: 1, capability: 'x', rule: 'r', reason: 'y'.repeat(500) })).toBeNull()
    expect(parseActivity({ t: 'stage', ms: 1, stage: 'think', status: 'running' })).toBeNull()
    expect(parseActivity(null)).toBeNull()
  })
  it('every runTurn event kind round-trips through the wire schema', () => {
    const all: TurnEvent[] = [
      {t:'intent.understood',mode:'once',goals:['search','dashboard']},{t:'task.progress',taskId:'one',label:'search',status:'running'},
      { t: 'turn.admitted', turnId: 't' }, { t: 'turn.routed', kind: 'build', capability: 'studio.propose' }, { t: 'gate.allowed', capability: 'c', effect: 'write', rule: 'r', approval: 'planHash' },
      { t: 'gate.denied', capability: 'c', rule: 'r', reason: 'no' }, { t: 'step.started', stepId: 's' }, { t: 'step.verified', stepId: 's' }, { t: 'step.failed', stepId: 's' },
      { t: 'step.compensated', stepId: 's' }, { t: 'approval.required', planId: 'p', effects: ['write'] }, { t: 'turn.done', turnId: 't' }, { t: 'turn.error', turnId: 't' },
    ]
    for (const e of all) expect(parseActivity(JSON.parse(JSON.stringify(toActivity(e, 5))))).not.toBeNull()
  })
})

describe('server stream: real runTurn events, one terminal event, safe failures', () => {
  const hydrated: string[] = []
  const repo = new Proxy({}, { get: (_t, name) => () => { hydrated.push(String(name)); throw new Error(`workspace was read: ${String(name)}`) } })
  const ai = { apiKey: 'k', model: 'gemini-3-flash-preview' }
  const ctx = () => ({ userId: 'u-live', repo, config: { ai, supabaseUrl: 'https://x', anonKey: 'a' } }) as never
  const text = (t: string, extra: object = {}) => ({ surface: 'studio' as const, workspaceId: 'ws1', stream: true, input: { type: 'text' as const, text: t }, ...extra })
  const sse = (...texts: string[]) => new Response(new ReadableStream<Uint8Array>({ start(c) { for (const t of texts) c.enqueue(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\n\n`)); c.close() } }))
  const collect = async (g: AsyncGenerator<StreamEvent>) => { const out: StreamEvent[] = []; for await (const e of g) out.push(e); return out }
  const acts = (ev: StreamEvent[]) => ev.flatMap((e) => (e.t === 'activity' ? [e.ev] : []))
  const terminal = (ev: StreamEvent[]) => ev.filter((e) => e.t === 'done' || e.t === 'result' || e.t === 'error')
  const execs = () => new ExecutionManager({ store: new MemoryExecs() })
  beforeEach(() => { hydrated.length = 0; forgetChatReplies() })
  afterEach(() => vi.unstubAllGlobals())

  it('greeting: classify stage (rules, no model call), then the gate and the reply step from runTurn itself, then exactly one done', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse('Hi', '!')))
    const classify = vi.fn(async () => 'CHAT' as const)
    const ev = await collect(turnEvents(ctx(), text('hello'), { classify, execs: execs() }))
    expect(classify).not.toHaveBeenCalled()
    expect(acts(ev).map((a) => a.t)).toEqual(['stage', 'turn.admitted', 'turn.routed', 'gate.allowed', 'step.started', 'intent.understood', 'turn.done'])
    expect(acts(ev)[0]).toMatchObject({ stage: 'classify', status: 'done', detail: 'CHAT (rules)' })
    expect(acts(ev).find((a) => a.t === 'step.started')).toMatchObject({ stepId: 'chat.reply' })
    expect(ev.findIndex((e) => e.t === 'route')).toBeLessThan(ev.findIndex((e) => e.t === 'delta'))
    expect(terminal(ev)).toEqual([expect.objectContaining({ t: 'done' })])
    expect(hydrated).toEqual([])
  })
  it('READ / MUTATE: the context stage and runTurn events from the full path stream as they happen, before the result', async () => {
    const handle = vi.fn(async (_c: unknown, _e: unknown, o: { onStage?: (s: never) => void; onEvent?: (e: TurnEvent) => void }) => {
      o.onStage?.({ stage: 'context', status: 'running' } as never)
      o.onStage?.({ stage: 'context', status: 'done', detail: '4 modules' } as never)
      o.onEvent?.({ t: 'turn.admitted', turnId: 't9' }); o.onEvent?.({ t: 'turn.routed', kind: 'build', capability: 'studio.propose' })
      o.onEvent?.({ t: 'gate.allowed', capability: 'studio.propose', effect: 'read', rule: 'read', approval: 'none' }); o.onEvent?.({ t: 'step.started', stepId: 'studio.propose' })
      await new Promise((r) => setTimeout(r, 30))
      o.onEvent?.({ t: 'approval.required', planId: 'p1', effects: ['write'] }); o.onEvent?.({ t: 'turn.done', turnId: 't9' })
      return { output: { route: 'write', lifecycle: 'awaiting_approval' }, turnId: 't9', traceId: 'x', kind: 'build', capability: 'studio.propose', replayed: false } as never
    })
    const seen: { t: string; at: number }[] = []
    const t0 = Date.now()
    for await (const e of turnEvents(ctx(), text('add a relationship between deals and contacts'), { classify: async () => 'MUTATE', handle: handle as never, heartbeatMs: 10 })) seen.push({ t: e.t === 'activity' ? e.ev.t : e.t, at: Date.now() - t0 })
    expect(seen.map((s) => s.t)).toEqual(expect.arrayContaining(['stage', 'route', 'turn.admitted', 'gate.allowed', 'step.started', 'hb', 'approval.required', 'turn.done', 'result']))
    // the work was visible while it ran, not only when it finished
    expect(seen.find((s) => s.t === 'step.started')!.at).toBeLessThan(seen.find((s) => s.t === 'result')!.at - 15)
    expect(seen.at(-1)!.t).toBe('result')
  })
  it('Gemini failures become a retryable provider or timeout error with no internals', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{"message":"API key sk-123 quota"}}', { status: 500 })))
    const a = await collect(turnEvents(ctx(), text('tell me a joke'), { classify: async () => 'CHAT', execs: execs() }))
    expect(terminal(a)).toEqual([expect.objectContaining({ t: 'error', status: 502, code: 'ai_provider_error', retryable: true })])
    expect(JSON.stringify(a)).not.toMatch(/sk-123|model 500/)
    expect(acts(a).map((x) => x.t)).toContain('step.failed')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('The operation was aborted.', 'AbortError') }))
    const b = await collect(turnEvents(ctx(), text('tell me another'), { classify: async () => 'CHAT', execs: execs() }))
    expect(terminal(b)).toEqual([expect.objectContaining({ t: 'error', status: 504, code: 'ai_timeout', retryable: true })])
  })
  it('a Supabase outage on the full path is a database error the person can retry; missing setup is not retryable', async () => {
    const down = vi.fn(async () => { throw new ApiError(500, 'db_error', 'The database request failed. Please try again.', { details: {} }) })
    const ev = await collect(turnEvents(ctx(), text('show my latest leads'), { classify: async () => 'READ', handle: down as never }))
    expect(terminal(ev)).toEqual([expect.objectContaining({ t: 'error', code: 'db_error', retryable: true })])
    expect(failure(setupRequired(['GEMINI_API_KEY']))).toMatchObject({ status: 503, code: 'setup_required', retryable: false })
    expect(failure(new Error('weird internal thing at /srv/app.js:12'))).toEqual({ t: 'error', status: 500, code: 'internal_error', message: 'I hit an internal problem before a plan was ready. Nothing new was changed. Try again; if it keeps happening, send the details below to support.', retryable: true, traceId: undefined })
  })
  it('the same request id again replays the finished reply (one model call); a new id calls the model again', async () => {
    const f = vi.fn(async () => sse('An idea: ', 'run a webinar.'))
    vi.stubGlobal('fetch', f)
    const env = text('I have an idea for my agency', { requestId: 'req_idea_000001' })
    const first = await collect(turnEvents(ctx(), env, { classify: async () => 'CHAT', execs: execs() }))
    const again = await collect(turnEvents(ctx(), env, { classify: async () => 'CHAT', execs: execs() }))
    expect(f).toHaveBeenCalledTimes(1)
    expect(again.filter((e) => e.t === 'delta').map((e) => (e as { text: string }).text).join('')).toBe('An idea: run a webinar.')
    expect(terminal(again)[0]).toMatchObject({ t: 'done', data: { turn: { replayed: true } } })
    expect(terminal(first)[0]).toMatchObject({ t: 'done', data: { turn: { replayed: false } } })
    await collect(turnEvents(ctx(), text('I have an idea for my agency', { requestId: 'req_idea_000002' }), { classify: async () => 'CHAT', execs: execs() }))
    expect(f).toHaveBeenCalledTimes(2)
  })
  it('two copies of one request in flight share one model call', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const f = vi.fn(async () => { await gate; return sse('ok') })
    vi.stubGlobal('fetch', f)
    const env = text('hi', { requestId: 'req_dup_000001' })
    const a = collect(turnEvents(ctx(), env, { classify: async () => 'CHAT', execs: execs() }))
    await new Promise((r) => setTimeout(r, 10))
    const b = collect(turnEvents(ctx(), env, { classify: async () => 'CHAT', execs: execs() }))
    await new Promise((r) => setTimeout(r, 10)); release()
    const [x, y] = await Promise.all([a, b])
    expect(f).toHaveBeenCalledTimes(1)
    expect(terminal(x)[0].t).toBe('done'); expect(terminal(y)[0].t).toBe('done')
  })
})

describe('live activity rail: only what really happened', () => {
  const T = 1_000_000
  it('starts with the request alone, and the first server word ends the wait', () => {
    const t = startTurn(T)
    expect(t.steps.map((s) => [s.id, s.status])).toEqual([['intake', 'running']])
    const r = applyRoute(applyActivity(t, { t: 'stage', ms: 1, stage: 'classify', status: 'running' }, T + 50), 'CHAT', T + 300)
    expect(r.steps.map((s) => [s.id, s.status, s.ms])).toEqual([['intake', 'done', 50], ['classify', 'done', 250]])
    expect(r.steps[1].detail).toBe('conversation')
  })
  it('greeting: gate, reply with first-token latency, done', () => {
    let t = startTurn(T)
    for (const [ev, at] of [[{ t: 'turn.admitted', ms: 1, turnId: 'x' }, 10], [{ t: 'turn.routed', ms: 1, kind: 'converse', capability: 'chat.reply' }, 11], [{ t: 'gate.allowed', ms: 1, capability: 'chat.reply', effect: 'read', rule: 'read', approval: 'none' }, 12], [{ t: 'step.started', ms: 1, stepId: 'chat.reply' }, 13]] as const) t = applyActivity(t, ev as ActivityEvent, T + at)
    t = applyFirstToken(t, 420)
    t = applyActivity(t, { t: 'turn.done', ms: 1, turnId: 'x' }, T + 900)
    expect(t.steps.map((s) => [s.id, s.status])).toEqual([['intake', 'done'], ['gate', 'done'], ['respond', 'done']])
    expect(t.steps[2]).toMatchObject({ label: 'Writing the reply', agent: 'Conversation agent', detail: 'first words after 420ms', ms: 887 })
  })
  it('long multi-agent build: context, planning, approval, then the agents the server really used', () => {
    let t = startTurn(T)
    const evs: ActivityEvent[] = [
      { t: 'stage', ms: 1, stage: 'context', status: 'running' }, { t: 'stage', ms: 2, stage: 'context', status: 'done', detail: '6 modules' },
      { t: 'turn.routed', ms: 3, kind: 'build', capability: 'studio.propose' }, { t: 'gate.allowed', ms: 3, capability: 'studio.propose', effect: 'read', rule: 'r', approval: 'none' },
      { t: 'step.started', ms: 4, stepId: 'studio.propose' }, { t: 'approval.required', ms: 9, planId: 'p', effects: ['write'] }, { t: 'turn.done', ms: 9, turnId: 't' },
    ]
    evs.forEach((e, i) => { t = applyActivity(t, e, T + i * 100) })
    t = applyResult(t, { agents: [{ label: 'Data model agent', status: 'done', detail: '3 modules' }, { label: 'Workflow agent', status: 'done' }, { label: 'Dashboard agent', status: 'failed', detail: 'no numeric field' }] }, T + 2000)
    expect(t.steps.map((s) => s.id)).toEqual(['intake', 'context', 'gate', 'plan', 'approval', 'assign', 'agent', 'agent', 'agent', 'respond'])
    expect(t.steps.find((s) => s.id === 'context')!.detail).toBe('6 modules')
    expect(t.steps.find((s) => s.id === 'plan')).toMatchObject({ label: 'Planning operations', status: 'done', ms: 200 })
    expect(t.steps.find((s) => s.id === 'assign')!.detail).toBe('3 agents: Data model agent, Workflow agent, Dashboard agent')
    expect(t.steps.filter((s) => s.id === 'agent').map((s) => s.status)).toEqual(['done', 'done', 'error'])
    expect(t.steps.every((s) => s.status !== 'running')).toBe(true)
  })
  it('a READ question is analysis, a denied gate shows its reason, a failed verification and rollback are shown', () => {
    expect(workStep('studio.propose', 'read').label).toBe('Analyzing your workspace')
    expect(workStep('studio.propose', 'schema_change').label).toBe('Planning operations')
    let t = applyActivity(startTurn(T), { t: 'gate.denied', ms: 1, capability: 'crm.ask', rule: 'discuss_only', reason: 'Discuss Only is on: nothing can be changed.' }, T + 5)
    expect(t.steps.at(-1)).toMatchObject({ id: 'gate', status: 'error', detail: 'Discuss Only is on: nothing can be changed.' })
    t = applyActivity(applyActivity(startTurn(T), { t: 'step.started', ms: 1, stepId: 'crm.plan' }, T + 1), { t: 'step.failed', ms: 2, stepId: 'crm.plan', verification: true }, T + 9)
    t = applyActivity(t, { t: 'step.compensated', ms: 3, stepId: 'crm.plan' }, T + 12)
    expect(t.steps.map((s) => [s.id, s.status])).toEqual([['intake', 'done'], ['execute', 'error'], ['compensate', 'done']])
  })
  it('an automatic reconnect is its own visible step; a failure stops whatever was running', () => {
    let t = applyRetry(applyActivity(startTurn(T), { t: 'stage', ms: 1, stage: 'classify', status: 'running' }, T + 5), 2, T + 10)
    expect(t.steps.map((s) => [s.id, s.status])).toEqual([['intake', 'done'], ['classify', 'error'], ['reconnect', 'running']])
    t = applyActivity(t, { t: 'stage', ms: 1, stage: 'classify', status: 'running' }, T + 900)
    expect(t.steps.find((s) => s.id === 'reconnect')).toMatchObject({ status: 'done', detail: 'reconnected' })
    t = applyFailure(t, 'AI model unavailable', T + 1000)
    expect(t.steps.at(-1)).toMatchObject({ id: 'classify', status: 'error', detail: 'AI model unavailable' })
    expect(applyFailure(applyRoute(startTurn(T), 'CHAT', T + 1), 'connection dropped', T + 2).steps.at(-1)).toMatchObject({ id: 'respond', status: 'error' })
  })
})

describe('error classification', () => {
  const k = (status: number, code: string, message = 'x') => classifyFailure(new ApiFailure(status, code, message))
  it('tells the failures apart, with a retry policy for each', () => {
    expect(k(0, 'network')).toMatchObject({ kind: 'network', retryable: true, autoRetry: true })
    expect(k(401, 'unauthorized')).toMatchObject({ kind: 'session_expired', retryable: false, autoRetry: false })
    expect(k(403, 'forbidden')).toMatchObject({ kind: 'forbidden', retryable: false, autoRetry: false })
    expect(k(403, 'policy_denied', 'Discuss Only is on')).toMatchObject({ kind: 'forbidden', message: 'Discuss Only is on. Nothing was changed.' })
    expect(k(404, 'error')).toMatchObject({ kind: 'route_missing', retryable: true, autoRetry: false })
    expect(k(404, 'workspace_not_found', 'That workspace does not exist.')).toMatchObject({ kind: 'not_found', retryable: false })
    expect(k(429, 'rate_limited')).toMatchObject({ kind: 'rate_limited', retryable: true, autoRetry: false })
    expect(k(500, 'server_error')).toMatchObject({ kind: 'server', retryable: true, autoRetry: false })
    expect(k(502, 'error')).toMatchObject({ kind: 'transient', autoRetry: true })
    expect(k(503, 'error')).toMatchObject({ kind: 'transient', autoRetry: true })
    expect(k(504, 'error')).toMatchObject({ kind: 'transient', retryable: true, autoRetry: false })
    expect(k(503, 'setup_required')).toMatchObject({ kind: 'setup_required', retryable: false, autoRetry: false })
    expect(k(503, 'auth_unavailable')).toMatchObject({ kind: 'auth_unavailable', retryable: true, autoRetry: true })
    expect(k(502, 'ai_provider_error')).toMatchObject({ kind: 'ai_provider', retryable: true, autoRetry: false })
    expect(k(504, 'ai_timeout')).toMatchObject({ kind: 'timeout', retryable: true, autoRetry: false })
    expect(k(500, 'db_error')).toMatchObject({ kind: 'database', retryable: true })
    expect(k(504, 'db_timeout')).toMatchObject({ kind: 'database' })
    expect(k(422, 'validation_failed', 'Invalid input.')).toMatchObject({ kind: 'validation', retryable: false, autoRetry: false })
    expect(k(409, 'turn_in_progress')).toMatchObject({ kind: 'conflict', retryable: true })
    expect(k(0, 'stream_truncated')).toMatchObject({ kind: 'interrupted', retryable: true })
  })
  it('keeps the machine code and the trace id, and never repeats internals', () => {
    const info = classifyFailure(new ApiFailure(500, 'db_error', 'relation "secret_table" does not exist', { details: { turnId: 'turn_1' }, traceId: 'abc123', requestId: 'req_x' }))
    expect(info).toMatchObject({ code: 'db_error', status: 500, traceId: 'abc123', turnId: 'turn_1', requestId: 'req_x' })
    expect(info.message).not.toMatch(/secret_table/)
    expect(classifyFailure(new Error('boom'))).toMatchObject({ kind: 'unknown', autoRetry: false })
  })
  it('"server unavailable" now means only a connection-level failure', () => {
    expect(serverPathUnavailable(new ApiFailure(0, 'network', 'x'))).toBe(true)
    expect(serverPathUnavailable(new ApiFailure(503, 'error', 'x'))).toBe(true)
    for (const s of [401, 403, 404]) expect(serverPathUnavailable(new ApiFailure(s, 'x', 'x'))).toBe(false)
    expect(serverPathUnavailable(new ApiFailure(503, 'setup_required', 'x'))).toBe(false)
  })
})
