import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Activity, Check, ArrowDown, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Loader2, RotateCcw } from 'lucide-react'
import type { Question } from '#/genius/blueprint/schema'
import type { QuestionAnswer } from '#/genius/state/types'
import type { ChatItem, TurnFailure } from '#/stores/studioStore'
import { FAILURE_SHORT } from '#/lib/api'
import { copyText } from '#/utils/download'
import { humanFailureText } from '#/genius/intelligence/recovery'
import { QuietLoading, Skeleton } from '#/components/ui/misc'
import { Markdown } from '#/components/ui/ai-agent-response'
import { cn } from '#/utils/id'
import { ActivityCard } from './ActivityCard'
import { ApprovalCard } from './ApprovalCard'
import { ServerRunCard } from './ServerRunCard'
import { AssistantMessage } from './response/AssistantMessage'
import { parsePresentation } from '#/genius/present/contract'
import { UserMessage } from './UserMessage'
import { AppConnectCard } from './AppConnectCard'

export { Composer } from './Composer'

export const EXAMPLE_PROMPTS = [
  'A CRM for my school academy: students, guardians, classes, attendance and fees',
  'A CRM for a letting agency with landlords, properties, enquiries, tenancies and rent payments',
  'A sales CRM for a small agency: contacts, companies, deals and follow-ups',
]

/** A line of text that settles in out of a blur each time it changes. */
export function BlurText({ text, className }: { text: string; className?: string }) {
  return <span key={text} className={cn('blur-in inline-block', className)}>{text}</span>
}

function QaRow({ item }: { item: Extract<ChatItem, { kind: 'qa' }> }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="rise-in">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex h-[26px] w-full items-center gap-1.5 rounded-xs text-left text-[12px] leading-[18px] text-muted transition-colors hover:text-fg">
        <span className="flex w-[22px] shrink-0 justify-center"><ChevronRight size={14} className={cn('transition-transform duration-150', open && 'rotate-90')} /></span>
        <span className="flex-1">{item.title}</span>
      </button>
      {open && (
        <dl className="ml-[12px] space-y-2 border-l border-line-strong py-1 pl-5">
          {item.pairs.map((p, i) => (
            <div key={i}>
              <dt className="text-xs text-muted">{p.q}</dt>
              <dd className="mt-0.5 text-[13px]">{p.a}{p.auto && <span className="ml-2 text-[11px] text-muted-2">assumed</span>}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

/** the reading position of a conversation, in this tab only (a number, nothing of what was said) */
const PLACE = 'genius-place:'
const readPlace = (id: string) => { try { return sessionStorage.getItem(PLACE + id) ?? 0 } catch { return 0 } }
const savePlace = (id: string, left: number) => { try { if (left) sessionStorage.setItem(PLACE + id, String(Math.round(left))); else sessionStorage.removeItem(PLACE + id) } catch { /* no storage: it opens at the end */ } }

/** replies that finished streaming once; a remount (panel reopened, page switched) shows them whole */
const streamed = new Set<string>()
function rememberStream(id: string) {
  streamed.add(id)
  // Replies are already rendered complete when reopening a conversation; this cache only prevents
  // replaying recent live replies while the panel is still mounted.
  if (streamed.size > 2048) {
    const oldest = streamed.values().next().value
    if (oldest !== undefined) streamed.delete(oldest)
  }
}

/** Support details are available on demand, not a technical error block in the chat. */
function FailureDetails({failure}:{failure:TurnFailure}){
  const [copied,setCopied]=useState(false)
  const [manual,setManual]=useState('')
  const copy=async()=>{
    const text=[['Code',failure.code],['Status',String(failure.status||'no response')],['Trace id',failure.traceId],['Turn id',failure.turnId],['Request id',failure.requestId]].filter(x=>x[1]).map(x=>x.join(': ')).join('\n')
    const ok=await copyText(text);setCopied(ok);setManual(ok?'':text)
  }
  return <span className="inline-flex flex-wrap items-center gap-1" data-testid="failure-details">
    <button type="button" aria-label={copied?'Diagnostics copied':'Copy support details'} title={copied?'Diagnostics copied':'Copy support details'} onClick={()=>void copy()} className="inline-flex size-7 items-center justify-center rounded-md text-muted-2 hover:bg-subtle hover:text-fg">{copied?<Check size={13}/>:<Activity size={13}/>}</button>
    {manual&&<textarea readOnly aria-label="Support details to copy" value={manual} rows={4} className="w-full rounded border border-line p-2 text-xs"/>}
  </span>
}

function RetryButton({ item, onRetry, disabled }: { item: Extract<ChatItem, { kind: 'assistant' }>; onRetry?: () => void; disabled?: boolean }) {
  if (!onRetry || !item.retry) return null
  return (
    <button type="button" onClick={onRetry} disabled={disabled || item.retrying} className="mt-1 inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted transition hover:bg-subtle hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-link disabled:opacity-50" data-testid="retry-response">
      <RotateCcw size={12} aria-hidden="true" className={cn(item.retrying && 'animate-spin')} />{item.retrying ? 'Retrying…' : 'Try again'}
    </button>
  )
}

/** An AI reply: markdown, revealed a few characters at a time when it has just arrived. Errors and notes appear whole. */
const AssistantText = memo(function AssistantText({ item, live, onRetry, busy }: { item: Extract<ChatItem, { kind: 'assistant' }>; live: boolean; onRetry?: () => void; busy?: boolean }) {
  const cls = cn('text-[14px] leading-[22px] break-words [overflow-wrap:anywhere]', item.tone === 'muted' && 'text-muted!')
  if (item.tone === 'error') {
    return (
      <div role="status" data-testid="conversational-failure" className="min-w-0">
        <div className="min-w-0">
          <Markdown text={humanFailureText(item.text,item.failure?.kind??'unknown',item.failure?.code,item.failure?.status)} className={cn(cls, 'min-w-0')} />
          <RetryButton item={item} onRetry={onRetry} disabled={busy} />
          {item.failure && <FailureDetails failure={item.failure} />}
        </div>
      </div>
    )
  }
  if (item.tone === 'muted') return <Markdown text={item.text} className={cn(cls, 'rise-in')} />
  // the typed presentation (when the server supplied one) picks the interface; otherwise this is a conversational reply
  const presentation = item.presentation ? parsePresentation(item.presentation, item.text) : undefined
  const reply = <AssistantMessage text={item.text} presentation={presentation} live={live && !streamed.has(item.id) && !item.incomplete} growing={busy} onStreamed={() => rememberStream(item.id)} />
  if (!item.incomplete) return item.recovery?<>{reply}<FailureDetails failure={{...item.recovery,kind:'validation'}}/></>:reply
  // the stream stopped part-way: what arrived stays readable, and it is clearly not a finished answer
  return (
    <div data-testid="incomplete-response">
      {reply}
      <div className="mt-2 text-muted" role="status">
        <div className="min-w-0 flex-1 text-[13px] leading-[20px]">
          <p>I couldn’t finish this reply{item.failure ? `: ${FAILURE_SHORT[item.failure.kind]}` : ''}.{item.retry?' You can try again.':''}</p>
          <RetryButton item={item} onRetry={onRetry} disabled={busy} />
          {item.failure && <FailureDetails failure={item.failure} />}
        </div>
      </div>
    </div>
  )
})

/** the buttons of a proposed change (the workspace is bound by the caller) */
export interface ActionHandlers { approve: (id: string) => void; cancel: (id: string) => void; refresh: (id: string) => void }

/** Limit mounted rich responses, cards, markdown and observers even after many history pages have been fetched.
 *  The store and thread service still retain all loaded messages; these bounds never affect context or persistence. */
export const CHAT_WINDOW = 48
const OVERLAP = 6
const PAGE_STEP = CHAT_WINDOW - OVERLAP
const ARCHIVE_AGE=7*24*60*60*1000
const archiveDay=(item:ChatItem|undefined)=>{
  const at=item?.historyAt
  if(!at)return undefined
  const date=new Date(at)
  return Number.isFinite(date.getTime())&&Date.now()-date.getTime()>=ARCHIVE_AGE?date.toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'}):undefined
}
type ScrollRequest = { id?: string; offset?: number; focus?: boolean; bottom?: boolean }
const isPendingCard = (c: ChatItem) =>
  (c.kind === 'approval' && (c.state === 'waiting' || c.state === 'running')) ||
  (c.kind === 'serverRun' && (c.busy || c.lifecycle === 'awaiting_approval' || c.lifecycle === 'applying'))
const WINDOW_PLACE = 'genius-window:'
const readWindow = (id?: string) => { try { return id ? sessionStorage.getItem(WINDOW_PLACE + id) : null } catch { return null } }
const saveWindow = (id: string, value: string | null) => { try { if (value) sessionStorage.setItem(WINDOW_PLACE + id, value); else sessionStorage.removeItem(WINDOW_PLACE + id) } catch { /* only presentation state */ } }

/** The conversation opens at its latest messages. History is read in small, overlapping windows rather than
 * mounting every rich response ever written. Pending cards and search hits can be reached directly. */
export function ChatList({ chat, waiting, running, readOnly, footer, onLink, onServerRun, onAction, onRetryItem, onViewChanges, className, earlier, jump, keep, follow, loading: historyLoading, loadFailed }: { loading?: boolean; loadFailed?: boolean; readOnly?: boolean; /** composing a new message explicitly returns to the ongoing exchange */ follow?: number; /** loads the messages before the first one; only there when there are any */ earlier?: () => Promise<boolean>; /** goes to this message (`n` changes with every wish) */ jump?: { id: string; n: number }; /** the conversation whose reading position is remembered in this tab */ keep?: string; chat: ChatItem[]; /** opens Review changes on this card (only where there is such a place) */ onViewChanges?: (id: string) => void; onAction?: ActionHandlers; onServerRun?: { approve: (id: string) => void; cancel: (id: string) => void }; /** "Try again" on a failed request (same text, same request id) */ onRetryItem?: (id: string) => void; waiting: boolean; running: boolean; footer?: React.ReactNode; className?: string; onLink?: (link: NonNullable<Extract<ChatItem, { kind: 'assistant' }>['link']>) => void }) {
  const box = useRef<HTMLDivElement | null>(null)
  const pinned = useRef(true)
  const [scrolledAway,setScrolledAway]=useState(false)
  const first = useRef(true)
  const [initialTail] = useState(() => chat.at(-1)?.id)
  const [endId, setEndId] = useState<string | null>(() => readWindow(keep))
  const [reading, setReading] = useState<'' | 'loading' | 'failed'>('')
  const [scrollRequest, setScrollRequest] = useState<ScrollRequest | null>(null)
  const loading = useRef(false)
  const remoteAnchor = useRef<{ first: string; offset: number } | null>(null)
  const jumped = useRef<number | undefined>(undefined)
  const followed = useRef(follow)
  // An id, not an array index, anchors the history window when older pages arrive or another device writes.
  // Only the latest window follows new turns; reading a history window should never jump to the end.
  const tail = chat.at(-1)?.id
  const [previousTail, setPreviousTail] = useState(tail)
  const indexes = useMemo(() => new Map(chat.map((item, i) => [item.id, i])), [chat])
  if (previousTail !== tail) {
    setPreviousTail(tail)
    if (!endId && previousTail && indexes.has(previousTail) && !pinned.current) setEndId(previousTail)
  }
  const endIndex = endId ? indexes.get(endId) : undefined
  if (endId && endIndex === undefined && chat.length) setEndId(null)
  const end = endIndex === undefined ? chat.length : endIndex + 1
  const hardStart = Math.max(0, end - CHAT_WINDOW)
  // Prefer the beginning of a user exchange, not a calendar boundary. A small
  // overlap preserves adjacent context while keeping the DOM firmly bounded.
  const candidates=hardStart>0?chat.slice(hardStart,Math.min(end,hardStart+OVERLAP)):[]
  const firstDay=archiveDay(chat[hardStart])
  const dayStart=firstDay?candidates.findIndex((c,i)=>i>0&&!!archiveDay(c)&&archiveDay(c)!==firstDay&&c.kind==='user'):-1
  const contextStart=dayStart>=0?dayStart:candidates.findIndex(c=>c.kind==='user')
  const start = contextStart >= 0 ? hardStart + contextStart : hardStart
  const latest = end === chat.length
  const visible = chat.slice(start, end)
  const pendingOutside = chat.find((c, i) => (i < start || i >= end) && isPendingCard(c))
  const findMessage = (id: string) => Array.from(box.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? []).find((el) => el.dataset.messageId === id)
  const offsetOf = (id: string) => {
    const el = box.current, row = findMessage(id)
    return el && row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : 0
  }
  const pageTo = (exclusiveEnd: number, request: ScrollRequest = {}) => {
    const bounded = Math.min(chat.length, Math.max(1, exclusiveEnd))
    const atLatest = bounded === chat.length
    pinned.current = atLatest && !!request.bottom
    setEndId(atLatest ? null : chat[bounded - 1]?.id ?? null)
    setScrollRequest(request)
  }
  const jumpTo = (id: string) => {
    const i = indexes.get(id)
    if (i === undefined) return false
    remoteAnchor.current = null
    pageTo(Math.min(chat.length, Math.max(CHAT_WINDOW, i + 1 + Math.floor(CHAT_WINDOW / 2))), { id, focus: true })
    return true
  }
  const previousPage = async () => {
    if (loading.current) return
    const firstId = chat[start]?.id
    if (start > 0 && firstId) {
      pageTo(Math.min(end - 1, start + OVERLAP), { id: firstId, offset: offsetOf(firstId), focus: true })
      return
    }
    if (!earlier) return
    remoteAnchor.current = firstId ? { first: firstId, offset: offsetOf(firstId) } : null
    loading.current = true
    setReading('loading')
    try {
      const ok = await earlier()
      if (!ok) remoteAnchor.current = null
      setReading(ok ? '' : 'failed')
    } catch {
      remoteAnchor.current = null
      setReading('failed')
    } finally { loading.current = false }
  }
  // The newly loaded items are prepended by the existing thread service. Keep an overlapping row at the
  // same viewport offset, rather than scrolling into the old page or replaying archived replies as live.
  useLayoutEffect(() => {
    const anchor = remoteAnchor.current
    if (!anchor) return
    const i = indexes.get(anchor.first)
    if (i !== undefined && i > 0) {
      remoteAnchor.current = null
      pageTo(i + OVERLAP, { id: anchor.first, offset: anchor.offset, focus: true })
    } else if (reading !== 'loading') remoteAnchor.current = null
  }, [chat, reading])
  useLayoutEffect(() => {
    if (jump && jumped.current !== jump.n && jumpTo(jump.id)) jumped.current = jump.n
  }, [jump, chat])
  useLayoutEffect(() => {
    if (followed.current === follow) return
    followed.current = follow
    remoteAnchor.current = null
    pageTo(chat.length, { bottom: true })
  }, [follow])
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    if (scrollRequest) {
      first.current = false
      const row = scrollRequest.id && findMessage(scrollRequest.id)
      if (row) {
        if (scrollRequest.offset !== undefined) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - scrollRequest.offset
        else row.scrollIntoView?.({ block: 'center', behavior: 'auto' })
        if (scrollRequest.focus) (row.querySelector<HTMLElement>('[id^="card-"]') ?? row).focus({ preventScroll: true })
      } else if (scrollRequest.bottom) el.scrollTop = el.scrollHeight
      else el.scrollTop = 0
      setScrollRequest(null)
      return
    }
    if (first.current) {
      first.current = false
      pinned.current = latest && (!keep || Number(readPlace(keep)) <= 96)
      if (keep) {
        const at = Number(readPlace(keep))
        if (at > 96) { el.scrollTop = Math.max(0, el.scrollHeight - at); return }
      }
      el.scrollTop = latest ? el.scrollHeight : 0
    } else if (latest && pinned.current) el.scrollTop = el.scrollHeight
  }, [chat, start, end, latest, scrollRequest, keep, waiting, running])
  useEffect(() => { if (keep && chat.length) saveWindow(keep, latest ? null : endId) }, [keep, latest, endId, chat.length])
  const followsLatest = useRef(latest)
  followsLatest.current = latest
  useEffect(() => {
    const el = box.current
    if (!el || typeof MutationObserver === 'undefined') return
    const onScroll = () => {
      const left = el.scrollHeight - el.scrollTop
      pinned.current = followsLatest.current && left - el.clientHeight < 96
      setScrolledAway(left - el.clientHeight >= 96)
      if (keep) savePlace(keep, pinned.current ? 0 : left)
    }
    // Streaming and expanded cards may grow without an array change. Follow only if the reader is
    // already at the latest end. Schedule once per frame even if many text mutations land together.
    let frame: number | undefined
    const mo = new MutationObserver(() => {
      if (frame !== undefined || !pinned.current || !followsLatest.current) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (pinned.current && followsLatest.current) el.scrollTop = el.scrollHeight
      })
    })
    el.addEventListener('scroll', onScroll, { passive: true })
    mo.observe(el, { childList: true, subtree: true, characterData: true })
    return () => { el.removeEventListener('scroll', onScroll); mo.disconnect(); if (frame !== undefined) cancelAnimationFrame(frame) }
  }, [keep])
  const showOlder = start > 0 || !!earlier
  const showRange = showOlder || !latest
  const newer = () => pageTo(end + PAGE_STEP, { id: chat[end - 1]?.id, focus: true })
  const newest = () => {
    remoteAnchor.current = null
    if (lastAssistant >= 0) rememberStream(chat[lastAssistant].id)
    setScrolledAway(false)
    pageTo(chat.length, { bottom: true })
  }
  const focusFirst = (c: ChatItem) => ({ id: `msg-${c.id}`, 'data-message-id': c.id, tabIndex: -1, className: 'max-w-full rounded-lg outline-offset-4' })
  // Only the newest answer received since opening may animate. Loaded older history and reopened pages show complete replies.
  let lastAssistant = chat.length - 1
  while (lastAssistant >= 0 && chat[lastAssistant].kind !== 'assistant') lastAssistant--
  const initialIndex = initialTail ? indexes.get(initialTail) ?? -1 : -1
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
    <div ref={box} className={cn('scroll-thin min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 [overflow-anchor:none]', className)} data-testid="chat-list">
      {historyLoading && (chat.length ? <div data-testid="chat-history-loading"><QuietLoading label="Loading conversation history" className="flex justify-center" /></div> :
        <div role="status" aria-live="polite" data-testid="chat-history-loading"><span className="sr-only">Loading your messages</span>
          <div aria-hidden="true" data-testid="chat-history-skeleton" className="mx-auto max-w-[680px] space-y-6 px-1 py-2">
            <Skeleton className="ml-auto h-11 w-3/5 rounded-xl" />
            <div className="space-y-2"><Skeleton className="h-3.5 w-5/6"/><Skeleton className="h-3.5 w-4/5"/><Skeleton className="h-3.5 w-2/5"/></div>
            <Skeleton className="ml-auto h-10 w-2/5 rounded-xl"/>
            <div className="space-y-2"><Skeleton className="h-3.5 w-11/12"/><Skeleton className="h-3.5 w-3/4"/><Skeleton className="h-3.5 w-1/2"/></div>
          </div></div>)}
      {loadFailed && !chat.length && !historyLoading && <p role="status" data-testid="chat-history-unavailable" className="mx-auto max-w-sm px-3 py-8 text-center text-sm text-muted">Your earlier messages could not be loaded.</p>}
      {showRange && (
        <div className="flex flex-wrap items-center justify-center gap-1 text-center text-xs text-muted" role="group" aria-label="Message history">
          {showOlder && <button type="button" data-testid="earlier-messages" disabled={reading === 'loading'} onClick={() => void previousPage()} className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 font-medium text-link transition hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-link disabled:opacity-60">
            {reading === 'loading' && <Loader2 size={14} aria-hidden className="motion-safe:animate-spin" />}
            {reading==='loading'?<span className="sr-only">Loading earlier messages</span>:reading==='failed'?'Try again':<><ChevronUp size={14}/>Earlier messages</>}
          </button>}
          <p className="sr-only">{visible.length ? `Showing ${start + 1}–${end} of ${chat.length} loaded messages` : 'No messages loaded'}{earlier ? ' · More history available' : ''}</p>
        </div>
      )}
      {pendingOutside && <div className="sticky top-0 z-[1] flex justify-center bg-app py-1"><button type="button" onClick={() => jumpTo(pendingOutside.id)} className="rounded-lg border border-line px-3 py-2 text-xs font-medium text-link hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-link">Go to pending action</button></div>}
      <div className="space-y-4" aria-live={latest && reading !== 'loading' && !historyLoading ? 'polite' : 'off'} aria-busy={!!historyLoading || reading === 'loading'} data-testid="chat-message-window">
        {visible.map((c, i) => {
          const wrapper = focusFirst(c)
          const day=archiveDay(c)
          const marker=day&&(i===0||archiveDay(visible[i-1])!==day)?<div className="mb-3 flex items-center justify-center gap-3 text-[11px] text-muted-2" data-testid="archive-day"><span className="h-px w-8 bg-line"/><time dateTime={c.historyAt}>{day}</time><span className="h-px w-8 bg-line"/></div>:null
          if (c.kind === 'user') return <div key={c.id} {...wrapper}>{marker}<UserMessage text={c.text} refs={c.refs} files={c.files} /></div>
          if (c.kind === 'assistant') {
            const live = latest && start + i === lastAssistant && start + i > initialIndex
            const text = <AssistantText item={c} live={live} busy={running} onRetry={c.retry && onRetryItem ? () => onRetryItem(c.id) : undefined} />
            if (c.appConnect) return <div key={c.id} {...wrapper}>{marker}<AppConnectCard action={c.appConnect} cardId={c.id} /></div>
            if (!c.link) return <div key={c.id} {...wrapper}>{marker}{text}</div>
            const link = c.link
            return <div key={c.id} {...wrapper}>{marker}{text}<button type="button" data-testid="chat-link" onClick={() => onLink?.(link)} className="mt-2 flex h-8 items-center gap-1.5 rounded-lg bg-subtle/70 px-3 text-[13px] font-medium text-link transition hover:bg-subtle">{link.label}<ChevronRight size={14} /></button></div>
          }
          if (c.kind === 'steps') return <div key={c.id} {...wrapper}>{marker}<ActivityCard item={c} /></div>
          if (c.kind === 'qa') return <div key={c.id} {...wrapper}>{marker}<QaRow item={c} /></div>
          if (c.kind === 'serverRun') return <div key={c.id} {...wrapper}>{marker}<ServerRunCard item={c} busy={c.busy || !onServerRun} readOnly={readOnly} onApprove={() => onServerRun?.approve(c.id)} onCancel={() => onServerRun?.cancel(c.id)} onViewChanges={onViewChanges && (() => onViewChanges(c.id))} /></div>
          if (c.kind === 'approval') return <div key={c.id} {...wrapper}>{marker}<ApprovalCard item={c} disabled={!onAction} readOnly={readOnly} onApprove={() => onAction?.approve(c.id)} onCancel={() => onAction?.cancel(c.id)} onRefresh={() => onAction?.refresh(c.id)} onViewChanges={onViewChanges && (() => onViewChanges(c.id))} /></div>
          return null
        })}
      </div>
      {!latest && <div className="flex flex-wrap items-center justify-center gap-2" role="group" aria-label="Newer messages">
        <button type="button" onClick={newer} disabled={reading === 'loading'} className="h-8 rounded-lg px-3 text-xs font-medium text-link transition hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-link disabled:opacity-60" aria-label="Show newer messages" title="Show newer messages"><ChevronDown size={15}/></button>

      </div>}
      {waiting && !chat.some((c) => c.kind === 'steps' && c.outcome === 'waiting') && <p role="status" className="rise-in text-[13px] font-medium">Waiting for your answer</p>}
      {footer && <div aria-live="polite">{footer}</div>}
    </div>
    {(!latest||scrolledAway)&&<button type="button" aria-label={chat.length>end?`Back to latest (${chat.length-end} newer)`:'Back to latest'} title="Back to latest" data-testid="jump-to-latest" onClick={newest} disabled={reading==='loading'} className="absolute bottom-3 left-1/2 z-10 flex size-9 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-surface text-fg shadow-pop hover:bg-subtle disabled:opacity-60"><ArrowDown size={18}/></button>}
    </div>
  )
}

/** The docked card above the composer: one question at a time, radio options, "Write your own…", Skip and Submit. */
const answerIn = (q: Question, picked: Record<string, string>) => (picked[q.id] ?? '').trim() || q.safeDefault || ''
/** questions with neither a choice nor a stated default: the first option is never taken for the person */
export const unanswered = (questions: Question[], picked: Record<string, string>) => questions.filter((q) => !answerIn(q, picked))
export const dockAnswers = (questions: Question[], picked: Record<string, string>, at = new Date().toISOString()): QuestionAnswer[] =>
  questions.flatMap((q) => { const answer = answerIn(q, picked); return answer ? [{ questionId: q.id, question: q.question, answer, at }] : [] })

export function ClarifyDock({ questions, onSubmit, onSkip, disabled }: { questions: Question[]; onSubmit: (a: QuestionAnswer[]) => void; onSkip: () => void; disabled?: boolean }) {
  const [i, setI] = useState(0)
  const [picked, setPicked] = useState<Record<string, string>>({})
  const [own, setOwn] = useState<Record<string, boolean>>({})
  const [collapsed, setCollapsed] = useState(false)
  const q = questions[Math.min(i, questions.length - 1)]
  if (!q) return null
  const value = picked[q.id]
  const isOwn = own[q.id]
  const canSubmit = !!value?.trim() || !!q.safeDefault
  const submit = () => {
    if (!canSubmit || disabled) return
    // nothing is filled in for a question that was not answered: it is shown next
    const next = unanswered(questions, picked)[0]
    if (next) { setI(questions.indexOf(next)); return }
    onSubmit(dockAnswers(questions, picked))
  }
  return (
    <div className="mx-3 mb-2 overflow-hidden rounded-xl border border-line bg-surface" role="group" aria-label="Clarifying question">
      <div className="flex items-start gap-3 px-3.5 pt-3 pb-2">
        <p className="flex-1 text-[13px] leading-snug font-medium">{q.question}</p>
        <button type="button" aria-label={collapsed ? 'Expand question' : 'Collapse question'} onClick={() => setCollapsed((c) => !c)} className="mt-0.5 text-muted hover:text-fg">
          {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
      </div>
      {!collapsed && (
        <div className="space-y-0.5 px-2 pb-1" role="radiogroup" aria-label={q.question}>
          {q.options.map((o) => {
            const on = value === o && !isOwn
            return (
              <button key={o} type="button" role="radio" aria-checked={on} onClick={() => { setPicked((p) => ({ ...p, [q.id]: o })); setOwn((p) => ({ ...p, [q.id]: false })) }} className={cn('flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] transition', on ? 'bg-subtle font-medium' : 'text-muted hover:bg-subtle/60 hover:text-fg')}>
                <Radio on={on} />{o}
              </button>
            )
          })}
          <div className={cn('flex items-center gap-3 rounded-lg px-2.5 py-1.5 text-[13px] transition', isOwn ? 'bg-subtle' : 'hover:bg-subtle/60')}>
            <button type="button" role="radio" aria-checked={!!isOwn} aria-label="Write your own answer" onClick={() => { setOwn((p) => ({ ...p, [q.id]: true })); setPicked((p) => ({ ...p, [q.id]: '' })) }}><Radio on={!!isOwn} /></button>
            <input aria-label={`Your own answer: ${q.question}`} value={isOwn ? (value ?? '') : ''} onFocus={() => { if (!isOwn) { setOwn((p) => ({ ...p, [q.id]: true })); setPicked((p) => ({ ...p, [q.id]: '' })) } }} onChange={(e) => setPicked((p) => ({ ...p, [q.id]: e.target.value }))} placeholder="Write your own..." className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-2" onKeyDown={(e) => e.key === 'Enter' && submit()} />
          </div>
        </div>
      )}
      <div className="flex items-center gap-1 border-t border-line px-2 py-2">
        <button type="button" aria-label="Previous question" disabled={i === 0} onClick={() => setI((n) => Math.max(0, n - 1))} className="flex size-7 items-center justify-center rounded-md text-muted hover:bg-subtle hover:text-fg disabled:opacity-30"><ChevronLeft size={16} /></button>
        <button type="button" aria-label="Next question" disabled={i >= questions.length - 1} onClick={() => setI((n) => Math.min(questions.length - 1, n + 1))} className="flex size-7 items-center justify-center rounded-md text-muted hover:bg-subtle hover:text-fg disabled:opacity-30"><ChevronRight size={16} /></button>
        {questions.length > 1 && <span className="ml-1 text-[11px] text-muted-2">{i + 1} of {questions.length}</span>}
        <button type="button" onClick={onSkip} disabled={disabled} title="Leave these questions to Genius" className="ml-auto h-7 rounded-md px-2.5 text-[13px] text-muted hover:text-fg disabled:opacity-40">Skip</button>
        <button type="button" onClick={submit} disabled={!canSubmit || disabled} className="h-7 rounded-full bg-primary px-3.5 text-[13px] font-medium text-white transition hover:bg-primary-strong disabled:opacity-40">Submit</button>
      </div>
    </div>
  )
}

function Radio({ on }: { on: boolean }) {
  return <span aria-hidden className={cn('flex size-4 shrink-0 items-center justify-center rounded-full border', on ? 'border-primary' : 'border-line-strong')}>{on && <span className="size-2 rounded-full bg-primary" />}</span>
}

