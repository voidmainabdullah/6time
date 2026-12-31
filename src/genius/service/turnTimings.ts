/**
 * Where the time of a turn went, seen from the browser and measured on its own monotonic clock. Only durations and the trace id: no text, no
 * token, no address. The last few are kept for this tab (`window.__geniusTimings` in the console), and a SLOW one is also sent, as numbers in
 * a header, with the next turn, so the server log holds both halves of it under one trace id (see server/genius/turnTiming.ts).
 */
export interface ClientTimings {
  trace: string
  /** waiting for a usable sign-in token, before anything was sent */
  session?: number
  /** from sending to the server's first word: network, the host starting, the server's own checks */
  wait?: number
  /** until the server had decided what the message is */
  route?: number
  /** until the first piece of the answer (or, for work, the result) */
  first?: number
  total?: number
  tries: number
  /** what the server says its own checks took, in milliseconds; `n` = 1 on a freshly started instance */
  server?: Record<string, number>
}
export const SLOW_FIRST_MS = 5000
const KEEP = 20, KEY = 'genius:slow-turn'
const recent: ClientTimings[] = []

export const now = () => performance.now()

const session = () => { try { return window.sessionStorage } catch { return null } }
export function recordTurn(t: ClientTimings): void {
  recent.push(t)
  if (recent.length > KEEP) recent.shift()
  if (typeof window === 'undefined') return
  ;(window as { __geniusTimings?: ClientTimings[] }).__geniusTimings = recent
  if ((t.first ?? t.total ?? 0) >= SLOW_FIRST_MS) try { session()?.setItem(KEY, encode(t)) } catch { /* storage is full or blocked */ }
}
const FIELDS = ['session', 'wait', 'route', 'first', 'total', 'tries'] as const
export const encode = (t: ClientTimings) => [t.trace, ...FIELDS.flatMap((k) => (typeof t[k] === 'number' ? [`${k}=${Math.min(9_999_999, Math.max(0, Math.round(t[k]!)))}`] : []))].join(';')

/** the slow turn still to be reported, once */
export function takeSlowTurn(): string | undefined {
  try { const s = session(); const v = s?.getItem(KEY) ?? undefined; if (v) s!.removeItem(KEY); return v } catch { return undefined }
}

const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`
/** for a turn that took long: the part that did, in plain words, only from what was measured. Nothing when no part stands out */
export function slowPart(t: ClientTimings): string | undefined {
  if ((t.first ?? 0) < SLOW_FIRST_MS) return undefined
  const s = t.server ?? {}
  const checks = Math.max(s.auth ?? 0, s.config ?? 0)
  const parts: [string, number][] = [
    ['renewing your sign-in', t.session ?? 0],
    ['checking your sign-in', checks],
    ['reaching the server', Math.max(0, (t.wait ?? 0) - (s.ready ?? checks))],
    // from the moment the server knew what the message is: a refused token or a failed try before that is not the model's time
    ['the AI model', t.first !== undefined && t.wait !== undefined ? Math.max(0, t.first - (t.route ?? t.wait + (t.session ?? 0))) : 0],
  ]
  const [name, ms] = parts.sort((a, b) => b[1] - a[1])[0]
  return ms >= 2000 && ms >= t.first! / 2 ? `${sec(ms)} was ${name}` : undefined
}
