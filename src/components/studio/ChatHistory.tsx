import { useCallback, useEffect, useRef, useState } from 'react'
import { format, isThisYear, isToday, isYesterday } from 'date-fns'
import type { ID } from '#/types'
import type { SearchHit, ThreadInfo } from '#/genius/threads/contracts'
import { exportChats, exportDesigns, listThreads, searchThreads, updateThread } from '#/genius/service/chatThreads'
import { causeOf, newChatBlocked, useChatStatus, type ChatCause } from '#/stores/chatStatusStore'
import { deleteChat } from '#/stores/studioStore'
import { useAuthStore } from '#/genius/auth/authStore'
import { SavedDesigns } from './SavedDesigns'
import { Drawer } from '#/components/ui/Modal'
import { Button } from '#/components/ui/Button'
import { SearchInput } from '#/components/ui/controls'
import { Menu } from '#/components/ui/Menu'
import { Icon } from '#/components/ui/Icon'
import { Skeleton } from '#/components/ui/misc'
import { Loader2 } from 'lucide-react'
import { confirmDialog, promptDialog, toast } from '#/utils/toast'
import { downloadText } from '#/utils/download'
import { toCsv } from '#/utils/csv'
import { cn } from '#/utils/id'

const LIST_PAGE = 30, HIT_PAGE = 20
const LOAD_TEXT: Partial<Record<ChatCause, string>> = {
  offline: 'You are offline. Your chats appear here when the connection is back.',
  session: 'You are signed out. Sign in again to see your chats.',
  access: 'You no longer have access to this workspace, so its chats cannot be shown.',
  setup: 'Chat history needs a database update first. The workspace owner has to apply migrations 1000 and 1010.',
}
const when = (t: string) => { const d = new Date(t); return isToday(d) ? format(d, 'HH:mm') : isYesterday(d) ? 'Yesterday' : format(d, isThisYear(d) ? 'd MMM' : 'd MMM yyyy') }

/** the matching words in bold; the text itself is only ever shown as text */
function Marked({ text, query }: { text: string; query: string }) {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  if (!words.length) return <>{text}</>
  const parts = text.split(new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'giu'))
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i} className="rounded-xs bg-primary/20 text-fg">{p}</mark> : p))}</>
}

interface Page<T> { rows: T[]; more: boolean; state: 'loading' | 'ready' | 'failed'; cause?: ChatCause }
const EMPTY = { rows: [], more: false, state: 'loading' as const }

/**
 * The saved conversations of this person in this workspace: open, search in titles and messages, rename, archive, delete, export. Everything
 * is read from the database page by page; nothing here asks a model. What comes back for an earlier search, workspace or account is dropped.
 */
export function ChatHistory({ ws, open, onClose, onOpen, onNew }: { ws: ID; open: boolean; onClose: () => void; onOpen: (threadId: string, at?: { seq: number; id: string }) => void; onNew: () => void }) {
  const user = useAuthStore((s) => s.userId)
  const support = useChatStatus((s) => s.support)
  const blocked = useChatStatus(newChatBlocked)
  const current = useChatStatus((s) => s.threads[ws])
  const [tab, setTab] = useState<'active' | 'archived'>('active')
  const [typed, setTyped] = useState('')
  const [query, setQuery] = useState('')
  const [list, setList] = useState<Page<ThreadInfo>>(EMPTY)
  const [hits, setHits] = useState<Page<SearchHit>>(EMPTY)
  const [exporting, setExporting] = useState('')
  const turn = useRef(0)
  const box = useRef<HTMLDivElement | null>(null)

  useEffect(() => { const t = setTimeout(() => setQuery(typed.trim()), 250); return () => clearTimeout(t) }, [typed])
  // another workspace or account: nothing of the one before stays on screen, not even for a moment
  useEffect(() => { turn.current++; setList(EMPTY); setHits(EMPTY); setTyped(''); setQuery(''); setTab('active') }, [ws, user])
  // an old search left in the box would look like chats that went missing: the list opens whole
  useEffect(() => { if (!open) { setTyped(''); setQuery(''); setTab('active'); setList(EMPTY); setHits(EMPTY) } }, [open])

  const load = useCallback(async (more?: { list?: ThreadInfo; hit?: SearchHit }) => {
    const mine = ++turn.current
    const fresh = () => turn.current === mine
    if (!more || more.list) setList((x) => ({ ...x, state: 'loading' }))
    if (!more || more.hit) setHits((x) => ({ ...x, state: 'loading' }))
    const threads = async () => {
      if (more?.hit) return
      try {
        // titles only while searching: what is in the messages has its own list below
        const rows = query
          ? (await Promise.all((['active', 'archived'] as const).map((status) => listThreads(ws, { status, query })))).flat().filter((t) => t.title.toLowerCase().includes(query.toLowerCase())).slice(0, LIST_PAGE)
          : await listThreads(ws, { status: tab, ...(more?.list ? { before: { at: more.list.lastActivityAt, id: more.list.id } } : {}) })
        if (fresh()) setList((x) => { const have = new Set(more ? x.rows.map((t) => t.id) : []); return { rows: [...(more ? x.rows : []), ...rows.filter((t) => !have.has(t.id))], more: !query && rows.length >= LIST_PAGE, state: 'ready' } })
      } catch (e) { if (fresh()) setList((x) => ({ rows: causeOf(e) === 'access' || causeOf(e) === 'session' ? [] : x.rows, more: false, state: 'failed', cause: causeOf(e) })) }
    }
    const messages = async () => {
      if (more?.list || !query) return
      try {
        const rows = await searchThreads(ws, query, more?.hit ? { after: { at: more.hit.at, threadId: more.hit.threadId, seq: more.hit.seq } } : {})
        if (fresh()) setHits((x) => ({ rows: [...(more ? x.rows : []), ...rows], more: rows.length >= HIT_PAGE, state: 'ready' }))
      } catch (e) { if (fresh()) setHits((x) => ({ rows: causeOf(e) === 'access' || causeOf(e) === 'session' ? [] : x.rows, more: false, state: 'failed', cause: causeOf(e) })) }
    }
    await Promise.all([threads(), messages()])
  }, [ws, tab, query])

  const usable = open && !!user && support?.threads !== false
  // also when the shown chat changes: a new one has its place in the list as soon as it is saved
  useEffect(() => { if (usable) void load(); return () => { turn.current++ } }, [usable, load, current?.id, current?.saved, user])
  useEffect(() => {
    if (!usable) return
    const again = () => void load()
    window.addEventListener('online', again)
    return () => window.removeEventListener('online', again)
  }, [usable, load])

  const act = async (title: string, run: () => Promise<unknown>) => {
    try { await run(); await load() } catch (e) { const c = causeOf(e); toast.error(title, c === 'offline' ? 'You are offline. Nothing was changed.' : c === 'access' ? 'You no longer have access to this chat.' : 'Nothing was changed. Please try again.') }
  }
  const rename = async (t: ThreadInfo) => {
    const title = (await promptDialog({ title: 'Rename chat', label: 'Name', initial: t.title, confirmLabel: 'Rename' }))?.trim()
    if (title && title !== t.title) await act('Not renamed', () => updateThread(ws, t.id, { title }))
  }
  const remove = async (t: ThreadInfo) => {
    if (!(await confirmDialog({ title: `Delete “${t.title || 'Untitled chat'}”?`, message: 'The chat and its messages are removed for good, on every device, with the files attached to it and what Genius learned from chats in this workspace. Records and files it created stay. To only put it away, archive it.', confirmLabel: 'Delete chat', danger: true }))) return
    await act('Not deleted', async () => { await deleteChat(ws, t.id); toast.success('Chat deleted') })
    // the row that had the focus is gone
    box.current?.querySelector<HTMLElement>('input')?.focus()
  }
  const archive = (t: ThreadInfo) => act('Not changed', () => updateThread(ws, t.id, { status: t.status === 'active' ? 'archived' : 'active' }))
  const save = async (kind: 'json' | 'csv') => {
    if (exporting) return
    setExporting('Reading your chats…')
    try {
      const r = await exportChats(ws, (n, of) => setExporting(of ? `${n} of ${of} messages` : `${n} messages`))
      const stamp = format(new Date(), 'yyyyMMdd-HHmm')
      // null in the file: this database does not keep them, or cannot give all of them (before migration 1040)
      const more = kind === 'json' ? { files: await (await import('#/genius/service/chatFiles')).listMyFiles(ws), designs: await exportDesigns(ws, r.manifest?.at) } : null
      if (kind === 'json') downloadText(JSON.stringify({ ...r, ...more }, null, 2), `zedue-chats-${stamp}.json`, 'application/json')
      else downloadText(toCsv([['Chat', 'Chat ID', 'Number', 'Time', 'From', 'Kind', 'Text'], ...r.messages.map((m) => [m.title, m.threadId, m.seq, m.at, m.role, m.kind, textOf(m.item)].map((x) => String(x ?? '')))]), `zedue-chats-${stamp}.csv`, 'text/csv')
      toast.success('Chats exported', `${r.messages.length} ${r.messages.length === 1 ? 'message' : 'messages'}, everything up to the moment you started.`)
    } catch (e) { toast.error('Export stopped', causeOf(e) === 'access' ? 'You no longer have access to this workspace. No file was made.' : 'It could not be read completely, so no file was made. Please try again.') } finally { setExporting('') }
  }
  /** up and down move through the rows, like in a list */
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const rows = [...(box.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])], at = rows.indexOf(document.activeElement as HTMLElement)
    if (at < 0 && (document.activeElement?.tagName !== 'INPUT' || e.key === 'ArrowUp')) return
    e.preventDefault()
    if (at === 0 && e.key === 'ArrowUp') box.current?.querySelector<HTMLElement>('input')?.focus()
    else rows[Math.min(Math.max(at + (e.key === 'ArrowDown' ? 1 : -1), 0), rows.length - 1)]?.focus()
  }

  const nothing = !!query && list.state === 'ready' && hits.state === 'ready' && !list.rows.length && !hits.rows.length
  const failed = list.state === 'failed' ? list.cause : hits.state === 'failed' ? hits.cause : undefined
  const loading = list.state === 'loading' || (!!query && hits.state === 'loading')
  return (
    <Drawer open={open} onClose={onClose} title="Chats" width="max-w-md" actions={usable && (
      <Menu align="right" label="Export chats" items={[{ label: 'Export as JSON (complete)', icon: 'FileJson', onClick: () => void save('json') }, { label: 'Export as CSV (text only)', icon: 'FileSpreadsheet', onClick: () => void save('csv') }]}
        trigger={({ toggle, ref, open: on }) => <button ref={ref} type="button" aria-label="Export chats" title="Export chats" aria-expanded={on} disabled={!!exporting} onClick={toggle} className="rounded-lg p-1.5 text-muted transition-colors hover:bg-subtle hover:text-fg disabled:opacity-50"><Icon name="Download" size={16} /></button>} />
    )}>
      <div ref={box} onKeyDown={onKey} className="flex min-h-full flex-col gap-2 p-3" data-testid="chat-history">
        <Button icon="SquarePen" disabled={!!blocked} title={blocked || undefined} onClick={onNew} className="w-full justify-center">New chat</Button>
        {!user ? <Notice text="Sign in to keep your chats and find them again on every device." />
          : support && !support.threads ? <Notice text={blocked} />
          : (
            <>
              <SearchInput value={typed} onChange={setTyped} placeholder="Search titles and messages" />
              {!query && (
                <div role="group" aria-label="Which chats" className="flex gap-1">
                  {(['active', 'archived'] as const).map((s) => <button key={s} type="button" aria-pressed={tab === s} onClick={() => { setList(EMPTY); setTab(s) }} className={cn('h-7 rounded-lg px-2.5 text-[12.5px]', tab === s ? 'bg-subtle font-medium text-fg' : 'text-muted hover:text-fg')}>{s === 'active' ? 'Recent' : 'Archived'}</button>)}
                </div>
              )}
              <p role="status" className="sr-only">{loading ? 'Loading chats' : failed ? 'Chats could not be loaded' : nothing ? 'No matches' : query ? `${list.rows.length} chats, ${hits.rows.length}${hits.more ? ' or more' : ''} messages found` : ''}</p>
              {exporting && <p className="px-1 text-[12px] text-muted" aria-live="polite">Exporting: {exporting}</p>}
              {failed && (
                <div role="alert" className="flex flex-wrap items-center gap-x-2 rounded-lg bg-subtle px-3 py-2 text-[12.5px]">
                  <span>{LOAD_TEXT[failed] ?? 'Your chats could not be loaded. They are still saved.'}</span>
                  {failed === 'session' ? <a href="/login?next=/genius" className="font-medium text-link hover:underline">Sign in</a> : <button type="button" onClick={() => void load()} className="font-medium text-link hover:underline">Retry</button>}
                </div>
              )}
              {loading && !list.rows.length && !hits.rows.length && <div aria-hidden className="space-y-2 px-1 pt-1" data-testid="chat-list-skeleton">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-9 w-full rounded-lg motion-reduce:animate-none" />)}</div>}
              {loading && (list.rows.length > 0 || hits.rows.length > 0) && <p className="flex items-center gap-1.5 px-2 text-xs text-muted" aria-hidden><Loader2 size={13} className="motion-safe:animate-spin" /></p>}
              {nothing && <Notice text={`Nothing found for “${query}”.`} />}
              {!query && list.state === 'ready' && !list.rows.length && <Notice text={tab === 'active' ? 'No saved chats yet. A chat is saved from its first message.' : 'No archived chats.'} />}
              {list.rows.length > 0 && (
                <ul aria-label={query ? 'Chats with this title' : 'Chats'} className="space-y-0.5">
                  {list.rows.map((t) => (
                    <li key={t.id} className="group/chat flex items-center gap-1 rounded-lg pr-1 hover:bg-subtle focus-within:bg-subtle">
                      <button type="button" data-row aria-current={current?.id === t.id ? 'page' : undefined} onClick={() => onOpen(t.id)} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px]">
                        <span className={cn('min-w-0 flex-1 truncate', current?.id === t.id && 'font-medium')}><Marked text={t.title || 'Untitled chat'} query={query} /></span>
                        {query && t.status === 'archived' && <span className="shrink-0 text-[11px] text-muted-2">Archived</span>}
                        <time dateTime={t.lastActivityAt} className="shrink-0 text-[11.5px] text-muted-2 tabular-nums">{when(t.lastActivityAt)}</time>
                      </button>
                      {t.mine && (
                        <Menu align="right" label={`Options for ${t.title || 'chat'}`} items={[
                          { label: 'Rename', icon: 'Pencil', onClick: () => void rename(t) },
                          { label: t.status === 'active' ? 'Archive' : 'Move back to recent', icon: t.status === 'active' ? 'Archive' : 'ArchiveRestore', onClick: () => void archive(t) },
                          { divider: true },
                          { label: 'Delete', icon: 'Trash2', danger: true, onClick: () => void remove(t) },
                        ]} trigger={({ toggle, ref, open: on }) => <button ref={ref} type="button" aria-label={`Options for ${t.title || 'chat'}`} aria-expanded={on} onClick={toggle} className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted hover:text-fg"><Icon name="Ellipsis" size={15} /></button>} />
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {usable && !query && tab === 'active' && <SavedDesigns ws={ws} onOpened={onClose} />}
              {list.more && <Button size="sm" disabled={loading} onClick={() => void load({ list: list.rows.at(-1) })} className="self-center">{list.state === 'loading' ? 'Loading…' : 'Show more'}</Button>}
              {query && hits.rows.length > 0 && (
                <>
                  <h3 className="section-label px-1 pt-1">In messages</h3>
                  <ul aria-label="Messages" className="space-y-0.5">
                    {hits.rows.map((h) => (
                      <li key={`${h.threadId}/${h.id}`}>
                        <button type="button" data-row onClick={() => onOpen(h.threadId, { seq: h.seq, id: h.id })} className="block w-full rounded-lg px-2.5 py-2 text-left hover:bg-subtle">
                          <span className="flex items-center gap-2 text-[11.5px] text-muted"><span className="min-w-0 flex-1 truncate">{h.title || 'Untitled chat'}{h.status === 'archived' ? ' · Archived' : ''} · {h.role === 'user' ? 'You' : 'Genius'}</span><time dateTime={h.at} className="shrink-0 tabular-nums">{when(h.at)}</time></span>
                          <span className="mt-0.5 line-clamp-2 text-[13px] leading-snug break-words"><Marked text={h.text} query={query} /></span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {hits.more && <Button size="sm" disabled={loading} onClick={() => void load({ hit: hits.rows.at(-1) })} className="self-center">{hits.state === 'loading' ? 'Loading…' : 'Show more messages'}</Button>}
                </>
              )}
            </>
          )}
      </div>
    </Drawer>
  )
}

const textOf = (item: unknown): string => { const x = (item ?? {}) as Record<string, unknown>; return String(x.text ?? x.response ?? x.title ?? x.request ?? '') }
const Notice = ({ text }: { text: string }) => <p className="px-3 py-8 text-center text-[13px] leading-relaxed text-muted">{text}</p>
