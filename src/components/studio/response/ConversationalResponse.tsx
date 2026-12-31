import { useEffect, useRef, useState } from 'react'
import { Markdown } from '#/components/ui/ai-agent-response'
import { cn } from '#/utils/id'
import { CopyButton } from './CopyButton'
import { nextReveal, REVEAL_TICK_MS } from './reveal'
import { SourceCitation, type Src } from './SourceCitation'

const BODY = 'text-[14.5px] leading-[24px] text-fg/90'

/**
 * Streams without moving the page: the message so far is laid out invisibly first, so the space it needs is reserved, and the text is
 * revealed over it a few characters at a time. While more text is still arriving (`growing`) the reveal carries on from what is already
 * drawn; it is only done once the reply is complete. Reduced-motion users get the text at once.
 */
export function StreamingResponse({ text, growing, onDone }: { text: string; growing?: boolean; onDone?: () => void }) {
  const [n, setN] = useState(0)
  // the timer reads the newest text from here: new text must never restart it, or words arriving faster than a tick would never be drawn
  const now = useRef({ at: 0, total: 0, growing, onDone })
  now.current = { ...now.current, total: text.length, growing, onDone }
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  useEffect(() => {
    const stop = () => { clearInterval(timer.current); timer.current = undefined }
    const caughtUp = () => { stop(); if (!now.current.growing) now.current.onDone?.() }
    const still = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    // a shorter text is another text
    if (now.current.at > text.length) now.current.at = 0
    if (still) { now.current.at = text.length; setN(text.length) }
    if (now.current.at >= text.length) { caughtUp(); return }
    timer.current ??= setInterval(() => { const c = now.current; c.at = nextReveal(c.at, c.total); setN(c.at); if (c.at >= c.total) caughtUp() }, REVEAL_TICK_MS)
  }, [text, growing])
  useEffect(() => () => { clearInterval(timer.current); timer.current = undefined }, [])
  // cut at a word boundary so half a word (or half a markdown marker) is never drawn
  const cut = n >= text.length ? text : text.slice(0, n).replace(/[^\s]*$/, '')
  return (
    <div className="relative" aria-live="polite" aria-busy={n < text.length}>
      <div aria-hidden="true" className="invisible select-none"><Markdown text={text} className={BODY} /></div>
      <div className="absolute inset-0"><Markdown text={cut} className={BODY} /></div>
    </div>
  )
}

/** The default reply: prose on the page, no bubble and no border. Copy appears on hover or focus, in the corner, without taking space. */
export function ConversationalResponse({ text, live, growing, onStreamed, sources, className }: { text: string; live?: boolean; /** more of it is still arriving */ growing?: boolean; onStreamed?: () => void; sources?: Src[]; className?: string }) {
  return (
    <div className={cn('group/msg relative max-w-[min(100%,680px)] pr-8', className)} data-testid="conversational-response">
      {live ? <StreamingResponse text={text} growing={growing} onDone={onStreamed} /> : <Markdown text={text} className={cn(BODY, 'rise-in')} />}
      {sources && sources.length > 0 && <div className="mt-3"><SourceCitation sources={sources} /></div>}
      <CopyButton text={text} className="absolute right-0 top-0" />
    </div>
  )
}
