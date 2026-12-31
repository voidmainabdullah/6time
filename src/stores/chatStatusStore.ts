import { create } from 'zustand'
import type { ChatSupport } from '#/genius/threads/contracts'
import type { ResumeState } from '#/genius/threads/resume'

/**
 * Whether what is on screen is really stored. `saved` is only ever set after the database confirmed the write; everything else says so
 * plainly, because a chat that looks saved and is not is worse than one that says it could not be saved.
 */
export type SaveState = 'loading' | 'saving' | 'saved' | 'unsaved'
/** what stands in the way, so the page can offer the thing that helps (sign in, retry, set up the database) */
export type ChatCause = 'offline' | 'session' | 'setup' | 'access' | 'deleted' | 'too_long' | 'outdated' | 'failed'
export interface ChatStatus {
  state: SaveState
  /** why it is not saved, in words for the person */
  reason?: string
  cause?: ChatCause
  /** the earlier chat could not be READ: what is on screen is not known to be everything */
  unread?: boolean
  savedAt?: number
  /** older messages the single-document store has no room for (the thread store keeps everything) */
  dropped?: number
}

/** the one reading of an error of any chat call */
export function causeOf(e: unknown): ChatCause {
  const { status, code } = (e ?? {}) as { status?: number; code?: string }
  if (code === 'unauthorized' || status === 401) return 'session'
  if (code === 'chat_setup_required' || code === 'database_not_ready' || code === 'setup_required') return 'setup'
  if (code === 'workspace_not_found' || code === 'forbidden' || code === 'not_found') return 'access'
  if (code === 'thread_deleted') return 'deleted'
  if (code === 'message_too_long') return 'too_long'
  if (code === 'chat_would_be_lost') return 'outdated'
  return status === 0 || code === 'network' ? 'offline' : 'failed'
}
export const CAUSE_TEXT: Record<ChatCause, string> = {
  offline: 'You are offline, so the newest messages could not be saved yet. They are kept on this device and saved when the connection is back.',
  session: 'You are signed out. Sign in again to save this chat.',
  setup: 'Chats are not being saved: the database needs an update first. The workspace owner has to apply migrations 1000 and 1010.',
  access: 'You no longer have access to this chat or workspace.',
  deleted: 'This chat was deleted. Start a new one to keep going.',
  too_long: 'A message is longer than 40,000 characters and could not be saved.',
  outdated: 'This page is out of date. Reload it to keep saving.',
  failed: 'The chat could not be saved.',
}

/** the saved conversation on screen, as the page needs it for its address, for earlier messages and for "where you left off" */
export interface ShownThread {
  id: string
  /** it exists in the database (a new chat does not until its first message is saved) */
  saved: boolean
  /** there are earlier messages that are not loaded */
  more: boolean
  title?: string
  lastActivityAt?: string
  resume?: ResumeState
}

interface S {
  byWs: Record<string, ChatStatus>
  threads: Record<string, ShownThread | undefined>
  /** what the database can do; undefined until the server has said so */
  support?: ChatSupport
  set: (ws: string, s: ChatStatus) => void
}
export const useChatStatus = create<S>((set) => ({
  byWs: {},
  threads: {},
  set: (ws, s) => set((x) => {
    const was = x.byWs[ws]
    return was && was.state === s.state && was.reason === s.reason && was.dropped === s.dropped && was.savedAt === s.savedAt && was.cause === s.cause && was.unread === s.unread ? x : { byWs: { ...x.byWs, [ws]: s } }
  }),
}))
export const setChatStatus = (ws: string, s: ChatStatus) => useChatStatus.getState().set(ws, s)
export const setShownThread = (ws: string, t: ShownThread | undefined) => useChatStatus.setState((s) => (JSON.stringify(s.threads[ws]) === JSON.stringify(t) ? s : { threads: { ...s.threads, [ws]: t } }))
export const setChatSupport = (support: ChatSupport | undefined) => useChatStatus.setState({ support })

/** why "New chat" cannot be offered, or '' when it can. Only a server that said it has conversations may put the current chat aside */
export const newChatBlocked = (s: Pick<S, 'support'>): string =>
  !s.support || s.support.threads ? ''
    : s.support.off ? 'New chats are switched off on this server. Your saved chat is kept.'
      : `New chat is not available yet: the database can keep only one chat. The workspace owner has to apply migration${s.support.privacy ? ' 1010_genius_threads.sql' : 's 1000_genius_private_chats.sql and 1010_genius_threads.sql'}. Your current chat is kept.`
