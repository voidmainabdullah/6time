import type { ChatItem } from '#/stores/studioStore'
import { readJson, removeKey, writeJson } from '#/services/storage/storageService'
import { useAuthStore } from '#/genius/auth/authStore'

/**
 * Only what the database has not confirmed yet, kept in this browser under the person's own account until it has: a save that failed, or a
 * page that closed while one was on its way. It is put back into the chat it came from and saved again; showing it runs nothing. It is not a
 * second history: it is gone with the first confirmed save.
 */
type Raw = Record<string, unknown>
export interface Unsynced { threadId?: string; items: Raw[] }
interface Store { v: 1; chats: Record<string, { at: string; items: Raw[] }> }
const KEEP_MS = 30 * 86_400_000
const MAX_CHARS = 1_000_000
const key = (ws: string) => `crm:genius-unsynced:${ws}`
const signedIn = () => !!useAuthStore.getState().userId
const isItem = (i: unknown): i is Raw => !!i && typeof i === 'object' && typeof (i as Raw).id === 'string' && typeof (i as Raw).kind === 'string'

function load(ws: string): Store {
  const s = readJson<Store | null>(key(ws), null), chats: Store['chats'] = {}
  if (s?.v === 1 && s.chats && typeof s.chats === 'object') {
    for (const [id, c] of Object.entries(s.chats)) if (Array.isArray(c?.items) && Date.now() - Date.parse(c.at) < KEEP_MS) chats[id] = { at: c.at, items: c.items.filter(isItem) }
  }
  return { v: 1, chats }
}
function store(ws: string, s: Store): boolean {
  for (const [id, c] of Object.entries(s.chats)) if (!c.items.length) delete s.chats[id]
  if (!Object.keys(s.chats).length) { removeKey(key(ws)); return true }
  // more than a browser gives one site: the page keeps it on screen, and says that it is not saved
  return JSON.stringify(s).length <= MAX_CHARS && writeJson(key(ws), s)
}

/** what another tab of the same chat left here stays beside it */
export function keepUnsynced(ws: string, items: Raw[], threadId = ''): boolean {
  if (!signedIn() || !items.length) return false
  const s = load(ws), mine = new Set(items.map((i) => i.id))
  s.chats[threadId] = { at: new Date().toISOString(), items: [...(s.chats[threadId]?.items ?? []).filter((i) => !mine.has(i.id)), ...items] }
  return store(ws, s)
}
/** the newest one, or the one of a certain chat */
export function readUnsynced(ws: string, threadId?: string): Unsynced | null {
  if (!signedIn()) return null
  const { chats } = load(ws)
  const id = threadId ?? Object.keys(chats).sort((a, b) => chats[b].at.localeCompare(chats[a].at))[0]
  const c = id === undefined ? undefined : chats[id]
  return c?.items.length ? { items: c.items, ...(id ? { threadId: id } : {}) } : null
}
/** the database confirmed these items (or, without a list, the chat is gone) */
export function clearUnsynced(ws: string, threadId = '', saved?: ReadonlySet<string>) {
  if (!signedIn()) return
  const s = load(ws)
  for (const id of new Set([threadId, ''])) if (s.chats[id]) s.chats[id].items = saved ? s.chats[id].items.filter((i) => !saved.has(String(i.id))) : id === threadId ? [] : s.chats[id].items
  store(ws, s)
}

/** adds what is missing, at the end: a message the database already has is never replaced by the older copy from here */
export function withUnsynced(items: ChatItem[], u: Unsynced | null): ChatItem[] {
  if (!u) return items
  const have = new Set(items.map((i) => i.id))
  return [...items, ...(u.items as unknown as ChatItem[]).filter((i) => !have.has(i.id))]
}
