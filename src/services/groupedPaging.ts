import type { Page } from './viewData'

/** Keep the mounted work bounded without flattening every record into a new array.
 * Every group occupies at least one slot if its header must remain reachable,
 * including collapsed and empty groups. A group split across pages repeats its heading.
 * Multi-valued fields can put a record in multiple groups: each membership has a
 * slot, so the navigation remains complete even when memberships outnumber records.
 */
export interface PagedGroup<G, R> {
  group: G
  rows: R[]
}

export function groupedPage<G, R>(
  groups: G[],
  rowsOf: (group: G) => R[],
  requested: number,
  size: number,
  keepEmpty = false,
): Page<PagedGroup<G, R>> {
  const pageSize = Math.max(1, Math.floor(size))
  const entries = groups.map((group) => {
    const rows = rowsOf(group)
    return { group, rows, slots: keepEmpty ? Math.max(1, rows.length) : rows.length }
  })
  const total = entries.reduce((n, entry) => n + entry.slots, 0)
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(Math.max(1, Math.floor(requested) || 1), pages)
  const start = (page - 1) * pageSize
  const end = Math.min(total, start + pageSize)
  const items: PagedGroup<G, R>[] = []
  let position = 0
  for (const entry of entries) {
    const next = position + entry.slots
    if (entry.slots > 0 && position < end && next > start) {
      items.push({ group: entry.group, rows: entry.rows.slice(Math.max(0, start - position), Math.min(entry.rows.length, end - position)) })
    }
    position = next
    if (position >= end) break
  }
  return { items, page, pages, total, from: total ? start + 1 : 0, to: end }
}

/** Narrow tables render up to 50 records; wide ones use a smaller record page
 * so cell-heavy inline editors do not overwhelm the DOM on the first render.
 */
export function tablePageSize(visibleColumns: number): number {
  return Math.max(1, Math.min(50, Math.floor(1000 / Math.max(1, visibleColumns))))
}
