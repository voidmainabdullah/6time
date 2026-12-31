/**
 * Where the time of one turn went, on this machine's own monotonic clock. Only names, numbers and ids: never a message, a token or a key.
 * The browser keeps its own clock (genius/service/turnTimings.ts); the two are joined by trace id and compared as DURATIONS, never by
 * subtracting one machine's time from the other's. (On Workers a clock only moves when something is waited for, so pure CPU time and the
 * loading of the code before the handler do not show up here: the browser's `wait` minus this `ready` is host + network.)
 */
let served = 0

export type Span = 'config' | 'auth' | 'parse' | 'ready' | 'classify' | 'route' | 'first' | 'total'
/** `n`: how many turns this instance has served, 1 = a fresh (cold) one */
export type Timings = Partial<Record<Span, number>> & { n: number }

export class TurnTiming {
  private readonly t0 = performance.now()
  readonly at: Timings = { n: ++served }
  /** how long one step took (steps can overlap: config and auth run together) */
  async span<T>(name: Span, p: Promise<T>): Promise<T> {
    const s = performance.now()
    try { return await p } finally { this.at[name] = Math.round(performance.now() - s) }
  }
  /** how far into the turn something first happened */
  mark(name: Span): void { this.at[name] ??= Math.round(performance.now() - this.t0) }
}

const hex = (v: unknown, n: number) => (typeof v === 'string' && new RegExp(`^[0-9a-f]{${n}}$`).test(v) ? v : undefined)
export const traceOf = (traceparent?: string) => hex(traceparent?.split('-')[1], 32)

/** one line per turn in the server log, so a slow one can be read afterwards */
export function logTurn(at: Timings, ids: { trace?: string; request?: string }, o: { intent?: string; end: string; code?: string }): void {
  console.log(JSON.stringify({ ev: 'genius.turn', ...ids, ...o, ...at }))
}

const CLIENT_FIELDS = new Set(['session', 'wait', 'route', 'first', 'total', 'tries'])
/**
 * The browser's own timings of an earlier SLOW turn, sent as a header on its next one ("<trace>;session=25012;wait=300;..."). The server log
 * is then the one place with both halves. Anything that is not a known name with a plain number is dropped.
 */
export function parseClientTimings(h: string | null): { trace: string; at: Record<string, number> } | null {
  if (!h || h.length > 300) return null
  const [id, ...rest] = h.split(';')
  const trace = hex(id, 32)
  if (!trace) return null
  const at: Record<string, number> = {}
  for (const p of rest) { const m = /^([a-z]+)=(\d{1,7})$/.exec(p.trim()); if (m && CLIENT_FIELDS.has(m[1])) at[m[1]] = Number(m[2]) }
  return Object.keys(at).length ? { trace, at } : null
}
export function logClientTurn(h: string | null): void {
  const t = parseClientTimings(h)
  if (t) console.log(JSON.stringify({ ev: 'genius.turn.browser', trace: t.trace, ...t.at }))
}
