import type { ID } from '#/types'
import { useWorkspaceStore } from './workspaceStore'

/**
 * An id is unique inside its workspace, not between workspaces: Genius calls a module "customers" wherever there are customers. The stores
 * hold every workspace of the account, so "the module customers" means the one of the workspace that is open.
 */
interface Scoped { id: ID; workspaceId: ID }

/** the items these ids mean: at most one per id, the open workspace's before any other's */
export function meant<T extends Scoped>(list: readonly T[], ids: Iterable<ID>, ws: ID | null | undefined = useWorkspaceStore.getState().currentId): Set<T> {
  const wanted = new Set(ids)
  const found = new Map<ID, T>()
  for (const x of list) if (wanted.has(x.id) && (!found.has(x.id) || (x.workspaceId === ws && found.get(x.id)!.workspaceId !== ws))) found.set(x.id, x)
  return new Set(found.values())
}
/** With `ws`: the one of that workspace or none, never another workspace's. Work that runs by itself (schedules, automations, flows) must say `ws`. */
export const meantOne = <T extends Scoped>(list: readonly T[], id: ID | undefined, ws?: ID | null): T | undefined =>
  id === undefined ? undefined : ws ? list.find((x) => x.id === id && x.workspaceId === ws) : [...meant(list, [id])][0]
export const ofWorkspace = <T extends Scoped>(list: readonly T[], ws: ID): T[] => list.filter((x) => x.workspaceId === ws)

/** the open workspace's items first, otherwise in the same order; the same array when it already is so */
export function currentFirst<T extends Scoped>(list: T[], ws: ID | null): T[] {
  let other = false
  for (const x of list) {
    if (x.workspaceId !== ws) other = true
    else if (other) return [...list.filter((y) => y.workspaceId === ws), ...list.filter((y) => y.workspaceId !== ws)]
  }
  return list
}

interface Watched { get: () => Scoped[]; put: (l: Scoped[]) => void; subscribe: (f: () => void) => () => void }

/** Many screens look something up with "the first one with this id". Kept in this order, that is the one of the open workspace. */
export function keepCurrentFirst(stores: Watched[]): () => void {
  const fix = (s: Watched) => { const l = s.get(), next = currentFirst(l, useWorkspaceStore.getState().currentId); if (next !== l) s.put(next) }
  const off = stores.map((s) => s.subscribe(() => fix(s)))
  off.push(useWorkspaceStore.subscribe((s, p) => { if (s.currentId !== p.currentId) stores.forEach(fix) }))
  stores.forEach(fix)
  return () => off.forEach((f) => f())
}
