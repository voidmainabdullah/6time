import { z } from 'zod'
import { canonicalJson, sha256Hex } from '#/genius/service/sha256'
import type { ActionPreview, PendingApproval } from './contracts'
import type { IdempotencyStore } from './idempotency'

/**
 * The server's proof that one person saw one exact change and approved it. A token is an HMAC over: the person, the workspace, the
 * capability, a hash of the exact arguments, a hash of the preview they were shown, an expiry and a random id. It is used once: the id is
 * claimed AND finished in the turn's idempotency store before anything runs, because a claim left open (or marked failed) can be taken
 * over later and a finished one never can. Every doubt (no secret, no store, any mismatch) refuses.
 */
export const CONFIRM_TTL_MS = 10 * 60_000
const DOMAIN = 'zedue-confirm-v1'
const MIN_SECRET = 32

export class ConfirmationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

export interface ConfirmationBinding { principalId: string; workspaceId: string; capability: string; /** the parsed input without the token */ args: unknown }

const Claims = z.object({ v: z.literal(1), sub: z.string().min(1), ws: z.string().min(1), cap: z.string().min(1), args: z.string(), preview: z.string(), iat: z.number(), exp: z.number(), jti: z.string().min(16) }).strict()
export type ConfirmationClaims = z.infer<typeof Claims>

const enc = new TextEncoder()
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
const hash = (v: unknown) => sha256Hex(canonicalJson(v))
export const previewHash = (p: ActionPreview): string => hash(p)

const invalid = () => new ConfirmationError(403, 'approval_invalid', 'This approval is not valid. Nothing was changed; ask for the preview again.')

export class ConfirmationAuthority {
  private readonly now: () => number
  constructor(private readonly o: { secret: string | undefined; store: IdempotencyStore; now?: () => number }) { this.now = o.now ?? Date.now }

  private key(): Promise<CryptoKey> {
    const s = this.o.secret ?? ''
    if (s.length < MIN_SECRET) throw new ConfirmationError(503, 'setup_required', 'Changes cannot be approved on this server yet (EXECUTION_SIGNING_SECRET is not set). Nothing was changed.')
    return crypto.subtle.importKey('raw', enc.encode(s), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
  }

  async issue(b: ConfirmationBinding & { preview: ActionPreview }): Promise<PendingApproval> {
    const key = await this.key()
    const iat = this.now()
    const claims: ConfirmationClaims = { v: 1, sub: b.principalId, ws: b.workspaceId, cap: b.capability, args: hash(b.args), preview: previewHash(b.preview), iat, exp: iat + CONFIRM_TTL_MS, jti: crypto.randomUUID() }
    const payload = b64(enc.encode(JSON.stringify(claims)))
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${DOMAIN}.${payload}`)))
    return { capability: b.capability, args: b.args as Record<string, unknown>, token: `${payload}.${b64(sig)}`, expiresAt: new Date(claims.exp).toISOString(), preview: b.preview }
  }

  async verify(token: string, b: ConfirmationBinding): Promise<ConfirmationClaims> {
    const key = await this.key()
    const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token)
    if (!m) throw invalid()
    let claims: ConfirmationClaims
    try {
      if (!(await crypto.subtle.verify('HMAC', key, unb64(m[2]), enc.encode(`${DOMAIN}.${m[1]}`)))) throw invalid()
      claims = Claims.parse(JSON.parse(new TextDecoder().decode(unb64(m[1]))))
    } catch { throw invalid() }
    if (claims.sub !== b.principalId || claims.ws !== b.workspaceId || claims.cap !== b.capability || claims.args !== hash(b.args)) throw new ConfirmationError(403, 'approval_mismatch', 'This approval was given for a different change. Nothing was changed.')
    if (this.now() >= claims.exp) throw new ConfirmationError(410, 'approval_expired', 'This approval has expired. Nothing was changed; ask for the preview again.')
    return claims
  }

  /** burns the token; only a clean answer from the store lets the change run */
  async consume(c: ConfirmationClaims, turnId: string): Promise<void> {
    const k = `confirm:${c.jti}`
    let claimed: boolean
    try {
      claimed = (await this.o.store.claim(c.ws, k, turnId, c.cap)).claimed
      if (claimed) await this.o.store.finish(c.ws, k, 'done', null)
    } catch { throw new ConfirmationError(503, 'approval_store_unavailable', 'The approval could not be recorded, so nothing was changed. Try again in a moment.') }
    if (!claimed) throw new ConfirmationError(409, 'approval_used', 'This approval was already used. Check the record before asking again.')
  }
}
