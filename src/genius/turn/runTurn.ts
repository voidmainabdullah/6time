import { contextualEmailRequest } from '#/genius/intelligence/conversationContinuity'
import { stickyApps } from '#/genius/integrations'
import { RECIPIENT_CONTEXT_MARK } from '#/genius/intelligence/recipientReply'
import { effectOf, approvalOf, type AssembledTurnContext, type Effect, type Principal, type TurnContext, type TurnEnvelope, type TurnEvent, type TurnKind, type TurnRequest } from './contracts'
import { assembleTurnContext, type ContextSource, type SchemaSnapshot } from './context'
import { ConfirmationError, previewHash, type ConfirmationAuthority } from './confirmation'
import { stepKey, type IdempotencyStore } from './idempotency'
import { authorize, gateInput } from './policy'
import type { CapabilityRegistry } from './registry'
import { route, RouteError } from './router'
import { ATTR, openTurnTrace } from './telemetry'
import type { Tracer } from '#/genius/observability/tracing'

/**
 * runTurn: the ONLY entry to Genius. It admits, assembles context, routes (rules first), gates, runs with an idempotency key,
 * verifies, compensates on a failed verification and closes the trace. It holds no domain logic: every domain action is a
 * registered capability, reached through the registry. There is exactly one call site, the /api/genius/turn handler.
 */
export class TurnError extends Error {
  /** the turn's trace id, set when the turn fails, so the person can quote it */
  traceId?: string
  constructor(readonly status: number, readonly code: string, message: string, readonly turnId?: string, readonly retryable = false) { super(message) }
}

/** the trace id a failed turn was recorded under (TurnError or any error runTurn re-threw), for diagnostics */
export const traceIdOf = (e: unknown): string | undefined => (e && typeof e === 'object' && typeof (e as { traceId?: unknown }).traceId === 'string' ? (e as { traceId: string }).traceId : undefined)
const tagTrace = (e: unknown, traceId: string) => {
  if (e && typeof e === 'object' && !traceIdOf(e)) try { Object.defineProperty(e, 'traceId', { value: traceId, configurable: true, writable: true }) } catch { /* a frozen error keeps no trace id */ }
}

export interface TurnDeps {
  registry: CapabilityRegistry
  principal: Principal
  idempotency: IdempotencyStore
  /** signs, checks and burns confirmation tokens; without it no capability that needs one can write */
  confirm?: ConfirmationAuthority
  tracer?: Tracer
  schema?: SchemaSnapshot
  extraContext?: ContextSource[]
  newId?: () => string
  /** called for every event, in order (the HTTP layer returns them with the result) */
  onEvent?: (e: TurnEvent) => void
  /** receives the reply as it is written (streamed turns) */
  onDelta?: (text: string) => void
}

export interface TurnResult<O = unknown> {
  turnId: string
  traceId: string
  kind: TurnKind
  capability: string
  effect: Effect
  output: O
  replayed: boolean
  events: TurnEvent[]
  context: Pick<AssembledTurnContext, 'sources' | 'tokens' | 'injectionFlags' | 'dropped'>
}

const uuid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`)

export async function runTurn(envelope: TurnEnvelope, deps: TurnDeps): Promise<TurnResult> {
  if (envelope.input.type === 'text' && !envelope.input.text.includes(RECIPIENT_CONTEXT_MARK)) envelope = { ...envelope, input: { ...envelope.input, text: stickyApps(contextualEmailRequest(envelope.input.text, envelope.input.history ?? [], envelope.input.discussOnly), envelope.input.history) } }
  // 1. admit: the server issues the turn id; the verified workspace becomes the tenant
  const turnId = (deps.newId ?? uuid)()
  const events: TurnEvent[] = []
  const emit = (e: TurnEvent) => { events.push(e); deps.onEvent?.(e) }
  const { traceparent, stream: _stream, ...rest } = envelope
  const request: TurnRequest = { ...rest, turnId, tenantId: envelope.workspaceId, principal: deps.principal, traceparent }
  const trace = openTurnTrace(deps.tracer, { turnId, tenantId: request.tenantId, userId: deps.principal.id, surface: envelope.surface, traceparent, threadId: envelope.threadId })
  emit({ t: 'turn.admitted', turnId })
  const fail = (e: TurnError) => { emit({ t: 'turn.error', turnId }); trace.attr('bypass', false); trace.end(false, { code: e.code, status: e.status }); tagTrace(e, trace.traceId); return e }

  try {
    // 3. route first (rules, no model) so the context is assembled for the capability that will run
    let routed
    try { routed = route(deps.registry, envelope, deps.principal.kind) } catch (e) {
      if (e instanceof RouteError) throw new TurnError(e.code === 'unknown_capability' ? 404 : 403, e.code, e.message, turnId)
      throw e
    }
    const cap = routed.capability
    trace.attr('kind', routed.kind)
    trace.attr('capability', cap.id)
    emit({ t: 'turn.routed', kind: routed.kind, capability: cap.id })

    // 2. one ContextAssembler, permission-aware, under a token budget
    const history = envelope.input.type === 'text' ? envelope.input.history ?? [] : []
    const context = assembleTurnContext({ principal: deps.principal, history, schema: deps.schema, extra: deps.extraContext })
    trace.attr('tokens', context.tokens)
    const ctx: TurnContext = { request, context, emit, delta: deps.onDelta }

    // the capability parses its own input; free text is turned into one by the text entry
    let raw: unknown
    if (envelope.input.type === 'text') {
      if (!cap.fromText) throw new TurnError(500, 'no_text_entry', `${cap.id} cannot take free text.`, turnId)
      raw = cap.fromText({ text: envelope.input.text, history: context.history, discussOnly: envelope.input.discussOnly, fullAccess: envelope.input.fullAccess, writeOnly: envelope.input.writeOnly, timezone: envelope.input.timezone })
    } else raw = envelope.input.args
    const parsed = cap.input.safeParse(raw)
    if (!parsed.success) throw new TurnError(422, 'validation_failed', `Invalid input for ${cap.id}: ${parsed.error.issues[0]?.message ?? 'bad input'}.`, turnId)
    let input = parsed.data
    const effect = effectOf(cap, input)
    const approval = approvalOf(cap, input)
    trace.attr('effect', effect)

    // 5. gate: default deny, before anything runs
    const args = (envelope.input.type === 'capability' ? envelope.input.args : {}) as { planHash?: unknown; decision?: unknown }
    const direct = envelope.input.type === 'capability'
    const gate = (confirmation?: 'preview' | 'verified') => {
      const verdict = authorize(gateInput(request, cap, input, { confirmation, direct, planHash: typeof args.planHash === 'string' ? args.planHash : undefined, decision: typeof args.decision === 'string' ? args.decision : undefined }))
      trace.attr('gate', verdict.rule)
      trace.attr('gateAllowed', verdict.allow)
      if (!verdict.allow) {
        emit({ t: 'gate.denied', capability: cap.id, rule: verdict.rule, reason: verdict.reason })
        throw new TurnError(403, 'policy_denied', verdict.reason, turnId)
      }
      emit({ t: 'gate.allowed', capability: cap.id, effect, rule: verdict.rule, approval })
    }
    const needsToken = effect !== 'read' && approval === 'token'
    gate(needsToken ? 'preview' : undefined)

    // 5b. a write that needs a confirmation: preview first; it runs only with a token this server signed for this exact preview
    let unapprovedRead = false
    if (needsToken) {
      if (!cap.preview) throw new TurnError(500, 'no_preview', `${cap.id} cannot show what it would change, so it cannot run.`, turnId)
      const { confirmation: token, ...bound } = input as Record<string, unknown>
      input = bound
      const binding = { principalId: request.principal.id, workspaceId: request.workspaceId, capability: cap.id, args: bound }
      const claims = token === undefined ? undefined : await approvals(deps, turnId, (c) => c.verify(String(token), binding))
      const p = await cap.preview(ctx, input)
      const finish = (output: unknown): TurnResult => {
        emit({ t: 'turn.done', turnId })
        trace.end(true)
        return { turnId, traceId: trace.traceId, kind: routed.kind, capability: cap.id, effect, output, replayed: false, events, context: pick(context) }
      }
      // it was possible when they approved it and is not any more (or it was already done): refused, never half-explained as a result
      if (p.kind === 'blocked' && claims) throw new TurnError(409, 'approval_stale', 'This can no longer be done as you reviewed it, so nothing was done. Look at the new preview first.', turnId)
      if (p.kind === 'blocked') return finish(p.output)
      if (p.kind === 'free') unapprovedRead = true // the adapter still refuses to write without ctx.approved
      else if (!claims) {
        const approval = await approvals(deps, turnId, (c) => c.issue({ ...binding, preview: p.preview }))
        emit({ t: 'approval.required', planId: turnId, effects: [effect] })
        return finish({ ok: true, needsConfirmation: true, message: `${p.preview.title}. Nothing has been changed yet: approve it to apply it.`, approval })
      } else {
        if (claims.preview !== previewHash(p.preview)) throw new TurnError(409, 'approval_stale', 'This changed after you reviewed it, so nothing was done. Look at the new preview and approve again.', turnId)
        gate('verified')
        await approvals(deps, turnId, (c) => c.consume(claims, turnId))
        ctx.approved = p.preview
        ctx.approvedId=claims.jti
      }
    }

    // 6. run with an idempotency key (every non-read step), verify, compensate
    let replayed = false
    let key: string | undefined
    if (effect !== 'read' && !unapprovedRead) {
      key = stepKey([request.tenantId, cap.id, cap.idempotencyKey(input, request)])
      const claim = await deps.idempotency.claim(request.tenantId, key, turnId, cap.id)
      if (!claim.claimed) {
        if (claim.status === 'done') {
          replayed = true
          emit({ t: 'step.replayed', stepId: cap.id, detail: { firstTurn: claim.turnId } })
          trace.attr('replayed', true)
          emit({ t: 'turn.done', turnId })
          trace.end(true, { replayed: true })
          return { turnId, traceId: trace.traceId, kind: routed.kind, capability: cap.id, effect, output: claim.result, replayed, events, context: pick(context) }
        }
        throw new TurnError(409, 'turn_in_progress', 'This change is already being applied. Check its status in a moment.', turnId, true)
      }
    }
    emit({ t: 'step.started', stepId: cap.id })
    let output: unknown
    try {
      output = await cap.run(ctx, input)
      if (effect !== 'read' && cap.verify) {
        const v = await cap.verify(ctx, input, output)
        if (!v.ok) {
          emit({ t: 'step.failed', stepId: cap.id, detail: { verify: v.problem } })
          if (cap.compensate) { await cap.compensate(ctx, input, output); emit({ t: 'step.compensated', stepId: cap.id }) }
          throw new TurnError(502, 'verification_failed', v.problem ?? 'The change could not be confirmed.', turnId)
        }
        emit({ t: 'step.verified', stepId: cap.id })
        trace.attr('verified', true)
      }
    } catch (e) {
      if (key) await deps.idempotency.finish(request.tenantId, key, 'failed', null).catch(() => undefined)
      if (e instanceof TurnError) throw e
      emit({ t: 'step.failed', stepId: cap.id, detail: { error: e instanceof Error ? e.message : 'failed' } })
      throw e
    }
    // the work is done and true whether or not this note is kept: failing the turn here would call a sent email or a saved change a failure.
    // A repeat stays harmless without it, because the approval was used up before the work began
    if (key) await deps.idempotency.finish(request.tenantId, key, 'done', output).catch((e: unknown) => console.warn('[genius] the result of a finished turn could not be stored', turnId, e instanceof Error ? e.message : 'unknown'))

    // 7. persist and close
    emit({ t: 'turn.done', turnId })
    trace.end(true)
    return { turnId, traceId: trace.traceId, kind: routed.kind, capability: cap.id, effect, output, replayed, events, context: pick(context) }
  } catch (e) {
    if (e instanceof TurnError) throw fail(e)
    emit({ t: 'turn.error', turnId })
    trace.end(false, { error: e instanceof Error ? e.message.slice(0, 200) : 'error', [ATTR.turnId]: turnId })
    tagTrace(e, trace.traceId)
    throw e
  }
}

/** every approval step fails closed: no authority wired in means no write */
async function approvals<T>(deps: TurnDeps, turnId: string, f: (c: ConfirmationAuthority) => Promise<T>): Promise<T> {
  if (!deps.confirm) throw new TurnError(503, 'setup_required', 'Changes cannot be approved on this server yet. Nothing was changed.', turnId)
  try { return await f(deps.confirm) } catch (e) {
    if (e instanceof ConfirmationError) throw new TurnError(e.status, e.code, e.message, turnId)
    throw e
  }
}

const pick = (c: AssembledTurnContext) => ({ sources: c.sources, tokens: c.tokens, injectionFlags: c.injectionFlags, dropped: c.dropped })
