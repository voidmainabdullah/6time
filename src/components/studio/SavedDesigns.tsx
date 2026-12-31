import { useCallback, useEffect, useState } from 'react'
import { format } from 'date-fns'
import type { ID } from '#/types'
import { deleteDesign, listDesigns, type SavedDesignRow } from '#/genius/service/serverExec'
import { resumeDesign } from '#/stores/studioStore'
import { Icon } from '#/components/ui/Icon'
import { confirmDialog, toast } from '#/utils/toast'

/** Unfinished designs of this person. Opening one never applies it. Shows nothing when there are none, or before migration 1030. */
export function SavedDesigns({ ws, onOpened }: { ws: ID; onOpened: () => void }) {
  const [rows, setRows] = useState<{ ws: ID; list: SavedDesignRow[] }>()
  const [busy, setBusy] = useState('')
  const load = useCallback(() => listDesigns(ws).then((r) => r.designs, () => []), [ws])
  useEffect(() => { let on = true; void load().then((list) => { if (on) setRows({ ws, list }) }); return () => { on = false } }, [load, ws])

  const open = async (d: SavedDesignRow) => {
    if (busy) return
    setBusy(d.id)
    try { await resumeDesign(ws, d.id); onOpened() } catch (e) { toast.error('Not opened', e instanceof Error ? e.message : 'Nothing was changed. Please try again.') } finally { setBusy('') }
  }
  const remove = async (d: SavedDesignRow) => {
    if (!(await confirmDialog({ title: `Delete “${d.title || 'Untitled design'}”?`, message: 'The saved design and all its versions are removed for good. What was already built from it stays.', confirmLabel: 'Delete', danger: true }))) return
    try { await deleteDesign(ws, d.id); setRows({ ws, list: await load() }) } catch { toast.error('Not deleted', 'Nothing was changed. Please try again.') }
  }
  const list = rows?.ws === ws ? rows.list : []
  if (!list.length) return null
  return (
    <section aria-label="Saved designs">
      <h3 className="section-label px-1 pt-1">Saved designs</h3>
      <ul className="space-y-0.5">
        {list.map((d) => (
          <li key={d.id} className="flex items-center gap-1 rounded-lg pr-1 hover:bg-subtle focus-within:bg-subtle">
            <button type="button" data-row disabled={!!busy} onClick={() => void open(d)} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px]">
              <span className="min-w-0 flex-1 truncate">{busy === d.id ? 'Opening…' : d.title || 'Untitled design'}</span>
              <time dateTime={d.updatedAt} className="shrink-0 text-[11.5px] text-muted-2 tabular-nums">{format(new Date(d.updatedAt), 'd MMM yyyy')}</time>
            </button>
            <button type="button" aria-label={`Delete ${d.title || 'design'}`} onClick={() => void remove(d)} className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted hover:text-fg"><Icon name="Trash2" size={14} /></button>
          </li>
        ))}
      </ul>
    </section>
  )
}
