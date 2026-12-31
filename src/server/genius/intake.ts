import { z } from 'zod'
import { TurnEnvelope } from '#/genius/turn/contracts'
import { MAX_ATTEMPTS, MAX_PAYLOAD_CHARS, RpcIntake, processEvent, secretMatches, type IntakeEvent, type IntakeSource, type IntakeStore } from '#/genius/turn/intake'
import { adminClient, userClient } from '#/server/context'
import { liveTokenDeps, mintOwnerToken } from '#/server/execution/ownerToken'
import type { CrmCtx } from '#/server/crm/context'
import { CrmRepository } from '#/server/crm/repository'
import { primeRuntimeConfig, readConfig } from '#/server/env'
import { ApiError } from '#/server/http'
import { execManagerFor } from './execs'
import { handleTurn, principalFor } from './turn'
import type { ExecutionManager } from '#/genius/exec/manager'

/** Intake accepts capability envelopes only: a webhook can never talk its way into a plan with free text. */
export const IntakeEnvelope = TurnEnvelope.refine((e) => e.input.type === 'capability' && (e.surface === 'automation' || e.surface === 'integration'), 'Intake takes a capability on the automation or integration surface.')
const Id = z.string().regex(/^[a-z0-9_-]{3,40}$/)
const Delivery = z.string().min(1).max(120)

export const intakeStore = (): IntakeStore => new RpcIntake(adminClient(readConfig()) as never)

/** the verified source for a request: its id header plus a bearer secret that hashes to the stored hash */
export async function authenticateSource(request: Request, store: IntakeStore): Promise<IntakeSource> {
  const id = Id.safeParse(request.headers.get('x-genius-source') ?? '')
  const secret = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
  const source = id.success ? await store.source(id.data) : null
  // the same answer for an unknown source and a wrong secret: no way to probe which ids exist
  if (!source || !(await secretMatches(source, secret))) throw new ApiError(401, 'unauthorized', 'Unknown source or wrong secret.', { details: {} })
  return source
}

/** a repository that is the OWNER (see mintOwnerToken) */
export async function ownerCtx(source: Pick<IntakeSource, 'id' | 'owner_user_id'>): Promise<CrmCtx> {
  await primeRuntimeConfig()
  const config = readConfig()
  const token = await mintOwnerToken(source, liveTokenDeps(config))
  return { config, userId: source.owner_user_id, repo: new CrmRepository(userClient(config, token)) }
}

/** who a system-side turn acts for, and under which principal id */
export interface Actor { ownerUserId: string; workspaceId: string; principalId: string; sourceId: string; kind?: 'system' | 'agent'; allow?: string[] }

/** run one envelope through runTurn as a non-human principal acting for its owner; the gate forbids every write */
export async function runAsOwner(a: Actor, envelope: z.infer<typeof IntakeEnvelope>) {
  if (envelope.workspaceId !== a.workspaceId) throw new Error('envelope addresses another workspace')
  const ctx = await ownerCtx({ id: a.sourceId, owner_user_id: a.ownerUserId, workspace_id: a.workspaceId } as IntakeSource)
  const owner = await principalFor(ctx, a.workspaceId)
  return handleTurn(ctx, envelope, { principal: { kind: a.kind ?? 'system', id: a.principalId, permissions: owner.permissions, ...(a.allow ? { allow: a.allow } : {}) } })
}

/** run one delivery as a system principal; the owner's permissions only inform context */
export async function runDelivery(e: Pick<IntakeEvent, 'source_id' | 'workspace_id' | 'payload'>, source: IntakeSource) {
  if (source.workspace_id !== e.workspace_id) throw new Error('source does not belong to this workspace')
  return runAsOwner({ ownerUserId: source.owner_user_id, workspaceId: source.workspace_id, principalId: `intake:${source.id}`, sourceId: source.id }, IntakeEnvelope.parse(e.payload))
}

/**
 * One delivery as a journaled Execution: the same lifecycle, deadline and journal as every other runtime. The outbox keeps owning
 * retries and backoff, so the execution gets the same attempt budget and an outcome that is not success becomes an error for it.
 */
export async function runDeliveryJournaled(e: IntakeEvent, source: IntakeSource, m: ExecutionManager = execManagerFor()) {
  let turnId = ''
  try {
    const out = await m.run({ workspaceId: e.workspace_id, kind: 'intake', ref: e.id, maxAttempts: MAX_ATTEMPTS, deadlineS: 6 * 3600 }, async (c) => {
      await c.throwIfStopped()
      await c.event('delivery', { source: e.source_id, delivery: e.delivery_id, attempt: e.attempts })
      turnId = (await runDelivery(e, source)).turnId
    })
    if (out.state === 'succeeded' || out.replayed) return { turnId }
    throw new Error(out.error ?? `execution ${out.state}`)
  } catch (err) {
    // the journal being down must not stop deliveries
    if (err instanceof Error && /execution store unavailable/.test(err.message)) return { turnId: (await runDelivery(e, source)).turnId }
    throw err
  }
}

/** POST /api/genius/turn with x-genius-source: store the delivery (idempotent), then try it once now */
export async function receive(request: Request, raw: unknown, store: IntakeStore = intakeStore()) {
  const source = await authenticateSource(request, store)
  const delivery = Delivery.safeParse(request.headers.get('x-delivery-id') ?? '')
  if (!delivery.success) throw new ApiError(400, 'delivery_id_required', 'Send a unique x-delivery-id so a retry is never run twice.', { details: {} })
  if (JSON.stringify(raw).length > MAX_PAYLOAD_CHARS) throw new ApiError(413, 'too_large', 'That delivery is too large.', { details: {} })
  const parsed = IntakeEnvelope.safeParse(raw)
  if (!parsed.success) throw new ApiError(422, 'validation_failed', parsed.error.issues[0]?.message ?? 'Bad envelope.', { details: {} })
  if (parsed.data.workspaceId !== source.workspace_id) throw new ApiError(403, 'forbidden', 'This source cannot address that workspace.', { details: {} })
  const q = await store.enqueue(source.id, delivery.data, source.workspace_id, parsed.data)
  if (!q.queued) return { ok: true, queued: false, duplicate: true, eventId: q.event_id, status: q.status, turnId: q.turn_id ?? undefined }
  const [claimed] = await store.claim(q.event_id, 1)
  const status = claimed ? await processEvent(store, claimed, (ev) => runDeliveryJournaled(ev, source)) : q.status
  return { ok: true, queued: true, eventId: q.event_id, status, retry: status === 'retry' ? true : undefined }
}

/** retry what is due: called by the scheduler through /api/queue-drain */
export async function drainIntake(store: IntakeStore = intakeStore(), limit = 10) {
  const due = await store.claim(null, limit)
  const sources = new Map<string, IntakeSource | null>()
  const out = { claimed: due.length, done: 0, retry: 0, dead: 0 }
  for (const e of due) {
    if (!sources.has(e.source_id)) sources.set(e.source_id, await store.source(e.source_id))
    const src = sources.get(e.source_id)
    const st = await processEvent(store, e, async (ev) => {
      if (!src) throw new Error('source disabled or removed')
      return runDeliveryJournaled(ev, src)
    })
    if (st === 'done') out.done++
    else if (st === 'dead') out.dead++
    else out.retry++
  }
  return out
}
export { JWT_TTL_SECONDS, mintOwnerToken, type TokenDeps } from '#/server/execution/ownerToken'
