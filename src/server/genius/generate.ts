import { GenerateWire, type GenerateResponse, type TransportFailure } from '#/genius/ai/wire'
import { bearerToken } from '#/genius/server/auth'
import { readServerEnv } from '#/genius/server/env'
import { generateHandler } from '#/genius/server/handlers'
import { getSupabaseConfig } from '#/genius/supabaseConfig'
import { primeRuntimeConfig } from '#/server/env'
import { beginStudio, finishStudio } from '#/server/studioGate'
import { prepareSummaryCache, settleSummaryCache, type SummaryCacheDecision } from './summaryCache'

/**
 * One model step of Genius Studio as a STREAM, reached only through the `studio.generate` capability of /api/genius/turn
 * (see server/genius/turn.ts). A new-CRM design can take a minute or more; a plain request that sends nothing for that long is cut
 * by the network. This answers immediately with newline-delimited JSON, sends a heartbeat every few seconds while the model works,
 * and ends with one `{"result": ...}` line. Authentication, tenant derivation, rate limiting and size checks run inside
 * generateHandler. Around it, the plan gate and the credit ledger: credits are RESERVED before the model is called, COMMITTED when
 * it answers, and RELEASED (never charged) on failure, cancellation or a dropped connection.
 */
const enc = new TextEncoder()
const line = (o: unknown) => enc.encode(`${JSON.stringify(o)}\n`)
const HEARTBEAT_MS = 2500
/** the first heartbeat carries padding so a buffering proxy or HTTP/3 edge starts forwarding the stream at once */
const PAD = ' '.repeat(2048)

export async function generateStream(request: Request, raw: unknown, o: { turnId?: string } = {}): Promise<Response> {
  let wire: GenerateWire
  try {
    const first = GenerateWire.safeParse(raw)
    if (first.success) wire = first.data
    else {
      // optional parts (meta, selection hints, attached context) never justify refusing a request: drop the ones that do not
      // fit and try again before giving up
      const v = (raw as { variable?: Record<string, unknown> })?.variable
      if (v && typeof v === 'object') for (const k of ['meta', 'selection', 'selections', 'previous', 'errors', 'fragments']) if (first.error.issues.some((i) => i.path[1] === k)) delete v[k]
      wire = GenerateWire.parse(raw)
    }
  } catch (e) {
    const issue = e instanceof Error && 'issues' in e ? (e as { issues: { path: PropertyKey[]; message: string }[] }).issues[0] : undefined
    const where = issue ? ` (${issue.path.map(String).join('.')}: ${issue.message})`.slice(0, 120) : ''
    return Response.json({ ok: false, code: 'bad_request', message: `That request was not understood${where}. Your CRM is unchanged. Try rephrasing or sending it in smaller parts.`, retryable: false }, { status: 400 })
  }
  const token = bearerToken(request.headers.get('authorization') ?? undefined)
  // GENIUS_E2E_NO_AUTH is a local-test switch (see handlers.ts): it also skips billing, since there is no real user then
  await primeRuntimeConfig()
  const billed = readServerEnv().GENIUS_E2E_NO_AUTH !== 'true'
  const cached:SummaryCacheDecision=billed?await prepareSummaryCache(request,wire):{kind:'none'}
  if(cached.kind==='blocked'||cached.kind==='hit')return new Response(line({result:cached.kind==='hit'?cached.result:cached.failure}),{headers:{'content-type':'application/x-ndjson; charset=utf-8','cache-control':'no-store'}})
  const gate = billed ? await beginStudio(request, wire, cached.context) : null
  if (gate && !gate.ok) {await settleSummaryCache(cached);return Response.json(gate.failure, { status: gate.failure.code === 'auth_required' ? 401 : 402 })}
  let clientGone = false
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      clientGone = true
    },
    async start(controller) {
      controller.enqueue(line({ hb: 1, pad: PAD }))
      const timer = setInterval(() => {
        try {
          controller.enqueue(line({ hb: 1 }))
        } catch {
          /* the client went away */
        }
      }, HEARTBEAT_MS)
      try {
        const cfg = getSupabaseConfig()
        const result = await generateHandler({ env: readServerEnv(), supabase: { url: cfg.url, key: cfg.anonKey } }, token, wire)
        await settleSummaryCache(cached,clientGone?undefined:result)
        if (gate?.ok) await finishStudio(gate, clientGone ? 'cancelled' : result.ok ? 'success' : 'failed', { metadata: { operation: wire.operation, kind: wire.kind, code: result.ok ? undefined : result.code } })
        controller.enqueue(line({ result }))
      } catch (e) {
        await settleSummaryCache(cached)
        console.error('[genius-generate] unexpected failure', e instanceof Error ? e.message : e)
        try {
          if (gate?.ok) await finishStudio(gate, 'failed')
        } catch {
          /* the credits stay reserved until they expire; the person still gets the error below */
        }
        controller.enqueue(line({ result: { ok: false, code: 'unavailable', message: 'Something went wrong on our side while the AI was working (not a problem with your request). Nothing was changed and no credits were used. Please try again.', retryable: true, preservedRequest: wire.variable.request } }))
      } finally {
        clearInterval(timer)
        try {
          controller.close()
        } catch {
          /* already closed */
        }
      }
    },
  })
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', ...(o.turnId ? { 'x-turn-id': o.turnId } : {}) } })
}

/**
 * One billed model step, answered directly (no stream): the same plan gate, credit reserve/commit/release and handler as the
 * streaming path. Used by server-side steps that make several calls in a row (studio.refine); every call is billed like a browser call.
 */
export async function generateBilled(request: Request, wire: GenerateWire): Promise<GenerateResponse | TransportFailure> {
  const token = bearerToken(request.headers.get('authorization') ?? undefined)
  await primeRuntimeConfig()
  const billed = readServerEnv().GENIUS_E2E_NO_AUTH !== 'true'
  const cached:SummaryCacheDecision=billed?await prepareSummaryCache(request,wire):{kind:'none'}
  if(cached.kind==='blocked'||cached.kind==='hit')return cached.kind==='hit'?cached.result:cached.failure
  const gate = billed ? await beginStudio(request, wire, cached.context) : null
  if (gate && !gate.ok) {await settleSummaryCache(cached);return gate.failure as TransportFailure}
  try {
    const cfg = getSupabaseConfig()
    const result = await generateHandler({ env: readServerEnv(), supabase: { url: cfg.url, key: cfg.anonKey } }, token, wire)
    await settleSummaryCache(cached,result)
    if (gate?.ok) await finishStudio(gate, result.ok ? 'success' : 'failed', { metadata: { operation: wire.operation, kind: wire.kind, code: result.ok ? undefined : result.code } })
    return result
  } catch (e) {
    await settleSummaryCache(cached)
    console.error('[genius-refine] unexpected failure', e instanceof Error ? e.message : e)
    try { if (gate?.ok) await finishStudio(gate, 'failed') } catch { /* the credits stay reserved until they expire */ }
    return { ok: false, code: 'unavailable', message: 'Something went wrong on our side while the AI was working. Nothing was changed and no credits were used. Please try again.', retryable: true }
  }
}
