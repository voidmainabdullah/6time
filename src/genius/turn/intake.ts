import type { RpcLike } from '#/server/execution/grants'

/**
 * Intake (ADR-001 phase 6): a webhook or schedule enters /api/genius/turn as a SYSTEM principal acting for the owner named on its
 * source. It can read and propose; the gate refuses every write, so a person still approves. Deliveries are an outbox: retried with
 * backoff, parked as `dead` after 5 attempts, and a repeated delivery id is never queued twice.
 */
export const MAX_ATTEMPTS = 5
export const JWT_TTL_SECONDS = 300
export const MAX_PAYLOAD_CHARS = 100_000

export interface IntakeSource { id: string; workspace_id: string; owner_user_id: string; secret_hash: string; label: string; enabled: boolean }
export interface IntakeEvent { id: string; source_id: string; delivery_id: string; workspace_id: string; payload: unknown; status: 'queued' | 'processing' | 'retry' | 'done' | 'dead'; attempts: number; next_attempt_at: string; last_error?: string | null; turn_id?: string | null }
export type Enqueued = { queued: boolean; event_id: string; status: IntakeEvent['status']; turn_id?: string | null }

export interface IntakeStore {
  source(id: string): Promise<IntakeSource | null>
  enqueue(sourceId: string, deliveryId: string, workspaceId: string, payload: unknown): Promise<Enqueued>
  claim(eventId: string | null, limit: number): Promise<IntakeEvent[]>
  finish(eventId: string, ok: boolean, error: string | null, turnId: string | null): Promise<IntakeEvent['status'] | null>
}

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('')
const enc = new TextEncoder()
export const sha256Hex = async (s: string) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)))
/** compare without leaking where two strings differ */
export function safeEqualStr(a: string, b: string): boolean {
  let d = a.length ^ b.length
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0)
  return d === 0
}
export async function secretMatches(source: Pick<IntakeSource, 'secret_hash'>, presented: string): Promise<boolean> {
  return !!presented && safeEqualStr(await sha256Hex(presented), source.secret_hash)
}
/** a new random source secret: show it once, store only its hash */
export function newSourceSecret(): string {
  return `gis_${hex(crypto.getRandomValues(new Uint8Array(24)).buffer)}`
}

const b64url = (b: ArrayBuffer | string) => btoa(typeof b === 'string' ? b : String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
/**
 * A 5-minute Supabase-style JWT for the owner (HS256). The database still enforces that owner's own permissions on every query:
 * nothing here bypasses row-level security. `genius_intake` marks the token's origin for auditing.
 */
export async function signOwnerJwt(o: { secret: string; userId: string; sourceId: string; now?: () => number }): Promise<string> {
  if (o.secret.length < 32) throw new Error('SUPABASE_JWT_SECRET is too short')
  const iat = Math.floor((o.now?.() ?? Date.now()) / 1000)
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64url(JSON.stringify({ aud: 'authenticated', role: 'authenticated', sub: o.userId, iat, exp: iat + JWT_TTL_SECONDS, app_metadata: { genius_intake: o.sourceId } }))
  const key = await crypto.subtle.importKey('raw', enc.encode(o.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return `${head}.${body}.${b64url(await crypto.subtle.sign('HMAC', key, enc.encode(`${head}.${body}`)))}`
}

export const backoffMinutes = (attempts: number) => 2 ** attempts

export class MemoryIntake implements IntakeStore {
  readonly sources = new Map<string, IntakeSource>()
  readonly events: (IntakeEvent & { lease?: number; due: number })[] = []
  constructor(private readonly now: () => number = Date.now) {}
  async source(id: string) { const s = this.sources.get(id); return s?.enabled ? s : null }
  async enqueue(sourceId: string, deliveryId: string, workspaceId: string, payload: unknown): Promise<Enqueued> {
    const hit = this.events.find((e) => e.source_id === sourceId && e.delivery_id === deliveryId)
    if (hit) return { queued: false, event_id: hit.id, status: hit.status, turn_id: hit.turn_id }
    const e = { id: `ev_${this.events.length + 1}`, source_id: sourceId, delivery_id: deliveryId, workspace_id: workspaceId, payload, status: 'queued' as const, attempts: 0, next_attempt_at: new Date(this.now()).toISOString(), due: this.now() }
    this.events.push(e)
    return { queued: true, event_id: e.id, status: 'queued' }
  }
  async claim(eventId: string | null, limit: number) {
    const t = this.now()
    const got = this.events.filter((e) => (eventId === null || e.id === eventId) && ((['queued', 'retry'].includes(e.status) && e.due <= t) || (e.status === 'processing' && (e.lease ?? 0) < t))).slice(0, Math.max(1, Math.min(limit, 20)))
    for (const e of got) { e.status = 'processing'; e.attempts++; e.lease = t + 120_000 }
    return got.map((e) => ({ ...e }))
  }
  async finish(eventId: string, ok: boolean, error: string | null, turnId: string | null) {
    const e = this.events.find((x) => x.id === eventId)
    if (!e) return null
    e.status = ok ? 'done' : e.attempts >= MAX_ATTEMPTS ? 'dead' : 'retry'
    e.last_error = error
    e.turn_id = turnId ?? e.turn_id
    if (e.status === 'retry') e.due = this.now() + backoffMinutes(e.attempts) * 60_000
    return e.status
  }
}

export class RpcIntake implements IntakeStore {
  constructor(private readonly db: RpcLike) {}
  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc(fn, args)
    if (error) throw new Error('intake store unavailable')
    return data as T
  }
  source(id: string) { return this.rpc<IntakeSource | null>('zedue_intake_source', { p_id: id }) }
  enqueue(sourceId: string, deliveryId: string, workspaceId: string, payload: unknown) { return this.rpc<Enqueued>('zedue_intake_enqueue', { p_source: sourceId, p_delivery: deliveryId, p_ws: workspaceId, p_payload: payload }) }
  async claim(eventId: string | null, limit: number) { return (await this.rpc<IntakeEvent[] | null>('zedue_intake_claim', { p_event: eventId, p_limit: limit })) ?? [] }
  finish(eventId: string, ok: boolean, error: string | null, turnId: string | null) { return this.rpc<IntakeEvent['status'] | null>('zedue_intake_finish', { p_event: eventId, p_ok: ok, p_error: error, p_turn: turnId }) }
}

/** run one claimed event through `handle`; the outcome is recorded either way. Never throws. */
export async function processEvent(store: IntakeStore, e: IntakeEvent, handle: (e: IntakeEvent) => Promise<{ turnId: string }>): Promise<IntakeEvent['status'] | null> {
  try {
    const r = await handle(e)
    return await store.finish(e.id, true, null, r.turnId)
  } catch (err) {
    return store.finish(e.id, false, err instanceof Error ? err.message.slice(0, 300) : 'failed', null).catch(() => null)
  }
}
