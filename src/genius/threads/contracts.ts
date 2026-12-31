import { z } from 'zod'
import { ChatFileRef, MAX_FILE_REFS } from './files'

/**
 * What the browser may ask about saved conversations (POST /api/genius-threads). No user id, role or owner is ever taken from here: the
 * database works those out from the session (migration 1010).
 */
const WsId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
export const ThreadId = z.string().regex(/^[A-Za-z0-9_-]{8,60}$/)
export const ItemId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
const RequestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const When = z.string().datetime({ offset: true })
const Item = z.record(z.string(), z.unknown())

export const ThreadsBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('ready') }).strict(),
  z.object({ action: z.literal('open'), workspaceId: WsId, threadId: ThreadId.optional() }).strict(),
  z.object({ action: z.literal('list'), workspaceId: WsId, status: z.enum(['active', 'archived']).optional(), query: z.string().max(200).optional(), before: z.object({ at: When, id: ThreadId }).strict().optional() }).strict(),
  z.object({ action: z.literal('page'), workspaceId: WsId, threadId: ThreadId, before: z.number().int().positive(), limit: z.number().int().min(1).max(200).optional() }).strict(),
  z.object({ action: z.literal('changes'), workspaceId: WsId, threadId: ThreadId, after: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal('search'), workspaceId: WsId, query: z.string().max(200), from: When.optional(), to: When.optional(), /** the last hit of the page before */ after: z.object({ at: When, threadId: ThreadId, seq: z.number().int().min(0) }).strict().optional() }).strict(),
  z.object({ action: z.literal('manifest'), workspaceId: WsId }).strict(),
  z.object({ action: z.literal('sync'), workspaceId: WsId, threadId: ThreadId, items: z.array(z.object({ item: Item, base: z.number().int().min(0) }).strict()).max(200), removed: z.array(ItemId).max(500), title: z.string().max(200).optional() }).strict(),
  z.object({ action: z.literal('state'), workspaceId: WsId, threadId: ThreadId, state: Item, through: z.number().int().min(0), version: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal('turn'), workspaceId: WsId, threadId: ThreadId, requestId: RequestId }).strict(),
  z.object({ action: z.literal('update'), workspaceId: WsId, threadId: ThreadId, title: z.string().max(200).optional(), status: z.enum(['active', 'archived']).optional() }).strict(),
  z.object({ action: z.literal('share'), workspaceId: WsId, threadId: ThreadId, userId: z.string().uuid(), role: z.enum(['viewer', 'editor']).nullable() }).strict(),
  z.object({ action: z.literal('delete'), workspaceId: WsId, threadId: ThreadId, confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('export'), workspaceId: WsId, after: z.object({ thread: ThreadId, seq: z.number().int().min(0) }).strict().nullable() }).strict(),
  /** every design revision, and every dated preference with those it replaced (migration 1040); `next` of one page is `after` of the following */
  z.object({ action: z.literal('exportDesigns'), workspaceId: WsId, until: z.string().datetime({ offset: true }).optional(), after: z.object({ id: z.string().min(1).max(100), revision: z.number().int().min(0) }).strict().nullable() }).strict(),
  z.object({ action: z.literal('exportPrefs'), workspaceId: WsId, until: z.string().datetime({ offset: true }).optional(), after: z.string().uuid().nullable() }).strict(),
  z.object({ action: z.literal('memory'), off: z.boolean().optional() }).strict(),
  /** the person's dated preferences in this workspace; `forget`: remove this one with its past first */
  z.object({ action: z.literal('prefs'), workspaceId: WsId, forget: z.string().regex(/^[a-z_]{2,40}$/).optional() }).strict(),
])
export type ThreadsBody = z.infer<typeof ThreadsBody>

/**
 * What the connected database can do for saved chats, worked out by the server on every load (never assumed from the app version).
 *  - `privacy`: migration 1000 is there, so the database itself keeps a saved chat from the other members of the workspace
 *  - `threads`: migration 1010 is there, so there can be more than one saved chat
 */
export interface ChatSupport { privacy: boolean; threads: boolean; /** conversations were switched off on purpose (GENIUS_THREADS=off) */ off?: boolean }

/** what a streamed turn says about the conversation it belongs to */
export const ChatRef = z.object({
  threadId: ThreadId,
  /** the ids the page already gave the message, its activity line and the answer to come */
  messageId: ItemId,
  replyId: ItemId,
  railId: ItemId.optional(),
  /** this request was sent before: look for its stored answer first */
  retry: z.boolean().optional(),
  /** the originals this message came with: short references, never content (migration 1040) */
  files: z.array(ChatFileRef).max(MAX_FILE_REFS).optional(),
}).strict()
export type ChatRef = z.infer<typeof ChatRef>

export interface ThreadInfo { id: string; title: string; status: 'active' | 'archived'; access: 'private' | 'shared'; mine: boolean; lastSeq: number; cursor: number; incomplete: boolean; source: string; createdAt: string; lastActivityAt: string }
export interface StoredItem { id: string; seq: number; change: number; rev: number; deleted?: true; state?: 'pending' | 'final' | 'partial' | 'failed'; turnId?: string | null; at?: string; item?: Record<string, unknown> }
export interface PendingTurn { requestId: string; messageId: string; replyId: string; state: string; expired: boolean }
export interface OpenedThread { thread: ThreadInfo | null; messages?: StoredItem[]; pendingPlans?: StoredItem[]; state?: { version: number; throughSeq: number; state: Record<string, unknown> } | null; turns?: PendingTurn[] }
export interface SyncResult { threadId: string; saved: { id: string; seq: number; rev: number }[]; conflicts: StoredItem[]; cursor: number; before: number }
export interface SearchHit { threadId: string; title: string; status?: 'active' | 'archived'; id: string; seq: number; rev?: number; role: string; at: string; text: string }
/** what a complete export of one's own conversations contains, fixed at `at` */
export interface ExportManifest { at: string; workspaceId: string; threads: { id: string; title: string; status: string; lastSeq: number; createdAt: string; incomplete: boolean; messages: number }[] }
