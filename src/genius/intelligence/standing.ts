import { boundedHistoryText } from './promptPurifier'
import type { ChatItem } from '#/stores/studioStore'
import { actionRequest } from './chatAction'
import { analyzeSpeechAct, bareDecision, normalizeMessage } from './speechAct'

/**
 * What the person settled earlier in this conversation and is no longer in the last few lines: requirements ("all amounts in PKR"), limits
 * ("never add a phone field") and facts about their business. Read from the saved chat, so it is the same after a reload. Questions,
 * one-record edits (recorded as done elsewhere), "yes" and requests that were cancelled are not requirements.
 */
const MAX_LINES = 8
const MAX_LINE = 220
const MAX_ALL = 1200
/** how many of the newest chat lines are sent word for word (stores/studioStore recentLines) */
export const RECENT_LINES = 9

const stands = (text: string): boolean => {
  const t = normalizeMessage(text)
  if (t.length < 8 || /\?\s*$/.test(t) || bareDecision(t)) return false
  const a = analyzeSpeechAct(text)
  if (a.negated) return true
  if (a.hypothetical || a.route === 'read' || ['ask', 'ask_how', 'recommend', 'recall', 'confirm', 'reject'].includes(a.act)) return false
  if (a.route === 'write') return actionRequest(text) === null
  // a statement ("we sell to schools in Lahore", "always use PKR"), not a greeting
  return t.split(' ').length >= 4 && !/^(hi|hello|hey|salam|thanks|thank you|shukriya|good (morning|evening|afternoon))\b/u.test(t)
}

/** one thing that still holds, with the message it was said in; `no`: something the person does not want */
export interface StandingLine { id: string; text: string; no?: true }

function standingIn(chat: readonly ChatItem[], lines: readonly ChatItem[]): StandingLine[] {
  const cancelled = new Set(chat.flatMap((c) => (c.kind === 'serverRun' && c.lifecycle === 'cancelled' ? [c.request.trim()] : [])))
  return lines.flatMap((c) => (c.kind !== 'user' || cancelled.has(c.text.trim()) || !stands(c.text) ? []
    : [{ id: c.id, text: boundedHistoryText(c.text.replace(/\s+/g, ' ').trim(),MAX_LINE), ...(analyzeSpeechAct(c.text).negated ? { no: true as const } : {}) }]))
}
/** everything in these messages that still holds, oldest first */
export const standingLines = (chat: readonly ChatItem[]): StandingLine[] => standingIn(chat, chat)

/** `before`: what was settled in messages that are not loaded here (threads/resume.ts) */
export function standingRequests(chat: readonly ChatItem[], before: readonly StandingLine[] = []): string[] {
  const lines = chat.filter((c) => c.kind === 'user' || c.kind === 'assistant')
  // the message being answered is not one of the recent lines: it is sent on its own
  const now = lines.at(-1)?.kind === 'user' ? 1 : 0
  const here = new Set(chat.map((c) => c.id))
  const all = [...before.filter((l) => !here.has(l.id)), ...standingIn(chat, lines.slice(0, -(RECENT_LINES + now)))]
  const picked = new Set<StandingLine>(), texts = new Set<string>()
  let size = 0
  // newest first; but what the person refused gets its place before anything else, however long ago it was said
  for (const l of [...all.filter((x) => x.no).reverse(), ...all.filter((x) => !x.no).reverse()]) {
    if (texts.has(l.text)) continue
    if (picked.size >= MAX_LINES || size + l.text.length > MAX_ALL) break
    picked.add(l); texts.add(l.text)
    size += l.text.length
  }
  return all.filter((l) => picked.has(l)).map((l) => l.text)
}
