import { TurnEnvelope } from '#/genius/turn/contracts'
import { TurnError } from '#/genius/turn/runTurn'
import { requireCrmUser } from '#/server/crm/context'
import { crmRespond } from '#/server/crm/http'
import { failure, turnEvents, type StreamEvent } from '#/server/genius/fastPath'
import type { handleTurn as HandleTurn } from '#/server/genius/turn'
import { ApiError, keepAliveJson, readJson } from '#/server/http'
import { withPreferences } from './preferenceTurn'
import { persistTurn, type PersistedEvent } from './threads'
import { logClientTurn, logTurn, traceOf, TurnTiming } from './turnTiming'

/**
 * POST /api/genius/turn, the whole endpoint (the route file and src/server.ts both end here). What a turn does not need is not loaded for
 * it: the execution binding (planner, graph, tools) comes in only when a turn takes the full path, the journal only after a reply.
 */
const handle: typeof HandleTurn = async (...a) => { const { handleTurn } = await import('#/server/genius/turn'); return handleTurn(...a) }

export const turnPost = (request: Request): Promise<Response> =>
  crmRespond(async () => {
    // a webhook or schedule: a source id plus its secret, never a user session. It enters as a system principal (read and propose only).
    if (request.headers.get('x-genius-source')) { const { receive } = await import('#/server/genius/intake'); return receive(request, await readJson(request, (v) => v)) }
    const time = new TurnTiming()
    const ctx = await requireCrmUser(request, undefined, fetch, (name, p) => time.span(name, p))
    // only a signed-in person's browser may add its timings of an earlier slow turn to the log
    logClientTurn(request.headers.get('x-genius-timings'))
    const parsed = await time.span('parse', readJson(request, (v) => TurnEnvelope.parse(v)))
    const envelope = { ...parsed, traceparent: parsed.traceparent ?? request.headers.get('traceparent') ?? undefined }
    // a streamed turn: routed first on the raw message, then answered as newline-delimited JSON events (received, route, delta..., done | result | error)
    if (envelope.stream) {
      time.mark('ready')
      const enc = new TextEncoder()
      const ids = { trace: traceOf(envelope.traceparent), request: envelope.requestId?.slice(0, 80) }
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (ev: PersistedEvent) => controller.enqueue(enc.encode(`${JSON.stringify(ev)}\n`))
          let intent: string | undefined, end = 'open', code: string | undefined
          const see = (ev: StreamEvent) => {
            if (ev.t === 'route') { intent = ev.intent; time.mark('route') }
            else if (ev.t === 'delta') time.mark('first')
            else if (ev.t === 'done' || ev.t === 'result' || ev.t === 'error') { end = ev.t; if (ev.t === 'error') code = ev.code; time.mark('total') }
          }
          try {
            // the request is in and the session is good: said at once, so the browser never has to guess what it is waiting for
            send({ t: 'received', took: { ...time.at } })
            const turn = () => withPreferences(ctx, envelope, () => turnEvents(ctx, envelope, { request, handle, execsFor: async () => (await import('#/server/genius/execs')).execManagerFor(ctx.config) }))
            for await (const ev of persistTurn(ctx, envelope, turn)) { if (ev.t !== 'saved') see(ev); send(ev) }
          } catch (e) {
            const ev = failure(e); see(ev)
            try { send(ev) } catch { end = 'closed' /* the browser went away */ }
          } finally {
            logTurn(time.at, ids, { intent, end, ...(code ? { code } : {}) })
            try { controller.close() } catch { /* already closed */ }
          }
        },
      })
      return new Response(body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } })
    }
    const run = async () => {
      try {
        const r = await handle(ctx, envelope, { request })
        // a streaming step (studio.generate) returns its own Response; the server-issued turn id travels in a header
        if (r.output instanceof Response) return r.output
        return { ...(r.output as Record<string, unknown>), turn: { id: r.turnId, traceId: r.traceId, kind: r.kind, capability: r.capability, replayed: r.replayed } } as Record<string, unknown>
      } catch (e) {
        if (e instanceof TurnError) throw new ApiError(e.status, e.code, e.message, { details: { turnId: e.turnId, retryable: e.retryable } })
        throw e
      }
    }
    // a model turn can take a while: keep the connection busy so it is not dropped as idle
    return envelope.surface === 'crm' && (envelope.input.type === 'text' || envelope.input.capability === 'crm.ask') ? keepAliveJson(run) : run()
  })
