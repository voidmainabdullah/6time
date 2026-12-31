import { useCallback, useEffect, useRef, useState } from 'react'
import { Brain, Download, Pencil, Pin, Trash2 } from 'lucide-react'
import type { ID } from '#/types'
import { useAiMemoryStore } from '#/genius/state/aiMemoryStore'
import { emptyUserMemory, looksSecret, type MemoryKind } from '#/genius/ai/user-memory'
import { chatOfFact, correctAccountFact, exportAccountMemory, forgetAccountFact, forgetAccountMemory, readAccountMemory, switchMemory, type AccountFact, type AccountMemory } from '#/genius/service/accountMemory'
import { exportPrefs, readPrefs } from '#/genius/service/chatThreads'
import { day, type Pref } from '#/genius/memory/preference'
import { Button } from '#/components/ui/Button'
import { Switch } from '#/components/ui/controls'
import { confirmDialog, toast } from '#/utils/toast'
import { downloadText } from '#/utils/download'
import { cn } from '#/utils/id'

const KIND_LABEL: Record<MemoryKind, string> = {
  module: 'Module', alias: 'Naming', meeting: 'Meetings', timezone: 'Timezone', tone: 'Email tone', contact: 'Contact', preference: 'Preference', fact: 'Note',
}
/** one remembered thing: in this browser, on the account, or the same fact in both */
interface Row { id: string; kind: string; text: string; at: string; pinned?: boolean; local?: string; account?: AccountFact }
const same = (kind: string, key: string) => `${kind}:${key.trim().toLowerCase()}`
const why = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Please try again.')
const SECRET = 'That looks like a password, key or card number. The AI memory never keeps those.'

/**
 * What the AI remembers about the signed-in person: the facts it learned, on the account and in this browser, each with where it came from,
 * to correct or forget one by one, a switch that turns all of it off on every device, and a note the person adds themselves.
 */
export function AiMemoryPanel({ workspaceId, onOpenChat }: { workspaceId: ID; /** goes to the chat a fact was learned in */ onOpenChat?: (threadId: string) => void }) {
  const mem = useAiMemoryStore((s) => s.byWs[workspaceId]) ?? emptyUserMemory()
  const off = useAiMemoryStore((s) => s.off)
  const store = useAiMemoryStore.getState
  const [note, setNote] = useState('')
  const [account, setAccount] = useState<AccountMemory | null>(null)
  const [prefs, setPrefs] = useState<Pref[]>([])
  const [failed, setFailed] = useState('')
  const [busy, setBusy] = useState(false)
  const alive = useRef(0)
  const read = useCallback(async () => {
    const mine = ++alive.current
    try {
      const [a, p] = await Promise.all([readAccountMemory(), readPrefs(workspaceId).catch(() => [])])
      if (alive.current === mine) { setAccount(a); setPrefs(p); setFailed('') }
    } catch (e) { if (alive.current === mine) setFailed(why(e)) }
  }, [workspaceId])
  useEffect(() => { void read(); return () => { alive.current++ } }, [read])

  const rows = new Map<string, Row>()
  for (const f of account?.facts ?? []) rows.set(same(f.kind, f.key), { id: f.id, kind: f.kind, text: f.text, at: f.updated_at, account: f })
  for (const e of mem.entries) {
    const k = same(e.kind, e.key), a = rows.get(k)
    // the account's words win: they may have been corrected on another device
    rows.set(k, a ? { ...a, local: e.id, pinned: e.pinned } : { id: e.id, kind: e.kind, text: e.text, at: e.at, pinned: e.pinned, local: e.id })
  }
  const entries = [...rows.values()].sort((a, b) => b.at.localeCompare(a.at))
  const records = mem.index.modules.reduce((n, m) => n + m.count, 0)

  /** the account first: only what the server confirmed is changed here, so the two never say different things */
  const change = async (title: string, run: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try { await run(); await read() } catch (e) { toast.error(title, why(e)) } finally { setBusy(false) }
  }
  const forget = (r: Row) => change('Not forgotten', async () => {
    if (r.account) await forgetAccountFact(r.account.id)
    if (r.local) store().forget(workspaceId, r.local)
  })
  const correct = (r: Row, text: string) => change('Not changed', async () => {
    if (looksSecret(text)) throw new Error(SECRET)
    if (r.account) await correctAccountFact(r.account.id, text)
    if (r.local) store().edit(workspaceId, r.local, text)
  })
  const add = () => {
    const t = note.trim()
    if (!t || off) return
    if (looksSecret(t)) { toast.warning('Not saved', SECRET); return }
    store().remember(workspaceId, [{ kind: 'preference', key: t.slice(0, 40), text: t, pinned: true }])
    setNote('')
  }
  const clearAll = async () => {
    if (!(await confirmDialog({ title: 'Forget everything', message: 'Genius forgets every fact and preference about you, in all your workspaces and on every device. Your chats, files and CRM records stay; a chat is deleted from its own menu.', confirmLabel: 'Forget everything', danger: true }))) return
    await change('Not forgotten', async () => {
      if (account?.enabled || failed) await forgetAccountMemory()
      for (const ws of Object.keys(store().byWs)) store().clear(ws)
    })
  }
  const toggle = (on: boolean) => change('Not changed', () => switchMemory(!on))
  const download = () => change('Export failed', async () => {
    const r = await exportAccountMemory()
    // with the history when the database can give all of it; otherwise what is valid now
    const history = await exportPrefs(workspaceId)
    downloadText(JSON.stringify({ exportedAt: r.exportedAt, account: r.data, preferences: prefs, preferenceHistory: history, thisBrowser: mem.entries }, null, 2), 'zedue-ai-memory.json', 'application/json')
  })

  return (
    <div className="space-y-2 p-1" aria-busy={busy}>
      <div className="flex items-center gap-2 px-1.5 pt-1">
        <Brain size={14} className="text-link" aria-hidden />
        <span className="text-[13px] font-medium">AI memory</span>
        <span className="ml-auto text-[11px] text-muted tabular-nums">{entries.length} {entries.length === 1 ? 'fact' : 'facts'}</span>
        {account?.controls && <Switch aria-label="Remember things about me" checked={!off} disabled={busy} onChange={(v) => void toggle(v)} />}
      </div>
      <p className="px-1.5 text-[11.5px] leading-snug text-muted">
        {off
          ? 'Memory is off on all your devices. Nothing below is used and nothing new is kept. Your chats are still saved.'
          : <>Only the facts that match a request are sent with it. Knows {mem.index.modules.length} module{mem.index.modules.length === 1 ? '' : 's'} and {records} record{records === 1 ? '' : 's'} by name and count, never their contents.</>}
      </p>
      {failed && <p role="alert" className="flex flex-wrap gap-x-2 px-1.5 text-[11.5px] text-danger">What is kept on your account could not be loaded. <button type="button" className="font-medium underline" onClick={() => void read()}>Retry</button></p>}
      {account?.enabled && !account.controls && <p className="px-1.5 text-[11.5px] leading-snug text-muted">Turning memory off and changing facts on your account need a database update (migration 1020).</p>}
      {prefs.length > 0 && (
        <ul className="space-y-0.5" aria-label="Dated preferences">
          {prefs.map((p, i) => (
            <li key={`${p.key}${p.from}`} className="flex items-start gap-2 rounded-lg px-1.5 py-1 text-[12.5px] leading-snug">
              <span className="mt-0.5 w-16 shrink-0 truncate text-[10.5px] font-medium tracking-wide text-muted-2 uppercase">{p.key}</span>
              <span className="min-w-0 flex-1">{String(p.value)}<span className="text-muted">{Date.parse(p.from) > Date.UTC(2001) ? ` from ${day(p.from)}` : ''}{p.to ? ` until ${day(Date.parse(p.to) - 1)}` : ''}</span></span>
              {prefs.findIndex((x) => x.key === p.key) === i && <button type="button" aria-label={`Forget ${p.key}`} disabled={busy} onClick={() => void change('Not forgotten', () => readPrefs(workspaceId, p.key))} className="rounded p-0.5 text-muted hover:text-danger"><Trash2 size={12} /></button>}
            </li>
          ))}
        </ul>
      )}
      <ul className="scroll-thin max-h-72 space-y-0.5 overflow-y-auto" aria-label="Remembered facts">
        {entries.length === 0 && <li className="px-1.5 py-3 text-center text-[12px] text-muted-2">Nothing remembered yet. Facts appear here after the AI completes something for you.</li>}
        {entries.map((e) => <EntryRow key={e.id} row={e} chat={e.account && chatOfFact(e.account, workspaceId)} onOpenChat={onOpenChat} fixed={!!e.account && !account?.controls} busy={busy} onSave={(t) => void correct(e, t)} onDelete={() => void forget(e)} />)}
      </ul>
      <form className="flex gap-1.5 px-1" onSubmit={(e) => { e.preventDefault(); add() }}>
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={160} disabled={off} placeholder={off ? 'Memory is off' : 'Add something to remember…'} aria-label="Add something to remember"
          className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 text-[12.5px] focus:border-primary focus:outline-none disabled:opacity-60" />
        <Button size="sm" type="submit" disabled={off || !note.trim()}>Add</Button>
      </form>
      {(entries.length > 0 || prefs.length > 0 || account?.enabled) && (
        <div className="flex items-center justify-between px-1 pb-1">
          {account?.enabled ? <button type="button" disabled={busy} onClick={() => void download()} className="flex items-center gap-1 text-[12px] text-muted hover:text-fg"><Download size={12} aria-hidden />Export</button> : <span />}
          <button type="button" disabled={busy} onClick={() => void clearAll()} className="text-[12px] text-danger hover:underline">Forget everything</button>
        </div>
      )}
    </div>
  )
}

function EntryRow({ row, chat, onOpenChat, fixed, busy, onSave, onDelete }: { row: Row; chat?: string; onOpenChat?: (threadId: string) => void; /** this database cannot change it yet */ fixed: boolean; busy: boolean; onSave: (text: string) => void; onDelete: () => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  const save = () => {
    const t = (draft ?? '').trim()
    setDraft(null)
    if (!t || t === row.text) return
    onSave(t)
  }
  const from = row.account ? (row.account.source === 'user_edit' ? 'Corrected by you' : row.account.source === 'studio' ? 'Learned while building' : 'Learned in a chat') : row.pinned ? 'Added by you, in this browser' : 'Learned in this browser'
  return (
    <li className="group/mem flex items-start gap-2 rounded-lg px-1.5 py-1 hover:bg-subtle">
      <span className="mt-0.5 w-16 shrink-0 truncate text-[10.5px] font-medium tracking-wide text-muted-2 uppercase">{KIND_LABEL[row.kind as MemoryKind] ?? row.kind}</span>
      <span className="min-w-0 flex-1">
        {draft !== null ? (
          <input autoFocus value={draft} maxLength={160} aria-label="Edit remembered fact" onChange={(e) => setDraft(e.target.value)} onBlur={save}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save() } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(null) } }}
            className="h-6 w-full min-w-0 rounded border border-primary bg-app px-1 text-[12.5px] focus:outline-none" />
        ) : (
          <button type="button" disabled={fixed || busy} onClick={() => setDraft(row.text)} title={fixed ? undefined : 'Click to edit'} className="w-full text-left text-[12.5px] leading-snug break-words">
            {row.text}
            {row.pinned && <Pin size={10} className="ml-1 inline text-muted-2" aria-label="Kept" />}
          </button>
        )}
        <span className="block text-[11px] text-muted-2">
          {chat && onOpenChat ? <button type="button" onClick={() => onOpenChat(chat)} className="hover:text-fg hover:underline">{from}</button> : from}{Number.isFinite(Date.parse(row.at)) ? `, ${day(row.at)}` : ''}
        </span>
      </span>
      <span className={cn('flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/mem:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100', (draft !== null || fixed) && 'hidden')}>
        <button type="button" aria-label="Edit" disabled={busy} onClick={() => setDraft(row.text)} className="rounded p-0.5 text-muted hover:text-fg"><Pencil size={12} /></button>
        <button type="button" aria-label="Forget" disabled={busy} onClick={onDelete} className="rounded p-0.5 text-muted hover:text-danger"><Trash2 size={12} /></button>
      </span>
    </li>
  )
}
