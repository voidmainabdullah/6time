import { api, apiStream, ApiFailure, classifyFailure } from '#/lib/api'
import { parseActivity, type ActivityEvent } from '#/genius/turn/contracts'
import type { ChatRef } from '#/genius/threads/contracts'
import type { RecordSet } from '#/genius/intelligence/recordSet'
import { browserTimeZone } from '#/scheduling/tz'
import { startClock } from './turnDiagnostics'
import { now, recordTurn, takeSlowTurn, type ClientTimings } from './turnTimings'

/**
 * The browser's ONLY door to Genius (ADR-001): transport and rendering, no routing. It posts a TurnEnvelope to /api/genius/turn and
 * returns what the server answered. The server issues the turn id (`turn.id`) and decides what the message means; a request that
 * cannot reach the server fails visibly and is never replayed locally, because a local path would skip approval and verification.
 */
export type Surface = 'chat' | 'studio' | 'crm' | 'automation' | 'integration'
export interface TurnMeta { id: string; traceId: string; kind: string; capability: string; replayed: boolean }
export type WithTurn<T> = T & { turn?: TurnMeta }

const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('')
/** W3C trace context, so one trace spans the browser, the server, the model and the tools (pass a trace id to keep it across retries) */
export const newTraceparent = (traceId = hex(16)) => `00-${traceId}-${hex(8)}-01`

/**
 * A run that failed or was only partly applied is an answer, with what was and was not done in it. `api` treats every `ok: false` as an error
 * with a message; here the report itself is handed on, so the card can show it instead of "Something went wrong".
 */
const outcome = <T>(call: Promise<T>): Promise<T> => call.catch((e: unknown) => {
  if (e instanceof ApiFailure && e.status === 200 && (typeof e.data?.lifecycle === 'string' || Array.isArray(e.data?.steps) || !!e.data?.step || e.data?.needsConfirmation === true)) return e.data as T
  throw e
})

/** a retry key for ONE logical request: resending it after a dropped connection resumes or replays the same run instead of starting over */
export const newRequestId = () => `req_${hex(12)}`

export const turnText = <T = Record<string, unknown>>(surface: Surface, workspaceId: string, text: string, o: { history?: string[]; focus?: RecordSet[]; discussOnly?: boolean; fullAccess?: boolean; writeOnly?: boolean; threadId?: string; requestId?: string } = {}) =>
  outcome(api<WithTurn<T>>('/api/genius/turn', { method: 'POST', body: { surface, workspaceId, threadId: o.threadId, traceparent: newTraceparent(), requestId: o.requestId, input: { type: 'text', text, ...(o.focus?.length ? { focus: o.focus } : {}), history: o.history, discussOnly: o.discussOnly, fullAccess: o.fullAccess, writeOnly: o.writeOnly, timezone: browserTimeZone() } } }))

export const turnCapability = <T = Record<string, unknown>>(surface: Surface, workspaceId: string, capability: string, args: Record<string, unknown>, /** send the same one again after a dropped connection: the server replays the result instead of running twice */ requestId?: string) =>
  outcome(api<WithTurn<T>>('/api/genius/turn', { method: 'POST', body: { surface, workspaceId, traceparent: newTraceparent(), ...(requestId ? { requestId } : {}), input: { type: 'capability', capability, args } } }))

export type Intent = 'CHAT' | 'READ' | 'MUTATE' | 'FULL'
/** one event of a streamed turn (the server's newline-delimited JSON) */
export type StreamEvent =
  | { t: 'received'; took?: Record<string, number> }
  | { t: 'route'; intent: Intent; ms: number }
  | { t: 'delta'; text: string }
  | { t: 'activity'; ev: unknown }
  | { t: 'done' | 'result'; data: Record<string, unknown> }
  | { t: 'hb' }
  | { t: 'error'; status: number; code: string; message: string; retryable?: boolean; turnId?: string; traceId?: string; connectSlugs?: string[] }

export interface StreamedTurn<T> {
  intent: Intent
  text: string
  data: T | null
  /** route: until the server decided; firstToken: until the first piece of the reply; total: the whole request, retries included */
  ms: { route: number | null; firstToken: number | null; total: number | null }
  requestId: string
  traceId: string
  /** how many times it was sent (1 = no automatic retry) */
  attempts: number
  timings: ClientTimings
}

export interface StreamHandlers<T = unknown> {
  /** the sign-in token is ready and the request leaves the browser now (until then nothing has reached the server) */
  onSent?: () => void
  /** the server has the request and has accepted the session */
  onReceived?: () => void
  /** the server has decided what the message is, before any answer */
  onRoute?: (intent: StreamedTurn<T>['intent']) => void
  onDelta?: (t: string, soFar: string) => void
  /** something really happened on the server (a stage, a gate, a step); malformed events never reach this */
  onActivity?: (ev: ActivityEvent) => void
  onHeartbeat?: () => void
  /** an automatic retry is about to be sent with the same request id, after a connection-level failure with nothing shown yet */
  onRetry?: (attempt: number, reason: ApiFailure) => void
}

export interface StreamOptions {
  /** the records earlier answers were about (focusOf): the server reads every one of them again */
  focus?: RecordSet[]
  history?: string[]; discussOnly?: boolean; fullAccess?: boolean; writeOnly?: boolean
  /** ONE id per logical request: the caller creates it and passes the same one to a manual retry; the server replays instead of re-running */
  requestId?: string
  /** the saved conversation this belongs to: the server stores the message and its answer under these ids */
  chat?: ChatRef
  /** The current saved thread even if the user reply was composed with a prior clarification. */
  threadId?: string
  signal?: AbortSignal
  /** when the person sent it (ms since epoch), for the diagnostics; default now */
  startedAt?: number
  /** automatic retries after a connection-level failure (default 2) */
  retries?: number
  /** no automatic retry starts once the request has been going this long (default 15 s): from there the person decides */
  retryBudgetMs?: number
  /** a stream that sends nothing (not even a heartbeat) for this long is treated as dropped (default 45 s until the first word, then 20 s; the server beats every 4 s) */
  idleMs?: number
  /** tests: the HTTP call and the wait between attempts */
  transport?: (body: unknown, signal: AbortSignal) => Promise<Response>
  sleep?: (ms: number) => Promise<void>
}

const TERMINAL = new Set(['done', 'result', 'error'])

/**
 * A free-text turn, routed by the SERVER on the raw message first. Conversation comes back as text deltas (shown as they arrive);
 * anything that needs the workspace comes back as one result. A stream only counts once a terminal event (done, result or error)
 * arrives: a body that ends early, a read that fails or a stream that goes silent is an `interrupted` failure, never a success.
 * Connection-level failures are retried quietly with the SAME request id, but only while nothing has been shown yet.
 */
export async function turnStream<T = Record<string, unknown>>(surface: Surface, workspaceId: string, text: string, o: StreamOptions = {}, on: StreamHandlers<T> = {}): Promise<StreamedTurn<T>> {
  const t0 = now()
  const since = (from = t0) => Math.round(now() - from)
  const requestId = o.requestId ?? newRequestId()
  const traceId = hex(16)
  const timings: ClientTimings = { trace: traceId, tries: 0 }
  let left = t0 // when the current attempt left the browser
  const clock = startClock(requestId, traceId, o.startedAt)
  const sent = (from: number) => { left = now(); clock.sent(); timings.session = (timings.session ?? 0) + since(from) }
  const slow = o.transport ? undefined : takeSlowTurn()
  // a refused token is renewed and the request sent once more: that renewal is time spent on the sign-in too, not the model's
  const send = o.transport ? (body: unknown, signal: AbortSignal) => { clock.sent(); return o.transport!(body, signal) } : (body: unknown, signal: AbortSignal) => {
    let from = now(), told = false
    return apiStream('/api/genius/turn', body, signal, { ...(slow ? { headers: { 'x-genius-timings': slow } } : {}), onSent: () => { sent(from); if (!told) { told = true; on.onSent?.() } }, onRefused: () => { from = now(); clock.refused() } })
  }
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const out: StreamedTurn<T> = { intent: 'FULL', text: '', data: null, ms: { route: null, firstToken: null, total: null }, requestId, traceId, attempts: 0, timings }
  const finish = () => { clock.stop(); timings.total = since(); recordTurn(timings) }
  const tag = (f: ApiFailure) => { f.data = { ...f.data, requestId, traceId: f.data.traceId ?? traceId, partial: out.text.length > 0 }; return f }
  let healed = false
  for (let attempt = 0; ; attempt++) {
    out.attempts = timings.tries = attempt + 1
    clock.try(attempt + 1)
    try {
      await once(attempt)
      out.ms.total = since()
      finish()
      return out
    } catch (e) {
      if (o.signal?.aborted) { clock.stop(); throw e instanceof DOMException ? e : new DOMException('aborted', 'AbortError') }
      const f = tag(e instanceof ApiFailure ? e : new ApiFailure(0, 'stream_truncated', 'The connection dropped before the answer was complete.', { retryable: true }))
      // a space created in this browser may not be in the database yet: put it there, then send the same request once more
      if (f.code === 'workspace_not_found' && !healed && !o.transport) {
        healed = true
        clock.again()
        const { ensureWorkspaceOnServer } = await import('#/crm/sync/engine')
        if (await ensureWorkspaceOnServer(workspaceId).catch(() => false)) continue
      }
      // a failure the server reported is final for this attempt; only the connection itself is retried, and never once text is on screen
      const auto = !f.data.serverEvent && !out.text && classifyFailure(f).autoRetry && attempt < (o.retries ?? 2) && since() < (o.retryBudgetMs ?? 15_000)
      if (!auto) { finish(); throw f }
      clock.again()
      on.onRetry?.(attempt + 2, f)
      await sleep(600 * (attempt + 1))
      if (o.signal?.aborted) { clock.stop(); throw new DOMException('aborted', 'AbortError') }
    }
  }

  async function once(attempt: number): Promise<void> {
    const ctl = new AbortController()
    const stop = () => ctl.abort()
    o.signal?.addEventListener('abort', stop)
    let idle: ReturnType<typeof setTimeout> | undefined
    let stalled = false
    let heard = false
    const arm = () => { if (idle) clearTimeout(idle); idle = setTimeout(() => { stalled = true; ctl.abort() }, o.idleMs ?? (heard ? 20_000 : 45_000)) }
    try {
      arm()
      let res: Response
      try {
        res = await send({ surface, workspaceId, stream: true, traceparent: newTraceparent(traceId), requestId, ...(o.threadId ? { threadId: o.threadId } : {}), ...(o.chat ? { chat: { ...o.chat, ...(attempt ? { retry: true } : {}) } } : {}), input: { type: 'text', text, ...(o.focus?.length ? { focus: o.focus } : {}), history: o.history, discussOnly: o.discussOnly, fullAccess: o.fullAccess, writeOnly: o.writeOnly, timezone: browserTimeZone() } }, ctl.signal)
      } catch (e) {
        if (stalled) throw new ApiFailure(0, 'stream_stalled', 'The server stopped answering.', { retryable: true })
        throw e
      }
      clock.headers(res.headers)
      if (!res.body) throw new ApiFailure(0, 'stream_truncated', 'The server sent no answer.', { retryable: true })
      const reader = res.body.getReader(), dec = new TextDecoder()
      let buf = ''
      let terminal = false
      const take = (line: string) => {
        if (!line.trim()) return
        let ev: StreamEvent
        try { ev = JSON.parse(line) as StreamEvent } catch { return }
        if (!ev || typeof ev !== 'object') return
        if (TERMINAL.has(ev.t)) terminal = true
        if (!heard) { heard = true; timings.wait = since(left); clock.heard() }
        if (ev.t === 'result' || ev.t === 'delta') { timings.first ??= since(); clock.words() }
        if (ev.t === 'received') { if (ev.took && typeof ev.took === 'object') { timings.server = ev.took; clock.server(ev.took) } on.onReceived?.() }
        else if (ev.t === 'route') { clock.routed(); out.intent = ev.intent; if (out.ms.route === null) out.ms.route = timings.route = since(); on.onRoute?.(ev.intent) }
        else if (ev.t === 'delta') { if (out.ms.firstToken === null) out.ms.firstToken = since(); out.text += ev.text; on.onDelta?.(ev.text, out.text) }
        else if (ev.t === 'activity') { const a = parseActivity(ev.ev); if (a) on.onActivity?.(a) }
        else if (ev.t === 'hb') on.onHeartbeat?.()
        else if (ev.t === 'done' || ev.t === 'result') out.data = ev.data as T
        else if (ev.t === 'error') throw new ApiFailure(ev.status, ev.code, ev.message, { retryable: ev.retryable, turnId: ev.turnId, traceId: ev.traceId, serverEvent: true, attempt, connectSlugs: ev.connectSlugs })
      }
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>
        try { chunk = await reader.read() } catch (e) {
          if (terminal) break // the answer is complete; a reset after it changes nothing
          if (o.signal?.aborted) throw e
          throw new ApiFailure(0, stalled ? 'stream_stalled' : 'stream_truncated', stalled ? 'The server stopped answering.' : 'The connection dropped before the answer was complete.', { retryable: true })
        }
        arm()
        buf += dec.decode(chunk.value, { stream: !chunk.done })
        let nl = buf.indexOf('\n')
        while (nl >= 0) { take(buf.slice(0, nl)); buf = buf.slice(nl + 1); nl = buf.indexOf('\n') }
        if (chunk.done) break
        if (terminal) {
          // the answer is complete: show it now. The server finishes its bookkeeping on this connection, so it is read out, not dropped
          void (async () => { while (!(await reader.read()).done); })().catch(() => undefined)
          break
        }
      }
      take(buf)
      if (!terminal) throw new ApiFailure(0, 'stream_truncated', 'The connection dropped before the answer was complete.', { retryable: true })
    } finally {
      if (idle) clearTimeout(idle)
      o.signal?.removeEventListener('abort', stop)
    }
  }
}
