import { crmCall } from '#/crm/sync/api'
import { useAuthStore } from '#/genius/auth/authStore'
import type { ChatItem, StudioSession } from '#/stores/studioStore'
import { bytesOf, cut, storableJson } from './chatText'
import { CAUSE_TEXT, causeOf, type ChatCause } from '#/stores/chatStatusStore'

/**
 * The Genius chat of a workspace, kept in the person's own database (a `studio` object in the workspace, behind the same sign-in and
 * row-level security as the rest of their data), not in this browser. A reload, another browser or another device gets the same chat back,
 * and the assistant sees the earlier turns again because the chat is where its history comes from.
 */
const MAX_ITEMS = 80
/** the longest message a turn accepts (genius/turn/contracts.ts): what a person was allowed to send is kept whole */
export const MAX_TEXT = 40_000
/** the document may be 1 MB in the database; measured in bytes, because one character of Urdu or Hindi takes two or three */
const MAX_BYTES = 850_000

const idFor = (): string | null => {
  const u = useAuthStore.getState().userId
  return u ? `chat_${u.replace(/[^A-Za-z0-9]/g, '').slice(0, 60)}` : null
}

const clip = (s: unknown) => (typeof s === 'string' && s.length > MAX_TEXT ? `${cut(s, MAX_TEXT)}…` : s)

/** the one saved document: the newest items that fit in it */
export function serializeChat(chat: ChatItem[]): Record<string, unknown>[] {
  const out = serializeItems(chat.slice(-MAX_ITEMS))
  const sizes = out.map((x) => bytesOf(x) + 1)
  let total = sizes.reduce((a, b) => a + b, 2), from = 0
  while (from < out.length - 1 && total > MAX_BYTES) total -= sizes[from++]
  return from ? out.slice(from) : out
}

/** only what can be shown again: finished messages and cards; a task that was still running when the page closed is not kept running */
export function serializeItems(chat: readonly ChatItem[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const entry of chat) {
    const {historyAt: _historyAt,...c}=entry
    if (c.kind === 'steps') { out.push({ ...c, running: false }); continue }
    if (c.kind === 'user' || c.kind === 'assistant') { const { retrying: _r, ...rest } = c as Record<string, unknown>; out.push({ ...rest, text: clip(c.text) }); continue }
    if (c.kind === 'serverRun') { const { busy: _b, sync: _s, ...rest } = c as Record<string, unknown>; out.push({ ...rest, response: clip(c.response) }); continue }
    if (c.kind === 'approval') {
      // the token is never saved: a card that was still open comes back as expired and has to be previewed again
      const approval = { ...c.approval, token: '' }
      if (c.state === 'waiting') out.push({ ...c, approval, state: 'expired', refresh: true, message: 'This approval has expired. Nothing was changed.' })
      else if (c.state === 'running') out.push({ ...c, approval, state: 'failed', refresh: false, message: 'The page was closed while this was being applied. Check the record to see whether it was done.' })
      else { const { sync: _s, ...rest } = c; out.push({ ...rest, approval }) }
      continue
    }
    out.push({ ...c })
  }
  return storableJson(out)
}

/** the questions that are still open, with the request they belong to: without them an answer typed after a reload means nothing */
export type OpenState = Pick<StudioSession, 'openQuestion' | 'building'> & { asking?: StudioSession['asking'] }

export function serializeSession(s: Pick<StudioSession, 'openQuestion' | 'building' | 'asking'>): OpenState | undefined {
  const out: OpenState = {}
  if (s.openQuestion) out.openQuestion = s.openQuestion
  // the local designer's questions belong to a run that ends with the page; only the server builder's can be continued
  if (s.building && s.asking?.length) { out.building = s.building; out.asking = s.asking }
  return Object.keys(out).length && JSON.stringify(out).length < 60_000 ? out : undefined
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
export function deserializeSession(x: unknown): OpenState {
  if (!isObj(x)) return {}
  const out: OpenState = {}
  if (isObj(x.openQuestion) && typeof x.openQuestion.request === 'string' && typeof x.openQuestion.question === 'string') out.openQuestion = x.openQuestion as OpenState['openQuestion']
  const asking = Array.isArray(x.asking) ? x.asking : []
  if (isObj(x.building) && typeof x.building.request === 'string' && Array.isArray(x.building.requirements) && asking.length && asking.every((q) => isObj(q) && typeof q.id === 'string' && typeof q.question === 'string')) {
    out.building = x.building as OpenState['building']
    out.asking = asking as OpenState['asking']
  }
  return out
}

/** the saved copy's version per space: an update must name it, or the database answers version_conflict (a write answers 200 with ok:false per item) */
const versions = new Map<string, number>()
/** the ids in the saved copy as this tab last saw it: tells "removed here" from "written by another tab" */
const seen = new Map<string, Set<string>>()
type WriteRes = { results?: { ok: boolean; value?: { version?: number }; error?: { code?: string; details?: { currentVersion?: number } } }[] }

const itemsOf = (doc: unknown): ChatItem[] => {
  const items = isObj(doc) ? doc.items : undefined
  return Array.isArray(items) ? (items.filter((x) => isObj(x) && typeof x.id === 'string' && typeof x.kind === 'string') as unknown as ChatItem[]) : []
}
const OPEN = new Set(['awaiting_approval', 'planned', 'draft_prepared', 'waiting', 'expired'])
const stateOf = (c: ChatItem): string => String((c as { lifecycle?: string }).lifecycle ?? (c as { state?: string }).state ?? '')

/** a card that waits for the person, and one that was decided */
export const isOpen = (c: ChatItem) => OPEN.has(stateOf(c))
export const isDecided = (c: ChatItem) => stateOf(c) !== '' && !isOpen(c)

/**
 * Two tabs wrote the same chat. Messages of both are kept in the order they were saved, an item one tab removed stays removed, and a card
 * that was decided in one tab is not put back to "waiting" by the other.
 */
export function mergeChats(theirs: readonly ChatItem[], ours: readonly ChatItem[], base: ReadonlySet<string>): ChatItem[] {
  const mine = new Map(ours.map((c) => [c.id, c]))
  const out: ChatItem[] = []
  const placed = new Set<string>()
  for (const t of theirs) {
    const m = mine.get(t.id)
    if (!m && base.has(t.id)) continue
    out.push(!m || (OPEN.has(stateOf(m)) && stateOf(t) !== '' && !OPEN.has(stateOf(t))) ? t : m)
    placed.add(t.id)
  }
  for (const m of ours) if (!placed.has(m.id)) out.push(m)
  return out
}

/** why the last save of a space did not work, in words for the person ('' when it did), and what kind of problem it is */
const problems = new Map<string, string>()
const causes = new Map<string, ChatCause>()
export const saveProblem = (ws: string): string => problems.get(ws) ?? ''
export const saveCause = (ws: string): ChatCause => causes.get(ws) ?? 'failed'
const failed = (ws: string, e: unknown): false => {
  const cause = causeOf(e), code = (e as { code?: string } | null)?.code
  causes.set(ws, cause)
  problems.set(ws, code === 'forbidden' ? 'Your role in this workspace cannot save chats yet.' : code === 'workspace_not_found' ? 'You no longer have access to this workspace.' : CAUSE_TEXT[cause])
  return false
}
/** what of this chat the saved document does not have, as far as this page knows */
export const unsavedItems = (ws: string, chat: ChatItem[]) => { const have = seen.get(ws); return serializeChat(chat).filter((i) => !have?.has(String(i.id))) }

/** `adopt` gets the whole merged chat when another tab had written in between, so this tab shows it too */
export async function saveChat(ws: string, chat: ChatItem[], open?: OpenState, adopt?: (merged: ChatItem[]) => void): Promise<boolean> {
  problems.delete(ws)
  causes.delete(ws)
  // an emptied page is not a chat to save: the one saved copy is never replaced by nothing
  if (!chat.length) return true
  const ok = await writeChat(ws, chat, open, adopt)
  return ok || (problems.has(ws) ? false : failed(ws, null))
}

async function writeChat(ws: string, chat: ChatItem[], open?: OpenState, adopt?: (merged: ChatItem[]) => void): Promise<boolean> {
  const id = idFor()
  if (!id) return false
  let mine = chat
  let merged = false
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const ev = versions.get(ws)
      const items = serializeChat(mine)
      const doc = { v: 1, savedAt: new Date().toISOString(), items, ...(open ? { open } : {}) }
      const res = await crmCall<WriteRes>({ op: 'write', workspaceId: ws, items: [{ type: 'object.upsert', kind: 'studio', id, name: 'Genius chat', doc, ...(ev ? { expectedVersion: ev } : {}) }] })
      const r = res.results?.[0]
      if (r?.ok) {
        if (r.value?.version) versions.set(ws, r.value.version)
        seen.set(ws, new Set(items.map((x) => String(x.id))))
        if (merged) adopt?.(mine)
        return true
      }
      const current = r?.error?.details?.currentVersion
      if (r?.error?.code !== 'version_conflict' || !current) return failed(ws, r?.error)
      // someone else saved: read theirs and put both together, never one over the other
      const { object } = await crmCall<{ object?: { version?: number; doc?: unknown } }>({ op: 'object.get', workspaceId: ws, kind: 'studio', id })
      versions.set(ws, object?.version ?? current)
      mine = mergeChats(itemsOf(object?.doc), mine, seen.get(ws) ?? new Set())
      merged = true
    }
    return false
  } catch (e) { return failed(ws, e) }
}

/** null: nothing could be read (`saveCause` says why); no items: read fine, no chat saved yet. A workspace that cannot be opened is not an empty chat */
export async function loadChat(ws: string): Promise<{ items: ChatItem[]; open: OpenState } | null> {
  const id = idFor()
  if (!id) return null
  try {
    const { object } = await crmCall<{ object: { version?: number; doc?: { open?: unknown } } }>({ op: 'object.get', workspaceId: ws, kind: 'studio', id })
    if (object?.version) versions.set(ws, object.version)
    const items = itemsOf(object?.doc)
    seen.set(ws, new Set(items.map((x) => x.id)))
    return { items, open: deserializeSession(object?.doc?.open) }
  } catch (e) {
    const x = e as { status?: number; code?: string } | null
    if (x?.status === 404 && x.code !== 'workspace_not_found') return { items: [], open: {} }
    failed(ws, e)
    return null
  }
}
