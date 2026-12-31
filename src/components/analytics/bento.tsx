import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Tone } from '#/analytics/registry'
import { cn } from '#/utils/id'

/** Neutral dashboard surfaces with theme-aware chart ink; tone is preserved as a discrete data accent. */
export const ACC = 'var(--link)'
export const T2 = 'var(--muted)'
export const T3 = 'var(--muted-2)'
export const HAIR = 'var(--line)'
const TONE_ACCENT: Record<Tone,string>={blue:'#155DFC',graph:'var(--line-strong)',pink:'#a85578',copper:'#a96837',green:'#17824c',lime:'#648b2f',violet:'#6d67a8',glass:'var(--line)'}

export function BentoBackdrop({ tone }: { tone: Tone }) {
  return <div aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-[inherit] bg-card" style={{boxShadow:'inset 0 0 0 1px var(--line)'}}><span className="absolute top-0 right-5 left-5 h-[2px] rounded-b-full" style={{background:TONE_ACCENT[tone]}}/></div>
}

export function smoothPath(P: [number, number][], move = true): string {
  if (!P.length) return ''
  let d = `${move ? 'M' : 'L'}${P[0][0]},${P[0][1]}`
  for (let i = 0; i < P.length - 1; i++) {
    const p0 = P[i - 1] ?? P[i]
    const p1 = P[i]
    const p2 = P[i + 1]
    const p3 = P[i + 2] ?? p2
    const k = 0.17
    d += `C${p1[0] + (p2[0] - p0[0]) * k},${p1[1] + (p2[1] - p0[1]) * k} ${p2[0] - (p3[0] - p1[0]) * k},${p2[1] - (p3[1] - p1[1]) * k} ${p2[0]},${p2[1]}`
  }
  return d
}

/** the element's content box, kept current with a ResizeObserver (0×0 until measured) */
export function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([e]) => {
      const w = Math.round(e.contentRect.width)
      const h = Math.round(e.contentRect.height)
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return { ref, ...size }
}

export interface TipState {
  x: number
  y: number
  title: string
  rows: { label: string; value: string; color?: string }[]
}

export function useTip() {
  const [tip, setTip] = useState<TipState | null>(null)
  return { tip, show: setTip, hide: () => setTip(null) }
}

/** follows the pointer (viewport coordinates); never captures it */
export function Tip({ tip }: { tip: TipState | null }) {
  if (!tip) return null
  const left = typeof window !== 'undefined' && tip.x + 190 > window.innerWidth ? tip.x - 186 : tip.x + 14
  return (
    <div role="tooltip" className="pointer-events-none fixed z-50 min-w-[150px] whitespace-nowrap rounded-[14px] border border-line px-2.5 py-2 text-xs text-fg shadow-pop" style={{ left, top: Math.max(8, tip.y - 14 - 22 * (tip.rows.length + 1)), background: 'var(--surface)' }}>
      <div className="mb-1 font-medium" style={{ color: T2 }}>{tip.title}</div>
      {tip.rows.map((r) => (
        <div key={r.label} className="flex items-center justify-between gap-3.5 leading-[19px]">
          <span className="inline-flex items-center gap-1.5" style={{ color: T2 }}>{r.color && <i className="inline-block size-[7px] rounded-full" style={{ background: r.color }} />}{r.label}</span>
          <b className="font-mono text-xs font-medium tabular-nums">{r.value}</b>
        </div>
      ))}
    </div>
  )
}

/** a row of tick marks filled up to `fill` (0..1) in the accent colour */
export function TickBar({ fill, height = 12, count = 40, major = 8 }: { fill: number; height?: number; count?: number; major?: number }) {
  const { ref, w } = useSize<HTMLDivElement>()
  const W = Math.max(40, w)
  return (
    <div ref={ref} className="w-full">
      <svg width={W} height={height} viewBox={`0 0 ${W} ${height}`} className="block" aria-hidden="true">
        {Array.from({ length: count }, (_, i) => {
          const x = 1 + (i * (W - 2)) / (count - 1)
          const on = i / (count - 1) <= fill && fill > 0
          return <line key={i} x1={x} x2={x} y1={i % major === 0 ? 0 : height / 3} y2={height} stroke={on ? ACC : 'var(--line-strong)'} strokeWidth={1.6} strokeLinecap="round" />
        })}
      </svg>
    </div>
  )
}

export function Legend({ items, className }: { items: { name: string; color?: string }[]; className?: string }) {
  return (
    <div className={cn('flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] font-medium', className)} style={{ color: T2 }}>
      {items.map((s) => <span key={s.name} className="inline-flex items-center gap-1.5"><i className="inline-block size-2 rounded-full" style={{ background: s.color ?? 'var(--link)' }} />{s.name}</span>)}
    </div>
  )
}

export const Cap = ({ children, className }: { children: ReactNode; className?: string }) => <div className={cn('text-[11px] font-semibold uppercase tracking-[.06em]', className)} style={{ color: T2 }}>{children}</div>
export const Muted = ({ children, className }: { children: ReactNode; className?: string }) => <span className={cn('text-[12px] font-medium', className)} style={{ color: T3 }}>{children}</span>
export const Delta = ({ text, down }: { text: string | null; down?: boolean }) => (text ? <span className="font-mono text-[12px] font-semibold tracking-tight" style={{ color: down ? 'var(--danger)' : 'var(--success)' }}>{text}</span> : null)
