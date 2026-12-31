import { api } from '#/lib/api'
import type { ChatItem } from '#/stores/studioStore'
import { CAUSE_TEXT, causeOf, setChatSupport, type ChatCause } from '#/stores/chatStatusStore'
import type { ChatRef, ChatSupport, ExportManifest, OpenedThread, PendingTurn, SearchHit, StoredItem, SyncResult, ThreadInfo, ThreadsBody } from '#/genius/threads/contracts'
import type { Pref } from '#/genius/memory/preference'
import { readResume, resumeOf, type ResumeState } from '#/genius/threads/resume'
import { deserializeSession, isDecided, isOpen, serializeItems, type OpenState } from './chatPersist'
import { bytesOf } from './chatText'

/**
 * The conversation on screen and its saved copy, message by message (server/genius/threads.ts, migration 1010). Only what changed is sent, each
 * item with the revision it was based on, and what other tabs and devices wrote is read from a cursor. Where the server answers that it has no
 * conversations yet, everything here says 'off' and the page saves the single document it always saved (chatPersist.ts).
 */
type Reply<T> = T & { ok: true; available: boolean; support?: ChatSupport }
const call = <T>(body: ThreadsBody) => api<Reply<T>>('/api/genius-threads', { body })
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('')

interface Conv {
  id: string
  info?: ThreadInfo
  /** the saved copy as this page last saw it */
  known: Map<string, { rev: number; seq: number; json: string }>
  cursor: number
  /** the lowest sequence number that is loaded; `more`: there are earlier messages */
  first: number
  more: boolean
  resume: ResumeState
  resumeJson: string
  resumeVersion: number
  /** items of a turn that is being answered right now: the server stores those, the page does not touch them */
  live: Set<string>
  /** places the server kept for an answer; when the page ended up showing something else there, they are removed */
  kept: Set<string>
  turns: PendingTurn[]
  /** the page of earlier messages that is being read */
  earlier?: Promise<void>
}
let availability: 'unknown' | 'on' | 'off' = 'unknown'
const convs = new Map<string, Conv>()
const fresh = (): Conv => ({ id: `th_${hex(12)}`, known: new Map(), cursor: 0, first: 1, more: false, resume: { standing: [] }, resumeJson: '', resumeVersion: 0, live: new Set(), kept: new Set(), turns: [] })
export const threadsOn = () => availability === 'on'
export const threadOf = (ws: string): { id: string; saved: boolean; more: boolean; info?: ThreadInfo; resume: ResumeState; waiting: boolean } | undefined => {
  const c = availability === 'on' ? convs.get(ws) : undefined
  return c && { id: c.id, saved: !!c.info || c.known.size > 0, more: c.more, info: c.info, resume: c.resume, waiting: c.turns.some((t) => !t.expired) }
}

/** what another page or device wrote, to be put on this one */
export interface Remote { items: ChatItem[]; removed: string[] }
/** puts remote items in the chat: a known one is replaced where it is, a new one goes to its place in the order of the conversation */
export function mergeRemote(ws: string, chat: readonly ChatItem[], r: Remote): ChatItem[] {
  const c = convs.get(ws), gone = new Set(r.removed), incoming = new Map(r.items.map((i) => [i.id, i]))
  // one plan is one card to approve: a copy of it under another id is not shown (and, missing here, is removed with the next save)
  for (const i of r.items) if (i.kind === 'serverRun' && i.threadId && chat.some((x) => x.kind === 'serverRun' && x.id !== i.id && !gone.has(x.id) && x.threadId === i.threadId && x.planHash === i.planHash)) incoming.delete(i.id)
  const out = chat.filter((i) => !gone.has(i.id)).map((i) => {
    const n = incoming.get(i.id)
    if (!n) return i
    incoming.delete(i.id)
    // a card that is being applied or was decided here is never put back to waiting by an older copy
    return n.kind === i.kind && isOpen(n) && (isDecided(i) || (i.kind === 'serverRun' && (i.busy || i.lifecycle === 'applying'))) ? i : n
  })
  const seq = (id: string) => c?.known.get(id)?.seq ?? Infinity
  for (const i of incoming.values()) { const at = out.findIndex((x) => seq(x.id) > seq(i.id)); if (at < 0) out.push(i); else out.splice(at, 0, i) }
  return out
}

const jsonOf = (i: ChatItem) => JSON.stringify(serializeItems([i])[0])
const NOT_FINISHED = 'This answer was not finished. Nothing was changed. Send it again to get it.'
/** the saved items as the page shows them; every one is remembered as known, so showing it is never mistaken for changing it */
function take(c: Conv, stored: readonly StoredItem[], turns: readonly PendingTurn[] = c.turns): Remote {
  const items: ChatItem[] = [], removed: string[] = []
  const asked = new Map<string, string>()
  for (const s of stored) if (s.turnId && s.item?.kind === 'user') asked.set(s.turnId, String(s.item.text ?? ''))
  let before = ''
  for (const s of stored) {
    if (s.item?.kind === 'user') before = String(s.item.text ?? '')
    // of a turn this page ran, the page has the answer: its next save settles what the server stored in that place
    if (c.live.has(s.id) || c.kept.has(s.id)) continue
    if (s.deleted) { c.known.delete(s.id); removed.push(s.id); continue }
    let item = s.item as unknown as ChatItem | undefined
    if (!item?.id || !item.kind) continue
    if (s.state === 'pending' || ((s.state === 'failed' || s.state === 'partial') && item.kind === 'assistant' && !item.failure)) {
      if (item.kind !== 'assistant') continue // the place of an activity line nobody saved: there is nothing to show
      const running = s.state === 'pending' && turns.some((t) => t.replyId === s.id && !t.expired)
      const request = (s.turnId && asked.get(s.turnId)) || before
      item = running ? { id: s.id, kind: 'assistant', tone: 'muted', text: 'This is still being answered. The answer appears here when it is ready.' }
        : { ...item, text: item.text || NOT_FINISHED, ...(item.text ? { incomplete: true } : { tone: 'error' as const }), failure: { kind: 'interrupted', code: 'interrupted', status: 0, ...(s.turnId ? { requestId: s.turnId } : {}) }, ...(request && s.turnId ? { retry: { request, requestId: s.turnId, replyId: s.id } } : {}) }
    }
    // Only the server-owned creation time is used for archive date labels.
    const {historyAt: _ignored,...body}=item
    item = {...body, ...(s.at&&Number.isFinite(Date.parse(s.at))?{historyAt:s.at}:{})}
    c.known.set(s.id, { rev: s.rev, seq: s.seq, json: jsonOf(item) })
    items.push(item)
  }
  return { items, removed }
}

export interface LoadedThread { items: ChatItem[]; open: OpenState }
/**
 * The newest conversation of this person here (or the one asked for). null: could not be read; 'off': there are no conversations on this server.
 * `show` puts it on the page in the same instant it becomes the current one: a save in between would take the old chat for the new one.
 */
export async function loadThread(ws: string, show: (t: LoadedThread) => void, threadId?: string, /** false when the answer came too late to be shown */ still: () => boolean = () => true): Promise<'shown' | null | 'off'> {
  if (availability === 'off') return 'off'
  let r: Reply<OpenedThread>
  try { r = await call<OpenedThread>({ action: 'open', workspaceId: ws, ...(threadId ? { threadId } : {}) }) } catch (e) {
    const x = e as { status?: number; code?: string } | null
    // an older server without this route
    if (x?.status === 404 && x.code !== 'workspace_not_found' && x.code !== 'not_found') { availability = 'off'; return 'off' }
    // everything else is a failure with a reason, never an empty history
    failed(ws, e)
    return null
  }
  if (r?.support) setChatSupport(r.support)
  // no clear yes: an unexpected answer is treated like a server without conversations, never like an empty one
  if (r?.available !== true) { availability = 'off'; if (!r?.support) setChatSupport({ privacy: true, threads: false }); return 'off' }
  availability = 'on'
  setChatSupport({ privacy: true, threads: true })
  if (!still()) return null
  const c = fresh()
  convs.set(ws, c)
  if (!r.thread) { show({ items: [], open: {} }); return 'shown' }
  const messages = r.messages ?? []
  Object.assign(c, { id: r.thread.id, info: r.thread, cursor: r.thread.cursor, first: messages[0]?.seq ?? 1, more: (messages[0]?.seq ?? 1) > 1, turns: r.turns ?? [] })
  c.resume = readResume(r.state?.state)
  c.resumeVersion = r.state?.version ?? 0
  c.resumeJson = JSON.stringify(c.resume)
  const pinned=(r.pendingPlans??[]).filter(p=>!messages.some(m=>m.id===p.id))
  const items=take(c,[...pinned,...messages].sort((a,b)=>a.seq-b.seq)).items
  const open=deserializeSession(c.resume.open)
  // A server-stored clarification can arrive when the browser closed before
  // saving its resume state. Recover it only if it is still the newest reply.
  const last=items.filter(x=>x.kind!=='steps').at(-1)
  const lastUser=items.filter((x):x is Extract<ChatItem,{kind:'user'}>=>x.kind==='user').at(-1)
  if(!open.openQuestion&&!open.building&&last?.kind==='assistant'&&last.awaitingDetail&&lastUser){
    const detail=deserializeSession({openQuestion:last.awaitingDetail}).openQuestion
    if(detail&&detail.request.length<=40000&&detail.question.length<=2000)open.openQuestion=detail
  }
  if(!open.openQuestion&&!open.building&&last?.kind==='assistant'&&last.recovery?.kind==='clarify'&&typeof last.recovery.question==='string'&&last.recovery.question.length<=900&&lastUser)
    open.openQuestion={request:lastUser.text,question:last.recovery.question}
  show({items,open})
  return 'shown'
}

/**
 * starts an empty conversation; the one before stays saved. False where there are no conversations. The caller empties the page right after.
 * `id`: a conversation that was begun here and never reached the database keeps the id it had, so saving it twice cannot make two of it
 */
export function newThread(ws: string, id?: string): boolean {
  if (availability !== 'on') return false
  convs.set(ws, { ...fresh(), ...(id && /^th_[A-Za-z0-9_-]{8,60}$/.test(id) ? { id } : {}) })
  return true
}
/** what of this chat the database has not confirmed. An answer the server is writing itself is left to the server */
export function unsavedOf(ws: string, chat: readonly ChatItem[]): Record<string, unknown>[] {
  const c = convs.get(ws)
  return c ? serializeItems(chat.filter((i) => !c.live.has(i.id))).filter((i) => c.known.get(String(i.id))?.json !== JSON.stringify(i)) : []
}

const problems = new Map<string, { cause: ChatCause; text: string }>()
export const threadProblem = (ws: string) => problems.get(ws)?.text ?? ''
export const threadCause = (ws: string): ChatCause => problems.get(ws)?.cause ?? 'failed'
const failed = (ws: string, e: unknown): false => {
  const cause = causeOf(e), code = (e as { code?: string } | null)?.code
  problems.set(ws, { cause, text: code === 'workspace_not_found' ? 'You no longer have access to this workspace.' : code === 'forbidden' ? 'You can read this chat but not write in it.' : CAUSE_TEXT[cause] })
  return false
}

const MAX_CALL = 2_500_000
interface Change { item: Record<string, unknown>; base: number }
/**
 * Saves what changed since the last time. `get` reads the page as it is at that moment, so what `apply` just put there from another device is
 * never mistaken for something removed here.
 */
export async function saveThread(ws: string, get: () => { chat: ChatItem[]; open: OpenState | undefined }, apply: (r: Remote) => void): Promise<boolean | 'off'> {
  if (availability !== 'on') return 'off'
  const c = convs.get(ws)
  // a workspace the database did not know when it was opened: the single document is kept, and imported when it is opened next
  if (!c) return 'off'
  problems.delete(ws)
  try {
    const dropped = new Set<string>()
    for (let round = 0; ; round++) {
      // another conversation was opened meanwhile: the page no longer shows this one
      if (convs.get(ws) !== c) return true
      if (round > 30) return failed(ws, null)
      const { chat } = get()
      // an emptied page is a new chat, never an instruction to delete the saved one (deleting is its own action, deleteThread)
      if (!chat.length) return true
      const items = serializeItems(chat.filter((i) => !c.live.has(i.id) && !dropped.has(i.id)))
      const todo: Change[] = items.filter((item) => c.known.get(String(item.id))?.json !== JSON.stringify(item)).map((item) => ({ item, base: c.known.get(String(item.id))?.rev ?? 0 }))
      const here = new Set(chat.map((i) => i.id))
      const removed = [...new Set([...c.known.keys(), ...c.kept])].filter((id) => !here.has(id) && !c.live.has(id))
      if (!todo.length && !removed.length) break
      const batch: Change[] = []
      let size = 0
      for (const t of todo) { const n = bytesOf(t.item); if (batch.length && (size + n > MAX_CALL || batch.length >= 100)) break; batch.push(t); size += n }
      const first = chat.find((i) => i.kind === 'user') as { text: string } | undefined
      const r = await call<SyncResult>({ action: 'sync', workspaceId: ws, threadId: c.id, items: batch, removed: removed.slice(0, 500), ...(first ? { title: first.text.slice(0, 160) } : {}) })
      if (r.available !== true) throw new Error('not available')
      if (convs.get(ws) !== c) return true
      for (const s of r.saved) { const b = batch.find((x) => x.item.id === s.id)!; c.known.set(s.id, { rev: s.rev, seq: s.seq, json: JSON.stringify(b.item) }); c.kept.delete(s.id) }
      for (const id of removed.slice(0, 500)) { c.known.delete(id); c.kept.delete(id) }
      const theirs: StoredItem[] = []
      for (const x of r.conflicts) {
        c.kept.delete(x.id)
        if (x.deleted) { dropped.add(x.id); theirs.push(x); continue }
        const ours = chat.find((i) => i.id === x.id)!, other = x.item as unknown as ChatItem
        // a card decided somewhere else is not put back to waiting; otherwise what is on this page is the newer version
        if (x.state !== 'pending' && isOpen(ours) && isDecided(other)) { theirs.push(x); dropped.add(x.id) } else c.known.set(x.id, { rev: x.rev, seq: x.seq, json: '' })
      }
      if (theirs.length) apply(take(c, theirs))
      // the conversation moved on without this page: read what is missing before the cursor passes it
      if (r.before > c.cursor) await catchUp(ws, apply)
      c.cursor = Math.max(c.cursor, r.cursor)
    }
    const now = get()
    if (convs.get(ws) === c) await saveResume(ws, c, now.chat, now.open)
    return true
  } catch (e) { return failed(ws, e) }
}

/** what is still open, stored beside the messages. A newer version wins; what this page knows is then added to it. Never a reason to call the chat unsaved */
async function saveResume(ws: string, c: Conv, chat: readonly ChatItem[], open: OpenState | undefined) {
  if (!c.known.size) return
  const through = Math.max(...[...c.known.values()].map((k) => k.seq))
  try {
    for (let i = 0; i < 2; i++) {
      const next = resumeOf(chat, c.resume, open), json = JSON.stringify(next)
      if (json === c.resumeJson) return
      try {
        const r = await call<{ version: number }>({ action: 'state', workspaceId: ws, threadId: c.id, state: JSON.parse(json) as Record<string, unknown>, through, version: c.resumeVersion })
        Object.assign(c, { resume: next, resumeJson: json, resumeVersion: r.version })
        return
      } catch (e) {
        if ((e as { code?: string }).code !== 'version_conflict') return
        const o = await call<OpenedThread>({ action: 'open', workspaceId: ws, threadId: c.id })
        c.resume = readResume(o.state?.state); c.resumeVersion = o.state?.version ?? 0; c.resumeJson = JSON.stringify(c.resume)
      }
    }
  } catch { /* the messages are saved; this is worked out again with the next one */ }
}

/** reads everything that changed after the cursor, page by page */
export async function catchUp(ws: string, apply: (r: Remote) => void): Promise<void> {
  const c = availability === 'on' ? convs.get(ws) : undefined
  if (!c?.info && !c?.known.size) return
  for (let i = 0; i < 20; i++) {
    const r = await call<{ messages: StoredItem[]; cursor: number; more: boolean }>({ action: 'changes', workspaceId: ws, threadId: c.id, after: c.cursor })
    if (r.available !== true || convs.get(ws) !== c) return
    const news = r.messages.filter((m) => c.known.get(m.id)?.rev !== m.rev && !(m.deleted && !c.known.has(m.id)) && (c.known.has(m.id) || m.seq >= c.first))
    for (const m of news) if (m.state !== 'pending') c.turns = c.turns.filter((t) => t.replyId !== m.id)
    if (news.length) apply(take(c, news))
    c.cursor = Math.max(c.cursor, r.cursor)
    if (!r.more) return
  }
}

/** the page of messages before the ones that are loaded */
export async function loadEarlier(ws: string, apply: (r: Remote) => void, limit?: number): Promise<void> {
  const c = availability === 'on' ? convs.get(ws) : undefined
  if (!c?.more) return
  // two at once would ask for the same page
  return (c.earlier ??= (async () => {
    const r = await call<{ messages: StoredItem[] }>({ action: 'page', workspaceId: ws, threadId: c.id, before: c.first, ...(limit ? { limit } : {}) })
    if (convs.get(ws) !== c) return
    const list = r.messages ?? []
    if (list.length) c.first = list[0].seq
    c.more = list.length > 0 && c.first > 1
    apply(take(c, list))
  })().finally(() => { c.earlier = undefined }))
}
/** everything from this message on (a search hit far back); false when it is not there any more */
export async function loadBackTo(ws: string, seq: number, id: string, apply: (r: Remote) => void): Promise<boolean> {
  const c = availability === 'on' ? convs.get(ws) : undefined
  while (c && convs.get(ws) === c && c.more && c.first > seq) await loadEarlier(ws, apply, 200)
  return !!c && convs.get(ws) === c && c.known.has(id)
}

/** the ids a streamed turn is stored under; from now until `endTurn` the server owns those items */
export function beginTurn(ws: string, ids: { messageId: string; replyId: string; railId?: string; files?: ChatRef['files'] }, retry: boolean): ChatRef | undefined {
  const c = availability === 'on' ? convs.get(ws) : undefined
  if (!c) return undefined
  c.live.add(ids.replyId)
  if (ids.railId) c.live.add(ids.railId)
  return { threadId: c.id, ...ids, ...(retry ? { retry: true } : {}) }
}
export function endTurn(ws: string, ref: ChatRef | undefined) {
  const c = ref && convs.get(ws)
  if (!c || c.id !== ref.threadId) return
  for (const id of [ref.replyId, ref.railId]) if (id) { c.live.delete(id); c.kept.add(id) }
}

// ---- the list, and what a person can do with a conversation
const need = <T>(r: Reply<T>): T => { if (r.available !== true) throw new Error('Saved chats are not available on this server yet.'); return r }
export const listThreads = async (ws: string, o: { status?: 'active' | 'archived'; query?: string; before?: { at: string; id: string } } = {}) => need(await call<{ threads: ThreadInfo[] }>({ action: 'list', workspaceId: ws, ...o })).threads
export const searchThreads = async (ws: string, query: string, o: { from?: string; to?: string; after?: { at: string; threadId: string; seq: number } } = {}) => need(await call<{ hits: SearchHit[] }>({ action: 'search', workspaceId: ws, query, ...o })).hits
export const updateThread = async (ws: string, threadId: string, o: { title?: string; status?: 'active' | 'archived' }) => need(await call<{ thread: ThreadInfo }>({ action: 'update', workspaceId: ws, threadId, ...o })).thread
export const deleteThread = async (ws: string, threadId: string) => need(await call<{ deleted: boolean }>({ action: 'delete', workspaceId: ws, threadId, confirm: true }))
/**
 * every message of every conversation here, as it was when the export began: what is written meanwhile is not in it. It is complete, or it
 * fails (each page asks the database again whether this person may still read here): a part is never handed over as the whole
 */
export async function exportChats(ws: string, progress?: (done: number, of: number | null) => void): Promise<{ manifest: ExportManifest | null; messages: Record<string, unknown>[] }> {
  const { manifest } = need(await call<{ manifest: ExportManifest | null }>({ action: 'manifest', workspaceId: ws }))
  const last = manifest && new Map(manifest.threads.map((t) => [t.id, t.lastSeq]))
  const total = manifest ? manifest.threads.reduce((n, t) => n + t.messages, 0) : null
  const out: Record<string, unknown>[] = []
  let after: { thread: string; seq: number } | null = null
  do {
    const r: { messages: Record<string, unknown>[]; next: { thread: string; seq: number } | null } = need(await call({ action: 'export', workspaceId: ws, after }))
    if (!Array.isArray(r.messages)) throw new Error('The export was cut off. Try again.')
    for (const m of r.messages) if (!last || Number(m.seq) <= (last.get(String(m.threadId)) ?? 0)) out.push(m)
    progress?.(out.length, total)
    after = r.next ?? null
  } while (after)
  return { manifest, messages: out }
}
/** all pages of one list, or null when this database cannot give all of it. A page that fails fails the whole */
async function every(ws: string, action: 'exportDesigns' | 'exportPrefs', until?: string): Promise<Record<string, unknown>[] | null> {
  const out: Record<string, unknown>[] = [], key = action === 'exportPrefs' ? 'preferences' : 'designs'
  for (let after: unknown = null; ;) {
    const r = need(await call<Record<string, unknown>>({ action, workspaceId: ws, after, ...(until ? { until } : {}) } as ThreadsBody)) as Record<string, unknown>
    if (r[key] === null) return null
    if (!Array.isArray(r[key])) throw new Error('The export was cut off. Try again.')
    out.push(...(r[key] as Record<string, unknown>[]))
    if (!r.next) return out
    after = r.next
  }
}
/** every revision of every saved design of this person here */
export const exportDesigns = (ws: string, until?: string) => every(ws, 'exportDesigns', until)
/** every dated preference of this person here, also those that were replaced */
export const exportPrefs = (ws: string) => every(ws, 'exportPrefs')
export const exportThreads = async (ws: string) => (await exportChats(ws)).messages
/** "do not remember things about me", on every device of this person */
export const memoryOff = async (off?: boolean): Promise<boolean> => need(await call<{ memoryOff: boolean }>({ action: 'memory', ...(off === undefined ? {} : { off }) })).memoryOff
/** dated preferences ("from 1 March use USD") of this person here; `forget` removes one with its past */
export const readPrefs = async (ws: string, forget?: string): Promise<Pref[]> => { const r = await call<{ prefs?: Pref[] }>({ action: 'prefs', workspaceId: ws, ...(forget ? { forget } : {}) }); return r.available === true && Array.isArray(r.prefs) ? r.prefs : [] }
/** tests only */
export const resetThreads = () => { availability = 'unknown'; convs.clear(); problems.clear() }
