import { noopTracer, type Tracer, type TraceHandle } from '#/genius/observability/tracing'

/**
 * One module owns every attribute name. The OpenTelemetry gen_ai.* conventions are still in development, so a rename is one edit
 * here. Names follow https://opentelemetry.io/docs/specs/semconv/gen-ai/ plus a `genius.*` namespace of our own.
 */
export const ATTR = {
  turnId: 'genius.turn.id', surface: 'genius.turn.surface', kind: 'genius.turn.kind', capability: 'gen_ai.tool.name',
  effect: 'genius.capability.effect', gate: 'genius.gate.rule', gateAllowed: 'genius.gate.allowed', tenant: 'genius.tenant.id',
  traceparent: 'genius.traceparent', replayed: 'genius.step.replayed', verified: 'genius.step.verified', tokens: 'gen_ai.usage.context_tokens',
  bypass: 'genius.bypass', graphVersion: 'genius.graph.version',
} as const

/** bump when a graph node is renamed or removed; stored with the thread so pending approvals are drained first */
export const GRAPH_VERSION = 1

export interface TurnTrace {
  handle: TraceHandle
  traceId: string
  attr(k: keyof typeof ATTR, v: unknown): void
  step(name: string, a: Record<string, unknown>): void
  end(ok: boolean, a?: Record<string, unknown>): void
}

/** W3C trace id: honour the browser's traceparent so one trace spans browser, server, model and tools */
export const traceIdFrom = (traceparent: string | undefined, fallback: string) => {
  const m = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(traceparent ?? '')
  return m && m[1] !== '0'.repeat(32) ? m[1] : fallback.replace(/-/g, '')
}

export function openTurnTrace(tracer: Tracer | undefined, a: { turnId: string; tenantId: string; userId: string; surface: string; traceparent?: string; threadId?: string }): TurnTrace {
  const t = tracer ?? noopTracer
  const traceId = traceIdFrom(a.traceparent, a.turnId)
  const handle = t.trace('genius.turn', { tenantId: a.tenantId, userId: a.userId, sessionId: a.threadId, tags: [a.surface], metadata: { [ATTR.turnId]: a.turnId, [ATTR.traceparent]: traceId, [ATTR.graphVersion]: GRAPH_VERSION, [ATTR.surface]: a.surface } })
  return {
    handle, traceId,
    attr: (k, v) => handle.update({ [ATTR[k]]: v }),
    step: (name, attrs) => handle.event(name, attrs),
    end: (ok, attrs) => { handle.end({ level: ok ? 'DEFAULT' : 'WARNING', metadata: attrs }); void t.flush() },
  }
}
