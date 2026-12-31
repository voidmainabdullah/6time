import type { RpcLike } from '#/server/execution/grants'

/**
 * Side effects must be idempotent because a graph node can re-run after a resume. The guarantee is a unique constraint in the
 * database (migration 0950): `claim` inserts (workspace, key) once; a second claim returns the first result.
 */
export type Claim = { claimed: true } | { claimed: false; status: 'claimed' | 'done' | 'failed'; result?: unknown; turnId?: string }

export interface IdempotencyStore {
  claim(ws: string, key: string, turnId: string, capability: string): Promise<Claim>
  finish(ws: string, key: string, status: 'done' | 'failed', result: unknown): Promise<void>
}

export const CLAIM_TTL_MS = 5 * 60_000

export class MemoryIdempotency implements IdempotencyStore {
  readonly rows = new Map<string, { status: 'claimed' | 'done' | 'failed'; result?: unknown; turnId: string; at: number }>()
  constructor(private readonly now: () => number = Date.now) {}
  async claim(ws: string, key: string, turnId: string, _capability?: string): Promise<Claim> {
    const k = `${ws}\u0000${key}`
    const hit = this.rows.get(k)
    // mirrors zedue_turn_claim: a done step is never re-run; a failed one, or a claim whose worker died, can be taken over
    if (hit && !(hit.status === 'failed' || (hit.status === 'claimed' && this.now() - hit.at > CLAIM_TTL_MS))) return { claimed: false, status: hit.status, result: hit.result, turnId: hit.turnId }
    this.rows.set(k, { status: 'claimed', turnId, at: this.now() })
    return { claimed: true }
  }
  async finish(ws: string, key: string, status: 'done' | 'failed', result: unknown) {
    const k = `${ws}\u0000${key}`
    const hit = this.rows.get(k)
    if (hit) this.rows.set(k, { ...hit, status, result, at: this.now() })
  }
}

export class RpcIdempotency implements IdempotencyStore {
  constructor(private readonly db: RpcLike) {}
  async claim(ws: string, key: string, turnId: string, capability: string): Promise<Claim> {
    const { data, error } = await this.db.rpc('zedue_turn_claim', { p_ws: ws, p_key: key, p_turn: turnId, p_capability: capability })
    if (error) throw new Error('idempotency store unavailable')
    const r = data as { claimed: boolean; status?: 'claimed' | 'done' | 'failed'; result?: unknown; turn_id?: string }
    return r.claimed ? { claimed: true } : { claimed: false, status: r.status ?? 'claimed', result: r.result, turnId: r.turn_id }
  }
  async finish(ws: string, key: string, status: 'done' | 'failed', result: unknown) {
    const { error } = await this.db.rpc('zedue_turn_finish', { p_ws: ws, p_key: key, p_status: status, p_result: result ?? null })
    if (error) throw new Error('idempotency store unavailable')
  }
}

/** a stable key from the logical content of a step (never a random id, never the turn id: a retried turn must produce the same key) */
export function stepKey(parts: unknown[]): string {
  const s = JSON.stringify(parts)
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677) }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}-${s.length}`
}
