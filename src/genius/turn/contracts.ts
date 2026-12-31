import { z } from 'zod'
import { ChatRef } from '#/genius/threads/contracts'
import { MAX_FOCUS, RecordSet } from '#/genius/intelligence/recordSet'

/**
 * ADR-001 contracts: a request, a capability, an event stream. The client sends requests and renders events; it holds no routing.
 * Nothing here imports a domain module: capabilities are bound to the domain in src/server/genius/turn.ts.
 */
export const SURFACES = ['chat', 'studio', 'crm', 'automation', 'integration'] as const
export type Surface = (typeof SURFACES)[number]

export const KINDS = ['converse', 'read', 'schema_change', 'build', 'automate', 'compound'] as const
export type TurnKind = (typeof KINDS)[number]

export type Effect = 'read' | 'write' | 'external'
/**
 * How a write is authorised, always by a person and never a system principal:
 *  - `planHash`: the exact plan hash they reviewed
 *  - `token`: a server-signed, single-use confirmation of the exact preview they were shown (confirmation.ts)
 *  - `user`: their own click on one of the few control actions listed in policy.ts DIRECT_USER_ACTIONS
 *  - `none`: reads only
 */
export type ApprovalMode = 'none' | 'planHash' | 'token' | 'user'

/** one change, in words a person can check, exactly as it will be made */
export interface ActionItem {
  id: string
  tool: string
  summary: string
  destructive: boolean
  external?: boolean
  /** the record it changes, at the version the person was shown */
  recordId?: string
  recordVersion?: number
  /** An opaque native connector account fingerprint; included in the signed preview. */
  connectionRef?: string
  changes: { label: string; before: string; after: string }[]
}
export interface ActionPreview { title: string; items: ActionItem[]; /** Optional provider input-schema fingerprint, signed with the exact preview. */ toolContract?: string }
/** a proposed change waiting for a person: send `args` back to `capability` with `confirmation: token` to run it */
export interface PendingApproval { capability: string; args: Record<string, unknown>; token: string; expiresAt: string; preview: ActionPreview }

/** `free`: nothing here needs approval; `blocked`: it cannot be done, and this output says why */
export type PreviewResult<O = unknown> = { kind: 'free' } | { kind: 'blocked'; output: O } | { kind: 'approve'; preview: ActionPreview }

export interface Principal {
  /** `system` (webhook, schedule) and `agent` (an independent agent identity) are never a human: they cannot write or approve */
  kind: 'user' | 'system' | 'agent'
  id: string
  /** the workspace permissions the database reported for this principal (never taken from the client) */
  permissions: string[]
  /** an agent may call only these capability ids (default: no restriction beyond the gate) */
  allow?: string[]
}

const WsId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)

/**
 * What the browser (or a webhook adapter) may send. There is NO turnId here: the server issues it at admission, so a client can
 * neither choose nor replay one. `capability` names the transport operation; free text is routed on the server by kind.
 */
export const TurnEnvelope = z.object({
  surface: z.enum(SURFACES),
  workspaceId: WsId,
  threadId: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/).optional(),
  /** propagated W3C trace context from the browser */
  traceparent: z.string().max(100).optional(),
  /** the CLIENT's retry key (never an identity): the same request sent again after a dropped connection resumes or replays the same execution instead of starting over */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  /** answer as a stream of events (newline-delimited JSON): route first, then text as it is written */
  stream: z.boolean().optional(),
  /** the saved conversation this message belongs to (streamed turns); without it the turn is answered and nothing is stored */
  chat: ChatRef.optional(),
  /** `text` turns are routed by the server; the others resume or address one known capability */
  input: z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(40000), history: z.array(z.string().max(6000)).max(10).optional(), discussOnly: z.boolean().optional(), fullAccess: z.boolean().optional(), writeOnly: z.boolean().optional(), /** the person's IANA time zone */ timezone: z.string().max(60).optional(), /** the records earlier answers were about, oldest first. Only a pointer: every one is read again as this person */ focus: z.array(RecordSet).max(MAX_FOCUS).optional() }).strict(),
    z.object({ type: z.literal('capability'), capability: z.string().regex(/^[a-z]+\.[A-Za-z]+$/).max(40), args: z.record(z.string(), z.unknown()) }).strict(),
  ]),
}).strict()
export type TurnEnvelope = z.infer<typeof TurnEnvelope>

export interface TurnRequest extends Omit<TurnEnvelope, 'traceparent' | 'stream'> {
  /** issued by the server, never the client */
  turnId: string
  tenantId: string
  principal: Principal
  traceparent?: string
}

export interface PlanStep { id: string; capability: string; effect: Effect }

/** Public, allowlisted intent and progress only. Never transport a prompt, reasoning trace, provider payload or raw user text. */
export const INTENT_MODES = ['question', 'once', 'recurring', 'simulation'] as const
export const INTENT_GOALS = ['conversation','read','search','analyze','report','dashboard','record','schema','calculate','workflow','integration','email','message','meeting','payment','verify','assign','task','other'] as const
export type IntentGoal = (typeof INTENT_GOALS)[number]
export type IntentMode = (typeof INTENT_MODES)[number]
export const TASK_PROGRESS_STATES = ['planned','running','done','failed','blocked'] as const
export type TaskProgressState = (typeof TASK_PROGRESS_STATES)[number]

export type TurnEvent =
  | { t: 'intent.understood'; mode: IntentMode; goals: IntentGoal[] }
  | { t: 'task.progress'; taskId: string; label: IntentGoal; status: TaskProgressState }
  | { t: 'turn.admitted'; turnId: string }
  | { t: 'turn.routed'; kind: TurnKind; capability: string }
  | { t: 'approval.required'; planId: string; effects: Effect[] }
  | { t: 'step.started' | 'step.verified' | 'step.failed' | 'step.replayed' | 'step.compensated'; stepId: string; detail?: unknown }
  | { t: 'gate.allowed'; capability: string; effect: Effect; rule: string; approval: ApprovalMode }
  | { t: 'gate.denied'; capability: string; rule: string; reason: string }
  | { t: 'turn.done' | 'turn.error'; turnId: string }

/**
 * What the browser may SEE of a running turn: a safe projection of TurnEvent plus the server's own pipeline stages, streamed as
 * `{ t: 'activity', ev }` lines. It carries ids, kinds and short policy reasons only: never model output, prompts, raw error
 * text, credentials or chain-of-thought. `ms` is the server's time since the stream opened.
 */
export const ACTIVITY_TYPES = ['intent.understood','task.progress','turn.admitted', 'turn.routed', 'gate.allowed', 'gate.denied', 'step.started', 'step.verified', 'step.failed', 'step.compensated', 'approval.required', 'turn.done', 'turn.error'] as const
export type ActivityType = (typeof ACTIVITY_TYPES)[number]
/** server stages that happen outside runTurn: classifying the message and hydrating the workspace */
/** `model`: the first model did not answer and another one is being asked (nothing was shown yet) */
export const STAGES = ['classify', 'context', 'model'] as const
export type Stage = (typeof STAGES)[number]

const Id = z.string().max(120)
const Short = z.string().max(200)
const EffectZ = z.enum(['read', 'write', 'external'])
export const ActivityEvent = z.discriminatedUnion('t', [
  z.object({ t: z.literal('intent.understood'), ms: z.number(), mode: z.enum(INTENT_MODES), goals: z.array(z.enum(INTENT_GOALS)).min(1).max(32) }),
  z.object({ t: z.literal('task.progress'), ms: z.number(), taskId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), label: z.enum(INTENT_GOALS), status: z.enum(TASK_PROGRESS_STATES) }),
  z.object({ t: z.literal('turn.admitted'), ms: z.number(), turnId: Id }),
  z.object({ t: z.literal('turn.routed'), ms: z.number(), kind: z.enum(KINDS), capability: Id }),
  z.object({ t: z.literal('gate.allowed'), ms: z.number(), capability: Id, effect: EffectZ, rule: Short, approval: z.enum(['none', 'planHash', 'token', 'user']) }),
  z.object({ t: z.literal('gate.denied'), ms: z.number(), capability: Id, rule: Short, reason: Short }),
  z.object({ t: z.enum(['step.started', 'step.verified', 'step.compensated']), ms: z.number(), stepId: Id }),
  z.object({ t: z.literal('step.failed'), ms: z.number(), stepId: Id, verification: z.boolean() }),
  z.object({ t: z.literal('approval.required'), ms: z.number(), planId: Id, effects: z.array(EffectZ).max(3) }),
  z.object({ t: z.enum(['turn.done', 'turn.error']), ms: z.number(), turnId: Id }),
  z.object({ t: z.literal('stage'), ms: z.number(), stage: z.enum(STAGES), status: z.enum(['running', 'done', 'failed']), detail: Short.optional() }),
])
export type ActivityEvent = z.infer<typeof ActivityEvent>

const clip = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** the safe projection of one runTurn event; null for events the browser does not need (a replayed step shows as its result) */
export function toActivity(e: TurnEvent, ms: number): ActivityEvent | null {
  switch (e.t) {
    case 'intent.understood': case 'task.progress': return parseActivity({ ...e, ms })
    case 'turn.admitted': case 'turn.done': case 'turn.error': return { t: e.t, ms, turnId: clip(e.turnId, 120) }
    case 'turn.routed': return { t: e.t, ms, kind: e.kind, capability: clip(e.capability, 120) }
    case 'gate.allowed': return { t: e.t, ms, capability: e.capability, effect: e.effect, rule: clip(e.rule), approval: e.approval }
    case 'gate.denied': return { t: e.t, ms, capability: e.capability, rule: clip(e.rule), reason: clip(e.reason) }
    case 'step.started': case 'step.verified': case 'step.compensated': return { t: e.t, ms, stepId: clip(e.stepId, 120) }
    // the failure detail can hold an internal error message: only whether it was a failed verification travels
    case 'step.failed': return { t: e.t, ms, stepId: clip(e.stepId, 120), verification: !!(e.detail && typeof e.detail === 'object' && 'verify' in e.detail) }
    case 'approval.required': return { t: e.t, ms, planId: clip(e.planId, 120), effects: e.effects.slice(0, 3) }
    default: return null
  }
}

/** parses one activity event from the wire; anything malformed or unknown is dropped, never guessed at */
export const parseActivity = (v: unknown): ActivityEvent | null => {
  const r = ActivityEvent.safeParse(v)
  return r.success ? r.data : null
}

export interface VerifyResult { ok: boolean; problem?: string }

export interface TurnContext {
  request: TurnRequest
  /** the token-budgeted, permission-filtered context: capabilities never assemble their own */
  context: AssembledTurnContext
  emit: (e: TurnEvent) => void
  /** stream a piece of the reply to the client as it is produced (only when the caller asked for a stream) */
  delta?: (text: string) => void
  /** the preview a person approved; set only by runTurn, after it verified and burned their token */
  approved?: ActionPreview
  approvedId?: string
}

export interface AssembledTurnContext {
  /** earlier chat lines kept within the token budget */
  history: string[]
  blocks: string[]
  sources: string[]
  tokens: number
  injectionFlags: string[]
  dropped: string[]
}

export interface Capability<I = unknown, O = unknown> {
  /** 'crm.ask' | 'studio.propose' ... */
  id: string
  /** the routing interface: reviewed and evaluated like code (see tests/genius-turn-descriptions.test.ts) */
  description: string
  input: z.ZodType<I>
  /** true when free text from the user may be routed here (exactly one text entry per surface and kind) */
  textEntry?: boolean
  /** the surfaces where that text entry applies (default: every surface the capability is on) */
  textSurfaces?: readonly Surface[]
  /** the surfaces and turn kinds this capability may serve */
  surfaces: readonly Surface[]
  kinds: readonly TurnKind[]
  /** the effect may depend on the input (a tool call is a read or a write) */
  effect: Effect | ((input: I) => Effect)
  approval: ApprovalMode | ((input: I) => ApprovalMode)
  /** builds the input from routed free text (text entries only) */
  fromText?(text: { text: string; history: string[]; discussOnly?: boolean; fullAccess?: boolean; writeOnly?: boolean; timezone?: string }): unknown
  run(ctx: TurnContext, input: I): Promise<O>
  /** required for approval `token`: works out what would change, and changes nothing */
  preview?(ctx: TurnContext, input: I): Promise<PreviewResult<O>>
  /** generalises the database read-back: ok=false triggers compensation */
  verify?(ctx: TurnContext, input: I, out: O): Promise<VerifyResult>
  /** undo for a failed multi-step write; run in reverse order */
  compensate?(ctx: TurnContext, input: I, out: O): Promise<void>
  /** stable per logical step: a replay with the same key never writes twice */
  idempotencyKey(input: I, req: TurnRequest): string
}

export const effectOf = <I>(c: Capability<I>, input: I): Effect => (typeof c.effect === 'function' ? c.effect(input) : c.effect)
export const approvalOf = <I>(c: Capability<I>, input: I): ApprovalMode => (typeof c.approval === 'function' ? c.approval(input) : c.approval)

/** at most this many capabilities are visible to any one route (Shopify: tool boundaries blur past ~20) */
export const MAX_CAPABILITIES_PER_ROUTE = 20
