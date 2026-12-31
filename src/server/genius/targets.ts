import { ownWords } from '#/genius/intelligence/chatAction'
import { SET_MARK } from '#/genius/intelligence/recordSet'
import { STATE_MARK, latestCount, recentRecords } from '#/genius/intelligence/workState'
import { toolByName } from '#/genius/tools/registry'
import type { Candidate, GeniusDataTools } from './dataTools'

/**
 * Before a change is proposed from chat: is this really the record the person meant? The model chooses a record id; this checks that
 * choice against the person's own words and against the other records those words fit, so a guess (or an instruction hidden in a
 * record) becomes a question. The database, not the model, supplies the alternatives.
 */
export interface Said {
  /** the person's message */
  message: string
  /** earlier chat, oldest first */
  history: { role: 'user' | 'assistant'; content: string }[]
  /** what the model searched for: used only when the message is in another script than the records ("علی" and "Ali") */
  searches: string[]
}
export interface Doubt { question: string; candidates?: Candidate[] }

const STOP = new Set('a an the to of in on for with and or from by at is it this that these those him her his them their my our me i we you please can could record records entry new add create make update change edit set move mark delete remove link connect assign email mail send book schedule meeting meet call follow up followup tomorrow today now stage status as will be about saying lead contact deal company customer client person ko ka ki ke se mein me par aur kar do karo karna dein dijiye bhejo bhej naya nayi woh wo yeh ye wala wali sath saath kal aaj baje hai hain add last latest recent previous earlier just created added pehle pehla pehli abhi abi jo kia kiya kiye tha thi the wale us is uss iss usi isi one'.split(' '))
const DEICTIC = /\b(it|this|that|him|her|them|same|usko|isko|unko|inko|use|ise|uska|uski|iska|iski|us|usi|isi|last|latest|previous|just (?:added|created|made)|pehle ?wal[aie]|abh?i)\b|اسے|اس کو|उसे|इसे|उसको|इसको/iu
const tokens = (s: string) => [...new Set(s.toLowerCase().replace(/['’]s\b/g, '').split(/[^\p{L}\p{M}\p{N}@._+-]+/u).map((w) => w.replace(/^[._+-]+|[._+-]+$/g, '')).filter((w) => w.length > 1 || /^\d$/.test(w)))]
const otherScript = (s: string) => /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(s)
const near = (label: string, word: string) => (label === word ? 1 : word.length >= 3 && label.length >= 3 && (label.startsWith(word) || word.startsWith(label)) ? 0.5 : 0)

/** the values this very call would write: "move Ali to Won" says nothing about which Ali by saying Won */
const newValues = (args: Record<string, unknown>) => new Set(tokens(JSON.stringify([args.values, args.stage, args.subject, args.body, args.title, args.description].filter(Boolean))))

function score(c: Candidate, words: string[]): { total: number; hits: string[] } {
  const label = tokens(c.label)
  const hits = new Set<string>()
  let total = 0
  let whole = label.length > 0
  for (const l of label) {
    const best = Math.max(0, ...words.map((w) => near(l, w)))
    if (best) { total += best; words.filter((w) => near(l, w) === best).forEach((w) => hits.add(w)) }
    if (best < 1) whole = false
  }
  if (whole) total += 0.5
  const data = new Set(Object.values(c.preview).flatMap((v) => (typeof v === 'string' && v.length <= 80) || typeof v === 'number' ? tokens(String(v)) : []))
  for (const w of words) if (!label.includes(w) && data.has(w)) { total += 1; hits.add(w) }
  return { total, hits: [...hits] }
}

export const describeCandidate = (c: Candidate) => {
  const more = Object.entries(c.preview).filter(([, v]) => v !== c.label && (typeof v === 'string' || typeof v === 'number')).slice(0, 3).map(([k, v]) => `${k}: ${String(v).slice(0, 60)}`)
  return `${c.label} (${c.module})${more.length ? `: ${more.join(', ')}` : ''}`
}
const list = (cs: Candidate[]) => cs.map((c, i) => `${i + 1}. ${describeCandidate(c)}`).join('\n')

async function checkOne(tools: GeniusDataTools, said: Said, name: string, args: Record<string, unknown>, id: string, moduleOnly: boolean): Promise<Doubt | null> {
  const own = ownWords(said.message)
  if (new RegExp(`(?:^|[^\\w-])${id.replace(/[^\w-]/g, '\\$&')}(?=$|[^\\w-])`).test(own)) return null // picked in the app, or named by id
  const target = await tools.candidateById(id)
  if (!target) return null // it does not exist: the tool itself says so
  const names = await tools.vocabulary()
  const skip = newValues(args)
  const wordsOf = (s: string) => tokens(s).filter((w) => !STOP.has(w) && !names.has(w) && !skip.has(w))
  const labelWords = new Set(tokens(target.label))
  const plainLabel = [...labelWords].every((w) => STOP.has(w)) // a record really called "New client"
  // a word being written can still be the target's own name ("rename Ali Khan to Ali Raza")
  const words = [...new Set([...wordsOf(own), ...tokens(own).filter((w) => labelWords.has(w) && (plainLabel || !STOP.has(w))), ...(otherScript(own) || otherScript(target.label) ? said.searches.flatMap(wordsOf) : [])])]
  const mine = score(target, words)
  if (!mine.hits.length) {
    // "that customer", "jo abhi add kia tha": the newest recorded action says which record; several there means it has to be asked
    const recent = DEICTIC.test(own) ? recentRecords(said.history) : []
    if (recent.length) {
      const older = /\b(previous|earlier|before|pehle)\b/iu.test(own) && recent.length > 1
      const group = older ? recent.slice(1).find((g) => g.includes(id)) ?? recent[1] : recent[0]
      const fits = (await Promise.all(group.slice(0, 6).map((x) => tools.candidateById(x)))).filter((c): c is Candidate => !!c)
      const said1 = fits.filter((c) => tokens(own).some((w) => tokens(c.module).some((m) => m.replace(/s$/, '') === w.replace(/s$/, ''))))
      const could = said1.length ? said1 : fits
      if (could.length > 1 || (!older && could.length === 1 && latestCount(said.history) > group.length)) return { question: `The last change was about several records. Which one do you mean?\n${list(could)}`, candidates: could }
      if (could.length === 1 && could[0].id === id) return null
    }
    // "delete it": only a record this conversation was already about
    // (the recorded line names every recent record, so it was judged above and says nothing here)
    const before = said.history.filter((h) => !h.content.startsWith(STATE_MARK) && !h.content.startsWith(SET_MARK)).slice(-6).map((h) => h.content.toLowerCase()).join('\n')
    if (DEICTIC.test(own) && target.label.length > 1 && before.includes(target.label.toLowerCase())) return null
    return { question: 'Which record do you mean? Tell me its name, email or another detail, and I will prepare the change. Nothing was changed.' }
  }
  const moduleSaid = tokens(own).some((w) => tokens(target.module).some((m) => m.replace(/s$/, '') === w.replace(/s$/, '')))
  const found = new Map<string, Candidate>()
  for (const w of mine.hits.slice(0, 4)) for (const c of await tools.lookup(w, moduleOnly || moduleSaid ? target.module : undefined)) found.set(c.id, c)
  found.delete(id)
  const rivals: Candidate[] = []
  for (const c of found.values()) if (score(c, words).total >= mine.total && (await tools.couldApply(name, args, target, c))) rivals.push(c)
  if (!rivals.length) return null
  const all = [target, ...rivals].slice(0, 6).sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
  return { question: `Which one do you mean?\n${list(all)}`, candidates: all }
}

/** null when the call is about what the person said; otherwise the question to ask them */
export async function doubtAbout(tools: GeniusDataTools, said: Said, name: string, args: Record<string, unknown>): Promise<Doubt | null> {
  const address = (args.to ?? args.attendeeEmail) as string | undefined
  if (toolByName(name)?.external) {
    const typed = [ownWords(said.message), ...said.history.filter((h) => h.role === 'user').map((h) => h.content)].join('\n').toLowerCase()
    if (address && tokens(typed).includes(address.toLowerCase())) return null // the person gave the address themselves
    if (address && !(typeof args.recordId === 'string' && (await tools.holdsValue(args.recordId, address)))) return { question: 'Which email address should I use? The one I had is not in your message or on that record, so I did not use it.' }
  }
  if (typeof args.recordId === 'string') {
    const d = await checkOne(tools, said, name, args, args.recordId, false)
    if (d) return d
  }
  const twin = await tools.sameNameLinks(args.module, args.recordId, args.values, [ownWords(said.message), ...said.history.map((h) => h.content)].join('\n'))
  if (twin) return { question: `${twin.question}\n${list(twin.candidates)}`, candidates: twin.candidates }
  // the other side of a link: its field already fixes the module
  return typeof args.targetId === 'string' ? checkOne(tools, said, name, args, args.targetId, true) : null
}
