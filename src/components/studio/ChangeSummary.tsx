import { TriangleAlert } from 'lucide-react'
import { countRows, sampleRows, warningsOf, type ChangeCounts, type ChangeRow } from '#/genius/present/changes'
import { OpBadge } from './ChangeTable'

export const countText = (c: ChangeCounts): string => [`${c.total} ${c.total === 1 ? 'item' : 'items'} affected`, c.created && `${c.created} created`, c.updated && `${c.updated} updated`, c.deleted && `${c.deleted} removed`, c.skipped && `${c.skipped} skipped`].filter(Boolean).join(' · ')
const cut = (s: string) => (s.length > 90 ? `${s.slice(0, 90)}…` : s)

/** The short version of a plan for the chat: totals, a few sample rows, and every warning in full. The rest is one click away. */
export function ChangeSummary({ rows, skipped = 0, onViewAll, max = 8 }: { rows: ChangeRow[]; skipped?: number; onViewAll?: () => void; max?: number }) {
  if (!rows.length) return null
  const sample = sampleRows(rows, max)
  const warnings = warningsOf(rows)
  return (
    <div className="mt-2" data-testid="change-summary">
      <p className="text-[12.5px] font-medium" data-testid="change-counts">{countText(countRows(rows, skipped))}</p>
      {warnings.length > 0 && (
        <ul className="mt-1.5 space-y-1 text-[12.5px] text-warning" data-testid="change-warnings">
          {warnings.map((w) => <li key={w.text} className="flex items-start gap-1.5"><TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" /><span className="[overflow-wrap:anywhere]">{w.items.length > 1 ? `${w.items.length} items (${w.items.slice(0, 3).join(', ')}${w.items.length > 3 ? '…' : ''})` : w.items[0]}: {w.text}</span></li>)}
        </ul>
      )}
      <ul className="mt-2 divide-y divide-line rounded-lg border border-line text-[12.5px]">
        {sample.map((r) => (
          <li key={r.id} data-testid="sample-row" className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-2.5 py-1.5">
            <OpBadge op={r.op} />
            <span className="font-medium [overflow-wrap:anywhere]">{cut(r.target)}</span>
            <span className="min-w-0 text-muted [overflow-wrap:anywhere]">{r.property}: {r.before && r.op !== 'added' ? `${cut(r.before)} → ` : ''}{cut(r.after) || 'empty'}</span>
          </li>
        ))}
      </ul>
      {onViewAll && <button type="button" onClick={onViewAll} data-testid="view-all-changes" className="mt-1.5 text-[12.5px] text-link hover:underline">View all changes{rows.length > sample.length ? ` (${rows.length} rows)` : ''}</button>}
    </div>
  )
}
