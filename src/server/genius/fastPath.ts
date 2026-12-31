import { contextualEmailRequest } from '#/genius/intelligence/conversationContinuity'
import { FAST_CLASSIFY_MAX_CHARS, boundedHistoryText } from '#/genius/intelligence/promptPurifier'
import { nativeSchemaDirective } from '#/genius/intelligence/schemaIntent'
import { RECIPIENT_CONTEXT_MARK } from '#/genius/intelligence/recipientReply'
import { requestsWorkflowDefinition } from '#/genius/intelligence/workflowIntent'
import {apps} from '#/genius/integrations'
import {mentionsIntegration} from '#/genius/integrations'
import type { ExecutionManager } from '#/genius/exec/manager'
import { isChatAction } from '#/genius/intelligence/chatAction'
import { pointsAtRecords } from '#/genius/intelligence/recordSet'
import { STATE_MARK } from '#/genius/intelligence/workState'
import { isCrmBuild } from '#/genius/build/discovery'
import { isRecordList } from '#/genius/build/recordList'
import { vagueGoal } from '#/genius/intelligence/vague'
import { toActivity, type ActivityEvent, type TurnEnvelope, type TurnEvent } from '#/genius/turn/contracts'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { runTurn, traceIdOf, TurnError } from '#/genius/turn/runTurn'
import { readServerEnv } from '#/genius/server/env'
import { classifyIntent, type Intent } from '#/server/ai/fast'
import type { CrmCtx } from '#/server/crm/context'
import { missingForAi } from '#/server/env'
import { ApiError } from '#/server/http'
import { chatRegistry, fallbackLane, mayNeedWorkspace, ruleLane, workLane } from './chatLane'
import { Behind } from './turnCost'
import type { Timings } from './turnTiming'
import type { handleTurn } from './turn'

/**
 * Intent-driven lazy hydration. A text turn is routed FIRST, before anything loads:
 *   1. rules (chatLane.ts, no model call): an obvious conversational message that points at nothing in the workspace is CHAT;
 *   2. otherwise a one-word model call on the raw message and the last two lines, needing no database;
 *   3. if that cannot answer in time, the rules decide again, conservatively: conversation is CHAT, anything else is FULL.
 * Then:
 *   CHAT   no workspace lookup, no schema, no tools, no journal write before the answer, and nothing from the execution binding
 *          (turn.ts) is used: it streams from the fast model through runTurn against a registry holding only chat.reply (so it
 *          still passes the gate and is traced) and is journaled after the last token;
 *   READ / MUTATE / FULL   the full path, hydrating the workspace as before (membership, schema snapshot, tools, approvals).
 * The rules never route anything to a write: a wrong guess there can only make a turn slower, never let it change data.
 *
 * Every stream ends with exactly one terminal event (done, result or error). Between them, `activity` events report what really
 * happened (the classify and context stages, then runTurn's own events) in the safe shape of contracts.ts.
 */
export type StreamEvent =
  /** sent first by the endpoint: the request arrived and the session is good, with how long that took here (turnTiming.ts) */
  | { t: 'received'; took: Timings }
  | { t: 'route'; intent: Intent | 'FULL'; ms: number }
  | { t: 'delta'; text: string }
  | { t: 'activity'; ev: ActivityEvent }
  | { t: 'done'; data: Record<string, unknown> }
  | { t: 'result'; data: Record<string, unknown> }
  | { t: 'hb' }
  | { t: 'error'; status: number; code: string; message: string; retryable?: boolean; turnId?: string; traceId?: string; connectSlugs?: string[] }

export interface FastDeps {
  classify?: (message: string, recent: string[]) => Promise<Intent | null>
  /** the full path (handleTurn), passed in by the endpoint so this module never imports the execution binding itself */
  handle?: typeof handleTurn
  now?: () => number
  heartbeatMs?: number
  execs?: ExecutionManager
  /** the journal for a CHAT turn, made only after its last token (the endpoint passes execManagerFor) */
  execsFor?: () => ExecutionManager | Promise<ExecutionManager>
  request?: Request
}

/** a tiny push-pull queue so a callback-style producer (deltas) can be consumed as an async generator */
function queue<T>() {
  const items: T[] = []; let wake: (() => void) | null = null; let closed = false
  return {
    push(x: T) { if (!closed) { items.push(x); wake?.(); wake = null } },
    close() { closed = true; wake?.(); wake = null },
    async *drain(): AsyncGenerator<T> {
      for (;;) {
        while (items.length) yield items.shift()!
        if (closed) return
        await new Promise<void>((r) => { wake = r })
      }
    },
  }
}

/** the last two things that were SAID before this message: the record of what was done is not one of them, nor is the message itself */
export const recentOf = (e: TurnEnvelope): string[] => {
  if (e.input.type !== 'text') return []
  const now = e.input.text.trim()
  const said = (e.input.history ?? []).filter((l) => !l.replace(/^assistant:\s*/i, '').startsWith(STATE_MARK))
  const last=said.at(-1)
  if(last&&/^user:\s*/i.test(last)&&[now,now.slice(0,800).trim(),boundedHistoryText(now,5500).trim()].includes(last.replace(/^user:\s*/i,'').trim())) said.pop()
  return said.slice(-2)
}

const SETUP = new Set(['setup_required', 'ai_not_configured', 'database_not_ready', 'signing_not_configured'])
/** a model provider failure, recognised from the shape of the errors src/server/ai raises (never shown to the person) */
const PROVIDER = /\bmodel \d{3}\b|empty answer|assistant could not answer|generativelanguage|gemini|quota|resource.?exhausted/i
const DATABASE = /\bpostg|PGRST|supabase|\bZD\d{3}\b|deadlock|could not serialize|connection (?:reset|closed|refused)|ECONN/i
const INVALID = /ZodError|JSON at position|Unexpected (?:token|end of JSON)|invalid_type/i
const TIMEOUT = /abort|time(d)?\s?out|deadline/i

/** the one error event a failure becomes: a stable code, a plain message with no internals, and whether retrying can help */
export function failure(e: unknown): Extract<StreamEvent, { t: 'error' }> {
  const traceId = traceIdOf(e)
  if (e instanceof TurnError) return { t: 'error', status: e.status, code: e.code, message: e.message, retryable: e.retryable, turnId: e.turnId, traceId }
  if (e instanceof ApiError) {
    const retryable = !SETUP.has(e.code) && (e.status === 429 || e.status >= 502 || e.code === 'db_error' || e.code === 'db_timeout')
    const connectSlugs=e.code==='not_connected'&&Array.isArray(e.extra.connectSlugs)?[...new Set(e.extra.connectSlugs.filter((v):v is string=>typeof v==='string'&&apps.some(a=>a.slug===v)))].slice(0,8):undefined
    return { t: 'error', status: e.status, code: e.code, message: e.message, retryable, traceId, ...(connectSlugs?.length?{connectSlugs}:{}) }
  }
  const msg = e instanceof Error ? `${e.name} ${e.message}` : ''
  if (TIMEOUT.test(msg)) return { t: 'error', status: 504, code: 'ai_timeout', message: 'The AI model took too long to answer. Nothing was changed.', retryable: true, traceId }
  if (PROVIDER.test(msg)) return { t: 'error', status: 502, code: 'ai_provider_error', message: 'The AI model could not answer right now. Nothing was changed.', retryable: true, traceId }
  // a stage says what it was doing; the internal reason stays in the logs under the trace id
  if (DATABASE.test(msg)) return { t: 'error', status: 503, code: 'db_error', message: 'The database did not answer properly, so I stopped. If you had approved a change, its card shows what was saved. Try again in a moment.', retryable: true, traceId }
  if (INVALID.test(msg)) return { t: 'error', status: 422, code: 'plan_invalid', message: 'The plan that came back was not usable, so it was not shown and nothing was changed. Try again, or ask for one thing at a time.', retryable: true, traceId }
  return { t: 'error', status: 500, code: 'internal_error', message: 'I hit an internal problem before a plan was ready. Nothing new was changed. Try again; if it keeps happening, send the details below to support.', retryable: true, traceId }
}
const shape = (r: Awaited<ReturnType<typeof handleTurn>>) => ({ ...(r.output as Record<string, unknown>), turn: { id: r.turnId, traceId: r.traceId, kind: r.kind, capability: r.capability, replayed: r.replayed } })

/**
 * A conversational reply that finished, kept briefly by request id: the same request sent again (a retry after the connection
 * dropped mid-answer) gets the same reply back instead of a second model call. In-process only; a CHAT turn never writes anything.
 */
interface ChatReply { text: string; data: Record<string, unknown>; until: number }
const CHAT_TTL_MS = 10 * 60_000
const chatReplies = new Map<string, ChatReply>()
const chatInflight = new Map<string, Promise<ChatReply | null>>()
const keyOf = (ctx: CrmCtx, e: TurnEnvelope) => (e.requestId ? `${ctx.userId}:${e.workspaceId}:${e.requestId}` : null)
function remember(key: string, r: ChatReply) {
  const t = Date.now()
  for (const [k, v] of chatReplies) if (v.until < t) chatReplies.delete(k)
  if (chatReplies.size >= 500) chatReplies.delete(chatReplies.keys().next().value!)
  chatReplies.set(key, r)
}
/** tests only */
export const forgetChatReplies = () => { chatReplies.clear(); chatInflight.clear() }

export async function* turnEvents(ctx: CrmCtx, envelope: TurnEnvelope, d: FastDeps = {}): AsyncGenerator<StreamEvent> {
  const now = d.now ?? Date.now
  const t0 = now()
  const ms = () => now() - t0
  const handler = async (): Promise<typeof handleTurn> => {
    if (!d.handle) throw new ApiError(500, 'not_configured', 'The full turn path is not wired to this stream.', { details: {} })
    return d.handle
  }
  const activity = (q: { push: (x: StreamEvent) => void }) => (e: TurnEvent) => { const ev = toActivity(e, ms()); if (ev) q.push({ t: 'activity', ev }) }
  const full = async function* (intent: Intent | 'FULL'): AsyncGenerator<StreamEvent> {
    yield { t: 'route', intent, ms: ms() }
    const q = queue<StreamEvent>()
    const beat = setInterval(() => q.push({ t: 'hb' }), d.heartbeatMs ?? 4000)
    const behind = envelope.input.type === 'text' ? new Behind() : undefined
    const work = handler().then((handle) => handle(ctx, envelope, { request: d.request, execs: d.execs, ...(behind ? { behind } : {}), onEvent: activity(q), onStage: (s) => q.push({ t: 'activity', ev: { t: 'stage', ms: ms(), ...s } }) }))
      .then((r) => q.push({ t: 'result', data: shape(r) }), (e) => q.push(failure(e))).finally(() => { clearInterval(beat); q.close() })
    for await (const ev of q.drain()) yield ev
    await work
    // the person has the answer; the stream stays open while the journal is finished, so the worker is not stopped before it
    await behind?.flush()
  }

  // anything that is not free text addresses a known capability: no routing to do
  if (envelope.input.type !== 'text') { yield* full('FULL'); return }
  // A context proof is opaque server-only metadata. Never send it to the fast classifier or chat model.
  if (envelope.input.text.includes(RECIPIENT_CONTEXT_MARK)) { yield* full('FULL'); return }

  // Context-dependent provider choices belong to the full approval-aware path, never the tool-less lane.
  if (contextualEmailRequest(envelope.input.text, envelope.input.history ?? [], envelope.input.discussOnly) !== envelope.input.text) { yield* full('FULL'); return }

  // Explicit rule definitions always enter the approval-aware registry, never a model-only chat reply.
  if (/^\s*(simulate\s+)?sales rule:/i.test(envelope.input.text)) { yield* full('FULL'); return }

  // Bypass the cheap classifier for long messages rather than classify a truncated prefix.
  if (envelope.input.text.length > FAST_CLASSIFY_MAX_CHARS) { yield* full('FULL'); return }

  // 1. route on the raw message, before anything is loaded: rules, then the model router, then the rules again as the fallback
  const lane = { text: envelope.input.text, history: envelope.input.history, discussOnly: envelope.input.discussOnly }
  // an instruction to change a record, send an email or book a meeting is never answered by the tool-less chat lane
  // and a CRM to build starts with the builder's own questions
  let intent: Intent | null = nativeSchemaDirective(lane.text) ? (lane.discussOnly ? 'READ' : 'MUTATE') : !lane.discussOnly && requestsWorkflowDefinition(lane.text)?'MUTATE':mentionsIntegration(lane.text)?'READ':isChatAction(lane.text, { discussOnly: lane.discussOnly }) || (!lane.discussOnly && (isRecordList(lane.text) || isCrmBuild(lane.text))) ? 'MUTATE' : vagueGoal(lane.text) || pointsAtRecords(lane.text, envelope.input.focus) ? 'READ' : (workLane(lane) ?? ruleLane(lane))
  if (intent === 'MUTATE' || intent === 'READ') yield { t: 'activity', ev: { t: 'stage', ms: ms(), stage: 'classify', status: 'done', detail: `${intent} (rules)` } }
  else if (intent) yield { t: 'activity', ev: { t: 'stage', ms: ms(), stage: 'classify', status: 'done', detail: 'CHAT (rules)' } }
  else if (!missingForAi(ctx.config).length) {
    yield { t: 'activity', ev: { t: 'stage', ms: ms(), stage: 'classify', status: 'running' } }
    intent = await (d.classify ?? ((m, r) => classifyIntent(ctx.config.ai, { message: m, recent: r }, { model: (readServerEnv().GENIUS_MODEL_FAST ?? '').trim() || undefined })))(envelope.input.text, recentOf(envelope)).catch(() => null)
    if (!intent) intent = fallbackLane(lane)
    yield { t: 'activity', ev: { t: 'stage', ms: ms(), stage: 'classify', status: 'done', detail: intent ?? 'FULL' } }
  }
  if (intent !== 'CHAT') { yield* full(intent ?? 'FULL'); return }

  // 2. CHAT: zero hydration. runTurn still gates and traces it; nothing else is read first.
  yield { t: 'route', intent, ms: ms() }
  const key = keyOf(ctx, envelope)
  // the same request again: wait for the run already answering it, then hand back its reply (no second model call)
  if (key && chatInflight.has(key)) await chatInflight.get(key)!.catch(() => null)
  const kept = key ? chatReplies.get(key) : undefined
  if (kept && kept.until > Date.now()) {
    yield { t: 'delta', text: kept.text }
    yield { t: 'done', data: { ...kept.data, turn: { ...(kept.data.turn as object), replayed: true } } }
    return
  }
  const q = queue<StreamEvent>()
  const beat = setInterval(() => q.push({ t: 'hb' }), d.heartbeatMs ?? 4000)
  const text = envelope.input.text
  const history = envelope.input.history ?? []
  const registry = chatRegistry(ctx, { mayDefer: mayNeedWorkspace(lane), onRetry: (n) => q.push({ t: 'activity', ev: { t: 'stage', ms: ms(), stage: 'model', status: 'running', detail: `model ${n}` } }) })
  const turn = runTurn({ surface: envelope.surface, workspaceId: envelope.workspaceId, threadId: envelope.threadId, traceparent: envelope.traceparent, input: { type: 'capability', capability: 'chat.reply', args: { message: text, history: history.slice(-10) } } }, {
    registry, principal: { kind: 'user', id: ctx.userId, permissions: [] }, idempotency: new MemoryIdempotency(), onDelta: (s) => q.push({ t: 'delta', text: s }), onEvent: activity(q),
  }).then((r) => ({ ok: true as const, r }), (e) => ({ ok: false as const, e })).finally(() => { clearInterval(beat); q.close() })
  // stored before the in-flight entry is released, so a copy waiting on it always finds the reply
  const settled = turn.then((res): ChatReply | null => {
    if (!res.ok || (res.r.output as { needsWorkspace?: true }).needsWorkspace) return null
    const reply = { text: String((res.r.output as { response?: unknown }).response ?? ''), data: shape(res.r as never), until: Date.now() + CHAT_TTL_MS }
    if (key) remember(key, reply)
    return reply
  })
  if (key) { chatInflight.set(key, settled); void settled.finally(() => chatInflight.delete(key)) }
  for await (const ev of q.drain()) yield ev
  const res = await turn
  if (!res.ok) { yield failure(res.e); return }
  // The only way on from here, and only for a message that pointed at their own data (mayNeedWorkspace): nothing was shown, so the full path
  // answers it. A reply that was written ends the turn.
  if ((res.r.output as { needsWorkspace?: true }).needsWorkspace) { yield* full('FULL'); return }
  const reply = (await settled)!
  yield { t: 'done', data: reply.data }
  // journaled AFTER the last token: the person never waits on it, and it never blocks the answer
  try {
    const m = d.execs ?? (await d.execsFor?.())
    if (!m) return
    await m.run({ workspaceId: envelope.workspaceId, kind: 'turn', ref: res.r.turnId, maxAttempts: 1 }, async (c) => { await c.event('turn', { surface: envelope.surface, principal: 'user', fast: true }) })
  } catch { /* the journal is best effort here */ }
}
