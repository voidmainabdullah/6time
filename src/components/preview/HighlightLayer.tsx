import { useEffect, useRef, useState } from 'react'
import type { ChangeMark, MarkKind } from '#/genius/preview/planPreview'

/**
 * What a waiting plan changes, drawn over the preview: a thin blue outline and a small badge. It is one overlay on top of the page
 * (nothing in the page is wrapped, moved or restyled) and it disappears with the plan.
 */
const TEXT: Record<MarkKind, string> = { new: 'NEW', updated: 'UPDATED', removed: 'WILL BE REMOVED' }
interface Spot { key: string; mark: ChangeMark; x: number; y: number; w: number; h: number; tag: { x: number; y: number } }

const esc = (v: string) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(v) : v.replace(/["\\]/g, '\\$&'))
/** every place a change is drawn (a new field is a column and a form row), but never the parts inside it */
export function placesOf(m: ChangeMark, root: ParentNode = document): Element[] {
  const q = (s: string) => [...root.querySelectorAll(s)]
  const inModule = (e: Element) => !m.moduleId || (e.closest('[data-geni-module]')?.getAttribute('data-geni-module') ?? m.moduleId) === m.moduleId
  switch (m.kind) {
    case 'module': return q(`[data-geni-atomic][data-geni-kind="module"][data-geni-module="${esc(m.targetId)}"]`)
    case 'field': return q(`[data-geni-kind="field"][data-geni-field="${esc(m.targetId)}"]`).filter(inModule)
    case 'form': return q(`[data-geni-kind="form"][data-geni-form="${esc(m.targetId)}"]`)
    case 'view': case 'widget': return q(`[data-geni-widget="${esc(m.targetId)}"]`)
  }
}

/** changes that already pulsed in this page: a redraw, another page or a refreshed preview does not announce them again */
const announced = new Set<string>()
const KEY = 'zedue:announced-changes'
const load = () => { try { for (const x of JSON.parse(sessionStorage.getItem(KEY) ?? '[]') as string[]) announced.add(x) } catch { /* a frame without storage just pulses once per load */ } }
const keep = () => { try { sessionStorage.setItem(KEY, JSON.stringify([...announced].slice(-500))) } catch { /* same */ } }

export function HighlightLayer({ marks }: { marks: ChangeMark[] }) {
  const [spots, setSpots] = useState<Spot[]>([])
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set())
  const last = useRef('')
  const shownFor = useRef('')
  useEffect(load, [])
  useEffect(() => {
    if (!marks.length) { last.current = ''; setSpots([]); return }
    let frame = 0
    const measure = () => {
      const next: Spot[] = []
      const taken: { x: number; y: number }[] = []
      for (const mark of marks) placesOf(mark).forEach((el, n) => {
        const r = el.getBoundingClientRect()
        if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) return
        const x = Math.round(r.left), y = Math.round(r.top)
        const tag = { x: Math.max(2, Math.min(x + 4, window.innerWidth - 60)), y: Math.max(2, y - 9) }
        while (taken.some((t) => Math.abs(t.x - tag.x) < 40 && Math.abs(t.y - tag.y) < 14)) tag.y += 15
        taken.push(tag)
        next.push({ key: `${mark.id}/${n}`, mark, x, y, w: Math.round(r.width), h: Math.round(r.height), tag })
      })
      // a change beyond the edge of the page (a new column is the last one) is brought into view, once per plan
      if (!next.length && shownFor.current !== marks[0].id) {
        const el = marks.flatMap((m) => placesOf(m)).find((e) => { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1 })
        el?.scrollIntoView({ block: 'nearest', inline: 'center' })
        if (el) shownFor.current = marks[0].id
      } else if (next.length) shownFor.current = marks[0].id
      const sig = JSON.stringify(next)
      if (sig !== last.current) {
        last.current = sig
        const unseen = next.filter((s) => !announced.has(s.mark.id)).map((s) => s.mark.id)
        if (unseen.length) { for (const id of unseen) announced.add(id); keep(); setFresh((f) => new Set([...f, ...unseen])) }
        setSpots(next)
      }
      frame = requestAnimationFrame(measure)
    }
    measure()
    return () => cancelAnimationFrame(frame)
  }, [marks])
  if (!marks.length) return null
  const say = marks.slice(0, 20).map((m) => `${m.label}: ${TEXT[m.change].toLowerCase()}`).join(', ')
  return (
    <div data-geni-ui="" data-testid="change-highlights" className="pointer-events-none fixed inset-0" style={{ zIndex: 2147482000 }}>
      <p className="sr-only" role="status">Changes in this preview, not applied yet. {say}{marks.length > 20 ? ` and ${marks.length - 20} more` : ''}</p>
      {spots.map((s) => {
        const removed = s.mark.change === 'removed'
        return (
          <div key={s.key} aria-hidden="true" data-testid="change-mark" data-change={s.mark.change} data-target={s.mark.targetId}>
            <div className={`absolute rounded-md border-[1.5px] ${removed ? 'border-dashed border-danger/70' : 'border-link/70'} ${fresh.has(s.mark.id) ? 'change-pulse' : ''}`} style={{ left: s.x - 1, top: s.y - 1, width: s.w + 2, height: s.h + 2 }} />
            <span className={`absolute rounded px-1 text-[9.5px] leading-[14px] font-semibold tracking-wide text-white ${removed ? 'bg-[#b91c1c]' : 'bg-[#1d4ed8]'}`} style={{ left: s.tag.x, top: s.tag.y }}>{TEXT[s.mark.change]}</span>
          </div>
        )
      })}
    </div>
  )
}
