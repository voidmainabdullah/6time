import type { ChatItem } from '#/stores/studioStore'
import type { OpenState } from '#/genius/service/chatPersist'
import { standingLines, type StandingLine } from '#/genius/intelligence/standing'

/**
 * What a conversation is still about, kept beside its messages so that a page which has loaded only the newest ones still knows what was
 * settled long ago. Worked out from the messages by fixed rules (no model call), and only ever added to: a line leaves when the person's
 * message it came from is deleted.
 */
export interface ResumeState {
  /** the last piece of work that was asked for and not cancelled */
  objective?: { id: string; text: string }
  /** requirements and limits, oldest first, each with the message it came from */
  standing: StandingLine[]
  /** the newest plan that was not decided yet. Only a pointer: whether it can still be approved is always asked from the server */
  draft?: { itemId: string; threadId?: string; planHash: string }
  /** the last work the database confirmed */
  last?: { itemId: string; request: string; outcome: string }
  open?: OpenState
}
const KEEP = 60

const isLine = (x: unknown): x is StandingLine => !!x && typeof x === 'object' && typeof (x as StandingLine).id === 'string' && typeof (x as StandingLine).text === 'string'
export function readResume(x: unknown): ResumeState {
  const s = (x && typeof x === 'object' ? x : {}) as Partial<ResumeState>
  return { ...s, standing: Array.isArray(s.standing) ? s.standing.filter(isLine) : [] }
}

/** the state after these messages; `gone` are ids that were removed from the conversation */
export function resumeOf(chat: readonly ChatItem[], before: ResumeState, open?: OpenState, gone: ReadonlySet<string> = new Set()): ResumeState {
  const here = new Set(chat.map((c) => c.id))
  const now = standingLines(chat)
  // from messages that are not loaded here: kept as they were. From loaded ones: worked out again
  const all = [...before.standing.filter((l) => !here.has(l.id) && !gone.has(l.id)), ...now]
  // when there are too many, what the person refused is the last to go
  const extra = all.length - KEEP
  const drop = new Set(extra > 0 ? all.filter((l) => !l.no).slice(0, extra).map((l) => l.id) : [])
  const standing = all.filter((l) => !drop.has(l.id)).slice(-KEEP)
  const plans = chat.filter((c): c is Extract<ChatItem, { kind: 'serverRun' }> => c.kind === 'serverRun')
  const work = plans.filter((c) => c.lifecycle !== 'cancelled').at(-1)
  const draft = plans.filter((c) => c.lifecycle === 'awaiting_approval').at(-1)
  const last = plans.filter((c) => c.lifecycle === 'applied' || c.lifecycle === 'published').at(-1)
  const keep = <T extends { id?: string; itemId?: string }>(x: T | undefined) => (x && !here.has((x.itemId ?? x.id)!) && !gone.has((x.itemId ?? x.id)!) ? x : undefined)
  const objective = work ? { id: work.id, text: work.request.slice(0, 500) } : keep(before.objective)
  const waiting = draft ? { itemId: draft.id, ...(draft.threadId ? { threadId: draft.threadId } : {}), planHash: draft.planHash } : keep(before.draft)
  const done = last ? { itemId: last.id, request: last.request.slice(0, 300), outcome: last.response.slice(0, 500) } : keep(before.last)
  return { standing, ...(objective ? { objective } : {}), ...(waiting ? { draft: waiting } : {}), ...(done ? { last: done } : {}), ...(open ? { open } : {}) }
}
