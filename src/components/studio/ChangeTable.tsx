import { useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Search, TriangleAlert } from 'lucide-react'
import { queryRows, type ChangeOp, type ChangeRow, type RowQuery } from '#/genius/present/changes'
import { Button } from '#/components/ui/Button'
import { cn } from '#/utils/id'

export const OP_LABEL: Record<ChangeOp, string> = { added: 'Added', updated: 'Modified', removed: 'Removed', unchanged: 'Unchanged' }
const OP_CLASS: Record<ChangeOp, string> = { added: 'border-success/40 text-success', updated: 'border-link/40 text-link', removed: 'border-danger/40 text-danger', unchanged: 'border-line text-muted' }
export const PAGE_ROWS = 100
const LONG = 120
type Col = NonNullable<RowQuery['sort']>['by']
const COLS: [Col, string][] = [['op', 'Change'], ['kind', 'What'], ['module', 'Module'], ['target', 'Item'], ['property', 'Property'], ['before', 'Before'], ['after', 'After']]

export function OpBadge({ op }: { op: ChangeOp }) {
  return <span className={cn('inline-block rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap', OP_CLASS[op])}>{OP_LABEL[op]}</span>
}

/** a long value is cut in the cell and opened in place, never hidden for good */
function Value({ text, struck }: { text: string; struck?: boolean }) {
  const [open, setOpen] = useState(false)
  if (!text) return <span className="text-muted-2">empty</span>
  const long = text.length > LONG
  return (
    <span className={cn('whitespace-pre-wrap [overflow-wrap:anywhere]', struck && 'text-muted line-through')}>
      {long && !open ? `${text.slice(0, LONG)}… ` : text}
      {long && <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="ml-1 text-link hover:underline">{open ? 'Show less' : 'Show all'}</button>}
    </span>
  )
}

/** Every value a plan writes, as a sheet: search, filter, sort and group. Only one page of rows is ever in the document. */
export function ChangeTable({ rows, pageSize = PAGE_ROWS }: { rows: ChangeRow[]; pageSize?: number }) {
  const [q, setQ] = useState<RowQuery>({ op: 'all', kind: 'all', module: 'all', group: 'none' })
  const [page, setPage] = useState(0)
  const set = (p: Partial<RowQuery>) => { setQ((x) => ({ ...x, ...p })); setPage(0) }
  const shown = useMemo(() => queryRows(rows, q), [rows, q])
  const kinds = useMemo(() => [...new Set(rows.map((r) => r.kind))].sort(), [rows])
  const modules = useMemo(() => [...new Set(rows.map((r) => r.module).filter(Boolean))].sort(), [rows])
  const ops = useMemo(() => (['added', 'updated', 'removed', 'unchanged'] as const).filter((o) => rows.some((r) => r.op === o)), [rows])
  const pages = Math.max(1, Math.ceil(shown.length / pageSize))
  const at = Math.min(page, pages - 1)
  const slice = shown.slice(at * pageSize, (at + 1) * pageSize)
  const groupOf = (r: ChangeRow) => (q.group === 'module' ? r.module || 'Whole workspace' : q.group === 'op' ? OP_LABEL[r.op] : null)
  const sel = 'h-8 rounded-lg border border-line bg-surface px-2 text-[13px] text-fg'
  let last: string | null = null
  return (
    <div data-testid="change-table">
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <label className="relative min-w-40 flex-1">
          <span className="sr-only">Search the changes</span>
          <Search size={13} className="absolute top-2.5 left-2.5 text-muted" aria-hidden="true" />
          <input type="search" value={q.search ?? ''} onChange={(e) => set({ search: e.target.value })} placeholder="Search" className="h-8 w-full rounded-lg border border-line bg-surface pr-2 pl-8 text-[13px]" />
        </label>
        <select aria-label="Kind of change" className={sel} value={q.op} onChange={(e) => set({ op: e.target.value as ChangeOp | 'all' })}><option value="all">All changes</option>{ops.map((o) => <option key={o} value={o}>{OP_LABEL[o]}</option>)}</select>
        {kinds.length > 1 && <select aria-label="What changes" className={sel} value={q.kind} onChange={(e) => set({ kind: e.target.value })}><option value="all">Everything</option>{kinds.map((k) => <option key={k} value={k}>{k}</option>)}</select>}
        {modules.length > 1 && <select aria-label="Module" className={sel} value={q.module} onChange={(e) => set({ module: e.target.value })}><option value="all">All modules</option>{modules.map((m) => <option key={m} value={m}>{m}</option>)}</select>}
        <select aria-label="Group rows" className={sel} value={q.group} onChange={(e) => set({ group: e.target.value as RowQuery['group'] })}><option value="none">No grouping</option><option value="module">Group by module</option><option value="op">Group by change</option></select>
      </div>
      <div className="scroll-thin max-h-[62vh] overflow-auto rounded-xl border border-line">
        <table className="w-full min-w-[720px] border-collapse text-left text-[12.5px]">
          <thead className="sticky top-0 z-10 bg-surface">
            <tr>
              {COLS.map(([by, label]) => {
                const on = q.sort?.by === by
                return (
                  <th key={by} scope="col" aria-sort={on ? (q.sort!.dir === 1 ? 'ascending' : 'descending') : 'none'} className="border-b border-line px-2.5 py-2 font-medium text-muted">
                    <button type="button" onClick={() => set({ sort: !on ? { by, dir: 1 } : q.sort!.dir === 1 ? { by, dir: -1 } : undefined })} className="flex items-center gap-1 hover:text-fg">{label}{on && (q.sort!.dir === 1 ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />)}</button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {slice.map((r) => {
              const g = groupOf(r)
              const head = g !== null && g !== last
              last = g
              return [
                head && <tr key={`g:${g}`} data-testid="change-group"><th scope="rowgroup" colSpan={COLS.length} className="border-b border-line bg-subtle px-2.5 py-1.5 font-medium">{g}</th></tr>,
                <tr key={r.id} data-testid="change-row" data-op={r.op} className="border-b border-line align-top last:border-0">
                  <td className="px-2.5 py-2"><OpBadge op={r.op} /></td>
                  <td className="px-2.5 py-2 whitespace-nowrap text-muted">{r.kind}</td>
                  <td className="px-2.5 py-2 text-muted">{r.module || '—'}</td>
                  <td className="px-2.5 py-2 font-medium [overflow-wrap:anywhere]">{r.target}{r.warning && <span className="mt-0.5 flex items-start gap-1 text-[11.5px] font-normal text-warning"><TriangleAlert size={12} className="mt-0.5 shrink-0" aria-hidden="true" />{r.warning}</span>}</td>
                  <td className="px-2.5 py-2 text-muted">{r.property}</td>
                  <td className="max-w-64 px-2.5 py-2"><Value text={r.before} struck={r.op === 'removed'} /></td>
                  <td className="max-w-80 px-2.5 py-2"><Value text={r.after} /></td>
                </tr>,
              ]
            })}
            {!slice.length && <tr><td colSpan={COLS.length} className="px-3 py-6 text-center text-muted">No change matches.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="mt-2 flex items-center gap-2 text-xs text-muted">
        <span role="status" data-testid="change-range">{shown.length ? `${at * pageSize + 1} to ${at * pageSize + slice.length} of ${shown.length} rows` : '0 rows'}{shown.length !== rows.length ? ` (${rows.length} in the plan)` : ''}</span>
        {pages > 1 && <span className="ml-auto flex gap-1.5"><Button size="xs" disabled={at === 0} onClick={() => setPage(at - 1)}>Previous</Button><Button size="xs" disabled={at >= pages - 1} onClick={() => setPage(at + 1)}>Next</Button></span>}
      </div>
    </div>
  )
}
