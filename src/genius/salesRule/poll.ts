/** Labelled polling for "created after activation". The cursor only advances after every covered item is durable. */
export interface PollState { watermarkMs: number; lastOkMs: number | null }
export const POLL_OVERLAP_MS = 5 * 60_000
export const POLL_LAG_MS = 60_000
export function nextPoll(st: PollState, nowMs: number, maxSpanMs = 24 * 3600_000): { fromMs: number; toMs: number; capped: boolean } | null {
  const toLimit = nowMs - POLL_LAG_MS // newest events may not be searchable yet
  const fromMs = st.watermarkMs - POLL_OVERLAP_MS
  if (toLimit <= st.watermarkMs) return null
  const toMs = Math.min(toLimit, st.watermarkMs + maxSpanMs)
  return { fromMs, toMs, capped: toMs < toLimit }
}
/** advance only when the whole window was read to the last page and stored; otherwise keep the old watermark so the next run repeats it */
export const advance = (st: PollState, window: { toMs: number }, p: { allPagesRead: boolean; allStored: boolean; truncated: boolean }, nowMs: number): PollState =>
  p.allPagesRead && p.allStored && !p.truncated ? { watermarkMs: window.toMs, lastOkMs: nowMs } : st
/** deals seen again in the overlap are dropped by their stable key; ties on the timestamp are ordered by id so paging is stable */
export function newDeals<T extends { id: string; createdAtMs: number }>(rows: T[], seen: ReadonlySet<string>): T[] {
  const accepted = new Set(seen)
  return [...rows].sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id)).filter((r) => {
    if (accepted.has(r.id)) return false
    accepted.add(r.id)
    return true
  })
}
export const pollHealth = (st: PollState, nowMs: number, everyMs: number) => (st.lastOkMs === null ? 'never_ran' : nowMs - st.lastOkMs > everyMs * 3 ? 'stale' : 'ok') as 'never_ran' | 'stale' | 'ok'
