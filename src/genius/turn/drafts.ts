import type { RpcLike } from '#/server/execution/grants'

/**
 * Server-held Studio drafts: the design a person is refining before approval. The browser used to be the only place a draft lived,
 * which is why refinement ran in the browser. With the draft on the server, `studio.refine` can plan against it. Versioned (a stale
 * writer is told so, never overwrites), expiring (30 minutes, like the in-chat confirmation window), scoped to the verified user.
 */
export const DRAFT_TTL_MS = 30 * 60_000
export const MAX_DRAFT_CHARS = 600_000

export interface Draft { proposal_id: string; workspace_id: string; blueprint: unknown; state: 'draft' | 'validated' | 'discarded'; version: number; updated_at: string; expires_at: string }
export type PutResult = { ok: true; version: number } | { ok: false; version: number }

export interface DraftStore {
  put(ws: string, user: string, id: string, blueprint: unknown, state: 'draft' | 'validated', expectedVersion: number): Promise<PutResult>
  get(ws: string, user: string, id: string): Promise<Draft | null>
  discard(ws: string, user: string, id: string): Promise<boolean>
}

export class MemoryDrafts implements DraftStore {
  private readonly rows = new Map<string, Draft & { at: number }>()
  constructor(private readonly now: () => number = Date.now) {}
  private k = (ws: string, user: string, id: string) => `${ws}\u0000${user}\u0000${id}`
  async put(ws: string, user: string, id: string, blueprint: unknown, state: 'draft' | 'validated', expected: number): Promise<PutResult> {
    const key = this.k(ws, user, id)
    const cur = this.rows.get(key)
    const live = cur && cur.at + DRAFT_TTL_MS > this.now() && cur.state !== 'discarded' ? cur : undefined
    const version = live?.version ?? 0
    if (expected !== version) return { ok: false, version }
    const next = version + 1
    const at = this.now()
    this.rows.set(key, { proposal_id: id, workspace_id: ws, blueprint, state, version: next, updated_at: new Date(at).toISOString(), expires_at: new Date(at + DRAFT_TTL_MS).toISOString(), at })
    return { ok: true, version: next }
  }
  async get(ws: string, user: string, id: string): Promise<Draft | null> {
    const cur = this.rows.get(this.k(ws, user, id))
    if (!cur || cur.state === 'discarded' || cur.at + DRAFT_TTL_MS <= this.now()) return null
    const { at: _at, ...d } = cur
    return d
  }
  async discard(ws: string, user: string, id: string) {
    const cur = this.rows.get(this.k(ws, user, id))
    if (!cur) return false
    this.rows.set(this.k(ws, user, id), { ...cur, state: 'discarded' })
    return true
  }
}

export class RpcDrafts implements DraftStore {
  constructor(private readonly db: RpcLike) {}
  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc(fn, args)
    if (error) throw new Error('draft store unavailable')
    return data as T
  }
  put(ws: string, user: string, id: string, blueprint: unknown, state: 'draft' | 'validated', expected: number) {
    return this.rpc<PutResult>('zedue_draft_put', { p_ws: ws, p_user: user, p_id: id, p_blueprint: blueprint, p_state: state, p_expected: expected })
  }
  get(ws: string, user: string, id: string) { return this.rpc<Draft | null>('zedue_draft_get', { p_ws: ws, p_user: user, p_id: id }) }
  async discard(ws: string, user: string, id: string) { return (await this.rpc<boolean | null>('zedue_draft_discard', { p_ws: ws, p_user: user, p_id: id })) === true }
}
