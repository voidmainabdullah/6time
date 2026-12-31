import type { SupabaseClient } from '@supabase/supabase-js'
import { sha256Hex } from '#/genius/service/sha256'
import { ApiError } from '#/server/http'

/**
 * The request that was waiting for an app connection. It is stored on the server before the person is sent to authorize, bound to the
 * person, workspace, thread, original message, revision, provider and an expiry. The callback carries only an opaque single-use reference.
 * Resuming needs a FRESH server read showing this person's own ACTIVE account for that provider; a query parameter proves nothing.
 * Connecting never approves the action: the resumed message is planned again and any write still waits for signed chat approval.
 */
export interface PendingConnect { workspaceId: string; userId: string; threadId: string; provider: string; message: string; revision: number }
interface Row extends PendingConnect { refHash: string; expiresAt: number; claimedAt?: number; cancelledAt?: number }
export interface ConnectReturnStore {
  insert(row: Row): Promise<void>
  get(refHash: string): Promise<Row | null>
  /** atomic: succeeds once, only while unclaimed, uncancelled and unexpired */
  claim(refHash: string, now: number): Promise<boolean>
  cancel(refHash: string, now: number): Promise<void>
}
export const CONNECT_RETURN_TTL_MS = 30 * 60_000
const ID = /^[A-Za-z0-9_-]{1,80}$/
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const hashOf = (token: string) => sha256Hex(`genius-connect-return:${token}`)
const newToken = () => { const b = crypto.getRandomValues(new Uint8Array(32)); return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }

export async function beginConnectReturn(store: ConnectReturnStore, p: PendingConnect, now = Date.now()): Promise<{ token: string; path: string }> {
  if (!ID.test(p.threadId) || !ID.test(p.workspaceId) || !/^[a-z0-9_]{1,60}$/.test(p.provider)) throw new ApiError(400, 'bad_request', 'That chat cannot be resumed.')
  const message = p.message.trim().slice(0, 4000)
  if (!message) throw new ApiError(400, 'bad_request', 'There is no request to resume.')
  const token = newToken()
  await store.insert({ ...p, message, refHash: hashOf(token), expiresAt: now + CONNECT_RETURN_TTL_MS })
  // a fixed in-app destination: the workspace and chat ids are validated, the reference is opaque, nothing else is in the address
  return { token, path: `/genius?w=${encodeURIComponent(p.workspaceId)}&chat=${encodeURIComponent(p.threadId)}&resume=${token}` }
}

export type ResumeOutcome =
  | { status: 'resumed'; threadId: string; message: string; provider: string; revision: number }
  | { status: 'pending'; provider: string; threadId: string }
  | { status: 'expired' | 'used' | 'cancelled' | 'not_found' }

/** `accounts` must be a fresh server-side read of this person's own connected accounts in this workspace */
export async function resumeConnectReturn(store: ConnectReturnStore, token: string, who: { userId: string; workspaceId: string; discussOnly?: boolean }, accounts: () => Promise<{ slug: string; status: string }[]>, now = Date.now()): Promise<ResumeOutcome> {
  if (!TOKEN.test(token)) return { status: 'not_found' }
  const row = await store.get(hashOf(token))
  // another person or workspace learns nothing about the reference
  if (!row || row.userId !== who.userId || row.workspaceId !== who.workspaceId) return { status: 'not_found' }
  if (row.claimedAt) return { status: 'used' }
  if (row.cancelledAt) return { status: 'cancelled' }
  if (row.expiresAt <= now) return { status: 'expired' }
  if (who.discussOnly) throw new ApiError(409, 'discuss_only', 'Turn off Discuss Only to continue this request. Nothing was changed.')
  const active = (await accounts()).some((a) => a.slug === row.provider && a.status === 'ACTIVE')
  // the popup closed or authorization was denied: the request is kept, and a Resume button can try again after a fresh check
  if (!active) return { status: 'pending', provider: row.provider, threadId: row.threadId }
  if (!(await store.claim(row.refHash, now))) return { status: 'used' }
  return { status: 'resumed', threadId: row.threadId, message: row.message, provider: row.provider, revision: row.revision }
}
export async function cancelConnectReturn(store: ConnectReturnStore, token: string, who: { userId: string; workspaceId: string }, now = Date.now()) {
  if (!TOKEN.test(token)) return
  const row = await store.get(hashOf(token))
  if (row && row.userId === who.userId && row.workspaceId === who.workspaceId && !row.claimedAt) await store.cancel(row.refHash, now)
}

export class MemoryConnectReturns implements ConnectReturnStore {
  rows = new Map<string, Row>()
  async insert(r: Row) { this.rows.set(r.refHash, { ...r }) }
  async get(h: string) { const r = this.rows.get(h); return r ? { ...r } : null }
  async claim(h: string, now: number) { const r = this.rows.get(h); if (!r || r.claimedAt || r.cancelledAt || r.expiresAt <= now) return false; r.claimedAt = now; return true }
  async cancel(h: string, now: number) { const r = this.rows.get(h); if (r && !r.claimedAt) r.cancelledAt = now }
}

/** service-role access to public.genius_connect_returns (migration 1110); the caller has already authenticated the user */
export class SupabaseConnectReturns implements ConnectReturnStore {
  constructor(private db: SupabaseClient) {}
  private t() { return this.db.from('genius_connect_returns') }
  async insert(r: Row) {
    const { error } = await this.t().insert({ ref_hash: r.refHash, workspace_id: r.workspaceId, user_id: r.userId, thread_id: r.threadId, provider: r.provider, message: r.message, revision: r.revision, expires_at: new Date(r.expiresAt).toISOString() })
    if (error) throw new ApiError(503, 'unavailable', 'The request could not be saved for after the connection. Nothing was started.')
  }
  async get(h: string) {
    const { data, error } = await this.t().select('*').eq('ref_hash', h).maybeSingle()
    if (error) throw new ApiError(503, 'unavailable', 'The saved request could not be read. Try again.')
    if (!data) return null
    const d = data as Record<string, string | number | null>
    return { refHash: String(d.ref_hash), workspaceId: String(d.workspace_id), userId: String(d.user_id), threadId: String(d.thread_id), provider: String(d.provider), message: String(d.message), revision: Number(d.revision), expiresAt: Date.parse(String(d.expires_at)), ...(d.claimed_at ? { claimedAt: Date.parse(String(d.claimed_at)) } : {}), ...(d.cancelled_at ? { cancelledAt: Date.parse(String(d.cancelled_at)) } : {}) }
  }
  async claim(h: string, now: number) {
    const at = new Date(now).toISOString()
    const { data, error } = await this.t().update({ claimed_at: at }).eq('ref_hash', h).is('claimed_at', null).is('cancelled_at', null).gt('expires_at', at).select('ref_hash')
    if (error) throw new ApiError(503, 'unavailable', 'The saved request could not be resumed. Try again.')
    return (data ?? []).length === 1
  }
  async cancel(h: string, now: number) { await this.t().update({ cancelled_at: new Date(now).toISOString() }).eq('ref_hash', h).is('claimed_at', null) }
}
const shared = new MemoryConnectReturns()
export const connectReturnStore = (config: { serviceRoleKey?: string }, admin: () => SupabaseClient): ConnectReturnStore => (config.serviceRoleKey ? new SupabaseConnectReturns(admin()) : shared)
