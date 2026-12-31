/**
 * Dated preferences a person states in so many words ("Use GBP", "From 1 March use USD", "GBP was always wrong, it is USD"), and the question
 * back ("which currency did we use in February?"). Read by fixed rules, only when that is the whole message, so nothing is ever guessed out of a
 * longer request. They are kept with the time they hold for (MemStrata, migration 1020); a new one never rewrites what was true before it.
 */
export interface Pref { key: string; value: unknown; from: string; to: string | null }
export type PrefStatement = { value?: string; from?: string; wrong?: string }

const NAMES: Record<string, string> = { dollars: 'USD', 'us dollars': 'USD', pounds: 'GBP', sterling: 'GBP', euros: 'EUR', euro: 'EUR', dirhams: 'AED' }
const CODES = 'USD|GBP|EUR|PKR|INR|AED|SAR|QAR|KWD|BHD|OMR|CAD|AUD|NZD|CHF|SEK|NOK|DKK|PLN|TRY|JPY|CNY|HKD|SGD|MYR|IDR|THB|PHP|BDT|LKR|ZAR|NGN|KES|EGP|BRL|MXN'
const CUR = `(${CODES}|us dollars|dollars|pounds|sterling|euros?|dirhams)`
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const MON = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const DATE = `(today|now|tomorrow|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON}(?:,?\\s+\\d{4})?|${MON}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)`
const code = (s: string) => NAMES[s.toLowerCase()] ?? s.toUpperCase()
const monthOf = (s: string) => MONTHS.findIndex((m) => m.startsWith(s.toLowerCase().slice(0, 3)))
const DAY = 86_400_000

/** the start of that day (UTC). Without a year: the nearest such day, which the reply then spells out so that it can be corrected */
export function dayOf(text: string, now: number): number | null {
  const t = text.trim().toLowerCase(), today = Math.floor(now / DAY) * DAY
  if (t === 'today' || t === 'now') return today
  if (t === 'tomorrow') return today + DAY
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t)
  const make = (y: number, m: number, d: number) => { const x = Date.UTC(y, m, d); return new Date(x).getUTCMonth() === m && new Date(x).getUTCDate() === d ? x : null }
  if (iso) return make(+iso[1], +iso[2] - 1, +iso[3])
  const m = new RegExp(MON, 'i').exec(t), d = /\b(\d{1,2})(?:st|nd|rd|th)?\b/.exec(t), y = /\b(\d{4})\b/.exec(t)
  if (!m || !d) return null
  if (y) return make(+y[1], monthOf(m[0]), +d[1])
  const here = new Date(now).getUTCFullYear()
  return [here - 1, here, here + 1].map((yy) => make(yy, monthOf(m[0]), +d[1])).filter((x): x is number => x !== null).sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0] ?? null
}

const SET = new RegExp(`^(?:please\\s+)?(?:from\\s+${DATE},?\\s+(?:on(?:wards)?,?\\s+)?)?(?:please\\s+)?(?:use|switch to|change (?:the |my |our )?currency to|set (?:the |my |our )?currency to)\\s+${CUR}(?:\\s+(?:as (?:the |my |our )?(?:default )?currency|for (?:all )?(?:amounts|everything|money)|instead))?(?:\\s+(?:from|starting|as of)\\s+${DATE}(?:\\s+on(?:wards)?)?)?$`, 'i')
const WRONG = new RegExp(`^${CUR}\\s+(?:was|has been|is)\\s+(?:always|never)\\s+(?:been\\s+)?(wrong|right|correct|a mistake)(?:\\s*[,;:.-]?\\s*(?:it(?:['’]s| is| was| has been| should (?:be|have been))|use|we (?:always )?use)\\s+(?:always\\s+)?${CUR})?$`, 'i')
const plain = (s: string) => s.trim().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '')

export function readPreference(text: string, now = Date.now()): PrefStatement | null {
  if (text.length > 160) return null
  const t = plain(text)
  const w = WRONG.exec(t)
  if (w) {
    // "never wrong" and "always right" are the opposite of a correction
    if (/\bnever\b/i.test(t) === /wrong|mistake/i.test(w[2])) return null
    return { wrong: code(w[1]), ...(w[3] ? { value: code(w[3]) } : {}) }
  }
  const s = SET.exec(t)
  if (!s || (s[1] && s[3])) return null
  const when = s[1] ?? s[3]
  const at = when ? dayOf(when, now) : null
  if (when && at === null) return null
  // "from now" is no other date than saying nothing
  return { value: code(s[2]), ...(when && !/^now$/i.test(when) ? { from: new Date(at!).toISOString() } : {}) }
}

/** the period somebody asks the currency of: a whole month, one day, or today */
export function readCurrencyQuestion(text: string, now = Date.now()): { from: number; to: number; label: string } | null {
  if (text.length > 160) return null
  const t = plain(text.replace(/\?+\s*$/, ''))
  if (!/^(?:and\s+)?(?:what|which)\s+currency\b/i.test(t)) return null
  const rest = t.replace(/^(?:and\s+)?(?:what|which)\s+currency\s*/i, '')
  const q = new RegExp(`^(?:(?:do|did|should|are|were|was|is|will)\\s+)?(?:(?:we|i|you|it)\\s+)?(?:be\\s+)?(?:use|using|used|set|have)?\\s*(?:(?:in|for)\\s+(${MON})(?:\\s+(\\d{4}))?|(?:on|from)\\s+${DATE}|(today|now|right now|at the moment))?$`, 'i').exec(rest)
  if (!q) return null
  if (q[1]) {
    const m = monthOf(q[1]), here = new Date(now)
    // a month without a year is the last one that has begun, unless the question is about the future
    const y = q[2] ? +q[2] : /\bwill\b/i.test(rest) && m <= here.getUTCMonth() ? here.getUTCFullYear() + 1 : m <= here.getUTCMonth() || /\bwill\b/i.test(rest) ? here.getUTCFullYear() : here.getUTCFullYear() - 1
    return { from: Date.UTC(y, m, 1), to: Date.UTC(y, m + 1, 1), label: `In ${cap(MONTHS[m])} ${y}` }
  }
  if (q[3]) { const d = dayOf(q[3], now); return d === null ? null : { from: d, to: d + DAY, label: `On ${day(d)}` } }
  return { from: now, to: now + 1, label: 'Today' }
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1)
export const day = (t: number | string) => { const d = new Date(t); return `${d.getUTCDate()} ${cap(MONTHS[d.getUTCMonth()])} ${d.getUTCFullYear()}` }
/** a first preference holds "since always": nothing said otherwise */
const open = (p: Pref) => Date.parse(p.from) < Date.UTC(2001, 0, 1)
const KEEP = 'Amounts that are already saved keep the currency they were entered in; nothing is converted.'

export const currencyAt = (prefs: readonly Pref[], from: number, to: number) => prefs.filter((p) => p.key === 'currency' && Date.parse(p.from) < to && (p.to === null || Date.parse(p.to) > from))

export function preferenceReply(s: PrefStatement, prefs: readonly Pref[]): string {
  const all = prefs.filter((p) => p.key === 'currency')
  if (!all.length) return s.wrong ? `I no longer use ${s.wrong}. Which currency should I use instead?` : 'I could not keep that.'
  return `${s.wrong ? `Corrected: ${s.wrong} was never right. ` : 'Noted. '}${timeline(all)} ${KEEP}`
}
const timeline = (all: readonly Pref[]) => `${all.map((p) => `${String(p.value)}${open(p) ? (p.to ? '' : ' for everything') : ` from ${day(p.from)}`}${p.to ? ` until ${day(p.to)}` : ''}`).join(', then ')}.`

export function currencyAnswer(q: { from: number; to: number; label: string }, prefs: readonly Pref[]): string {
  const hit = currencyAt(prefs, q.from, q.to)
  if (!hit.length) return prefs.some((p) => p.key === 'currency') ? `${q.label}: you have not told me a currency for that time. What I know: ${timeline(prefs.filter((p) => p.key === 'currency'))}` : 'You have not told me which currency to use yet.'
  return hit.length === 1 ? `${q.label}: ${String(hit[0].value)}.` : `${q.label}: ${timeline(hit)}`
}

/** the preferences as data for a model turn */
export const preferenceLines = (prefs: readonly Pref[]): string[] => prefs.slice(0, 20).map((p) => `preference of the person asking · ${p.key}: ${String(p.value).slice(0, 80)}${open(p) ? '' : ` from ${p.from.slice(0, 10)}`}${p.to ? ` until ${p.to.slice(0, 10)}` : ''}${p.key === 'currency' ? ' (for new amounts; stored amounts are never converted)' : ''}`)
