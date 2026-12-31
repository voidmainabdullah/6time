import { z } from 'zod'
import { isChatAction } from './chatAction'
import { analyzeSpeechAct, grantsWrite, normalizeMessage } from './speechAct'

/**
 * The records an answer was about, kept with that answer in the saved chat, so "those leads", "inki emails" or "the remaining total" mean the
 * same records after a reload, on another device or much later. It holds ids and the filter, never values to answer from: every follow-up
 * reads the records again as the person asking (server/genius/recordSets.ts), so an id somebody else sends opens nothing.
 */
export const MAX_SET = 500
const Id = z.string().min(1).max(160)
export const RecordSet = z.object({
  v: z.literal(1),
  id: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/),
  kind: z.enum(['list', 'report']),
  moduleId: Id,
  module: z.string().max(200),
  ids: z.array(Id).max(MAX_SET),
  /** what each record was called then: only to say that it was renamed or deleted since */
  labels: z.record(z.string(), z.string().max(120)),
  where: z.array(z.object({ field: Id, op: z.string().max(20), value: z.unknown().optional() }).strict()).max(10),
  /** the number field the question was about */
  valueField: Id.optional(),
  /** a report made per value of this field (companies) */
  groupField: Id.optional(),
  /** taken out on request ("exclude the highest") */
  excluded: z.array(Id).max(MAX_SET).optional(),
  /** there were more than can be kept: figures over it would be wrong, so none are given */
  truncated: z.boolean().optional(),
  /** truncated, but `where` (and `search`) find all of them again: counts and totals are worked out over every one, not over `ids` */
  live: z.boolean().optional(),
  search: z.string().max(200).optional(),
  at: z.string().max(40),
}).strict()
export type RecordSet = z.infer<typeof RecordSet>
/** starts the line that tells the model which records are meant; it is not something a person said (server/genius/targets.ts) */
export const SET_MARK = '[Records the last answer was about'
/** how many remembered sets travel with a message, oldest first */
export const MAX_FOCUS = 4

export type SetAction = 'exclude' | 'sum' | 'average' | 'count' | 'max' | 'min' | 'report' | 'show'
export interface Reference { set: RecordSet; action: SetAction; /** the message without the words that only point */ text: string; one: boolean; /** exclude: which end */ end?: 'max' | 'min' }

const MANY = /\b(those|these|them|their|theirs|same (?:records?|leads?|ones?|people|customers?|companies)|all of (?:them|these|those)|in sab|un sab|ye sab|yeh sab|wo sab|woh sab|in ?ki|in ?ka|in ?ke|un ?ki|un ?ka|un ?ke|(?:in|un) (?:dono|donon|teeno|teenon|charo|charon)|(?:in|un) (?:do|teen|char|paanch|panch|\d+) k[aie])\b|ان سب|ان کی|ان کے|ان کا/u
const ONE = /\b(this one|that one|this|that|its|it|his|her|is ?ka|is ?ki|is ?ke|us ?ka|us ?ki|us ?ke|(?:us|is) (?:customer|lead|client|company|record|deal|contact|wale|wali))\b|اس کا|اس کی|اس کے/u
const AGAIN = /\b(previous|last|same|earlier|wahi|wohi|pichl[aie]|pehle wal[aie])\b.*\b(report|list|one|wal[aie]|records?)\b|\b(wahi|wohi) (?:previous )?wal[aie]\b/u
const REST = /\b(remaining|the rest|rest of|left over|baqi|baaqi|bache hue)\b/u
const EXCLUDE = /\b(exclude|excluding|leave out|without|except|apart from|skip|ke ilawa|ke siwa|chhor kar|chor kar|nikal kar)\b/u
const MAX = /\b(highest|largest|biggest|maximum|max|top one|most expensive|sab ?se (?:zyada|ziada|bar[aie]))\b/u
const MIN = /\b(lowest|smallest|minimum|min|least|cheapest|sab ?se (?:kam|chhot[aie]))\b/u
const SUM = /\b(combined|total|totals|sum|altogether|add up|kul|jama|mila kar)\b/u
const AVERAGE = /\b(average|avg|mean|ausat)\b/u
const COUNT = /\b(how many|count|number of|kitne|kitni)\b/u
const REPORT = /\b(report|summary|summarise|summarize|breakdown|rapat)\b/u
/** a change, or something new to look for or to build: never answered from a remembered set */
const CHANGES = /\b(delete|remove|archive|update|change|set|mark|assign|move|add|import|rename|convert|send|bhej\w*|likho|write|call|book|schedule|hata\w*|mita\w*|badal\w*|module|field|workflow|automation|dashboard|crm)\b|\be-?mail (?:them|him|her|it|those|these)\b/u
const SHORT = 9
/** "nikaal ke", "hata kar": taken out first, when a figure is asked for as well. Alone, "nikaal ke do" fetches and "hata do" deletes */
const TAKEN_OUT = /\b(?:nika+l|hata+)\s?(?:ke|kar|kr|k)\b/u

const singular = (s: string) => s.toLowerCase().replace(/ies$/, 'y').replace(/s$/, '')
const names = (text: string, module: string) => { const w = singular(module.trim()); return !!w && text.split(' ').some((x) => singular(x) === w) }

/**
 * Which remembered set a message is about and what it asks for, by rules; null when it is not a read of one. A message with its own
 * subject ("show leads above 50,000") is a new question, not a follow-up.
 */
export function readReference(message: string, sets: readonly RecordSet[]): Reference | null {
  if (!sets.length) return null
  const text = normalizeMessage(message).replace(/[?!.,؟۔]+/g, ' ').replace(/['’]s\b/g, '').replace(/\s+/g, ' ').trim()
  const figure = SUM.test(text) || AVERAGE.test(text) || COUNT.test(text)
  const takenOut = figure && TAKEN_OUT.test(text)
  if (!text || CHANGES.test(takenOut ? text.replace(TAKEN_OUT, ' ') : text) || (!takenOut && isChatAction(message))) return null
  const words = text.split(' ').length
  const many = MANY.test(text), again = AGAIN.test(text), rest = REST.test(text), one = !many && !again && ONE.test(text)
  const out = takenOut || EXCLUDE.test(text)
  // "combined value?", "exclude the highest", "remaining total": short, and nothing else in it to look for
  // "jo sab se bari hai usay nikal kar dobara total karo" says which one goes, so it may be longer; "all leads" is a subject of its own
  const bare = (words <= SHORT && (out || (/\bcombined\b/u.test(text) && !/\b(all|every|of)\b/u.test(text)))) || (words <= 16 && takenOut && (MAX.test(text) || MIN.test(text)) && !/\b(all|every|tamam|saar[aie])\b/u.test(text))
  if (!many && !again && !rest && !one && !bare) return null
  if (words > 25) return null
  // the noun decides between sets of different modules; otherwise the newest is meant
  const newest = [...sets].reverse()
  let from = newest.filter((s) => names(text, s.module))
  if (!from.length) from = newest
  if (again && REPORT.test(text)) from = from.some((s) => s.kind === 'report') ? from.filter((s) => s.kind === 'report') : from
  if (rest && from.some((s) => s.excluded?.length)) from = from.filter((s) => s.excluded?.length)
  // "that customer" is a single record when there is one of that kind
  if (one && names(text, from[0].module)) from = from.some((s) => s.ids.length === 1) ? from.filter((s) => s.ids.length === 1) : from
  const set = from[0]
  const end = MAX.test(text) ? 'max' as const : MIN.test(text) ? 'min' as const : undefined
  const action: SetAction = out ? 'exclude' : REPORT.test(text) ? 'report' : SUM.test(text) ? 'sum' : AVERAGE.test(text) ? 'average' : COUNT.test(text) ? 'count' : end ?? 'show'
  return { set, action, text, one: one && !figure && !out && !end && action !== 'report', ...(end ? { end } : {}) }
}

/** "remove those fields": parts of the app, not records */
const PARTS = /\b(?:those|these|all of (?:them|these|those)|in sab|un sab|ye sab|yeh sab|wo sab|woh sab) (?:[\p{L}\p{N}]+ )?(?:modules?|fields?|columns?|views?|dashboards?|widgets?|workflows?|automations?|stages?|reports?)\b/u
/** a change asked for ALL the records of a remembered set ("mark those as won", "in sab ko delete karo"); null when it is about something else */
export function changeOfSet(message: string, sets: readonly RecordSet[]): RecordSet | null {
  const text = normalizeMessage(message).replace(/[?!.,؟۔]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!sets.length || !MANY.test(text) || PARTS.test(text) || !(isChatAction(message) || grantsWrite(analyzeSpeechAct(message)))) return null
  const newest = [...sets].reverse()
  return newest.find((s) => names(text, s.module)) ?? newest[0]
}

/** whether a message clearly needs the remembered records ("their emails", "iska status"); a loose "that is great" does not */
export function pointsAtRecords(message: string, sets: readonly RecordSet[] | undefined): boolean {
  const r = sets?.length ? readReference(message, sets) : null
  return !!r && (!r.one || names(r.text, r.set.module) || /\b(its|his|her|is ?k[aie]|us ?k[aie])\b|اس ک[اےی]/u.test(r.text))
}

/** the sets among these chat items, oldest first, as they travel with the next message */
export function focusOf(chat: readonly { kind: string; recordSet?: unknown }[]): RecordSet[] {
  return chat.flatMap((c) => { const s = c.kind === 'assistant' && c.recordSet ? RecordSet.safeParse(c.recordSet) : null; return s?.success ? [s.data] : [] }).slice(-MAX_FOCUS)
}
