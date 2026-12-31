import type { ExecState } from '#/genius/exec/contracts'
import type { ExecStore } from '#/genius/exec/store'
import type { CrmRepository } from '#/server/crm/repository'

/**
 * What a free-text turn does not have to wait for. A text turn only reads and proposes, so:
 *   - the workspace is read once and shared by every step (planning, the checks, the card), and without its records, which none of them use;
 *   - bookkeeping (the journal) is written in order behind the answer instead of in front of it.
 * Approvals and every other write keep their own fresh reads and write their journal first, as before.
 */

/** writes that follow the answer, one after another, in the order they were made; a failed one never affects the turn */
export class Behind {
  private tail: Promise<unknown> = Promise.resolve()
  add(work: () => Promise<unknown>): void { this.tail = this.tail.then(work).catch(() => undefined) }
  /** resolves when everything added so far is written; the stream stays open until then, so the worker is not stopped early */
  flush(): Promise<void> { return this.tail.then(() => undefined) }
}

/** the journal of one text turn: claiming the run stays strict (that is what stops a repeated request), the rest is written behind */
export function journalBehind(store: ExecStore, behind: Behind): ExecStore {
  const over: Partial<ExecStore> = {
    event: async (id, type, detail) => { behind.add(() => store.event(id, type, detail)); return null },
    checkpoint: async (id, data) => { behind.add(() => store.checkpoint(id, data)); return true },
    move: async (id: string, from: ExecState[], to: ExecState, error?: string | null) => {
      if (to === 'running') return store.move(id, from, to, error)
      behind.add(() => store.move(id, from, to, error))
      return true
    },
  }
  return new Proxy(store, { get: (t, k) => { const v = (over as Record<PropertyKey, unknown>)[k] ?? Reflect.get(t, k); return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v } })
}

const SHARED = new Set(['crm_snapshot', 'crm_list_workspaces'])
const READS = /^crm_(?:get_|related_|changes_since$|record_history$|records_(?:query|aggregate)$|dataflow_get$|schema_snapshot_get$|\w+_list$)/

/** the same repository, where the workspace's structure and membership are read once per turn. Anything that is not a plain read empties it. */
export function readOnce(repo: CrmRepository): CrmRepository {
  const kept = new Map<string, Promise<unknown>>()
  const once = Object.create(repo) as CrmRepository
  once.call = (<T,>(fn: string, args: Record<string, unknown> = {}): Promise<T> => {
    if (!SHARED.has(fn)) { if (!READS.test(fn)) kept.clear(); return repo.call<T>(fn, args) }
    const key = `${fn}:${JSON.stringify(args)}`
    const had = kept.get(key)
    if (had) return had as Promise<T>
    const p = repo.call<T>(fn, args)
    kept.set(key, p)
    p.catch(() => kept.delete(key)) // a failed read is asked again
    return p
  }) as CrmRepository['call']
  once.snapshot = (ws, after) => repo.snapshot.call(once, ws, after ?? null, 1)
  return once
}
