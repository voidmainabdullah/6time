/**
 * What "Copy diagnostics" on an activity card copies: where the time of ONE turn went, so a slow one can be explained afterwards.
 *
 * A turn is always in exactly one stage (`enter` ends the one before it), on the browser's monotonic clock, so the stages never overlap and
 * add up to the total; what they do not cover is printed as its own line instead of being hidden in one of them. Nothing here ever holds a
 * message, an address, a token, a key or an email: only numbers under fixed names, and ids that must match the exact form this app makes.
 */
export type Stage = 'prepare' | 'session' | 'refused' | 'renew' | 'retry' | 'wait' | 'route' | 'model' | 'answer'

export interface NetTimes { dns: number; connect: number; tls: number; ttfb: number; download: number }
export interface TurnDiag {
  request: string
  trace: string
  stages: Partial<Record<Stage, number>>
  tries: number
  /** how often the server refused the token, so that it was renewed and the request sent again */
  refusals: number
  /** from the start of the turn */
  firstEvent?: number
  firstText?: number
  /** from the first words arriving to the next drawn frame */
  paint?: number
  /** the server's own steps (server/genius/turnTiming.ts) */
  server?: Record<string, number>
  /** what the hosting reports about starting the server for this request (its server-timing header) */
  host?: Record<string, number>
  build?: string
  /** requests to the sign-in service that ended while the turn ran, its own retries included */
  signIn?: { calls: number; ms: number }
  net?: NetTimes
}

const clock = () => performance.now()
const HOST = new Set(['lookup', 'build', 'code', 'render'])
const SERVER = new Set(['config', 'auth', 'parse', 'ready', 'n'])
const BUILD = /^apbu_[A-Za-z0-9]{6,24}$/

/** only known names with plain numbers get through */
const numbers = (o: unknown, names: ReadonlySet<string>): Record<string, number> | undefined => {
  if (!o || typeof o !== 'object') return undefined
  const out = Object.entries(o).filter(([k, v]) => names.has(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0).map(([k, v]) => [k, Math.round(v as number)] as const)
  return out.length ? Object.fromEntries(out) : undefined
}
export function parseServerTiming(h: string | null): Record<string, number> | undefined {
  const o: Record<string, number> = {}
  for (const p of (h ?? '').slice(0, 1000).split(',')) { const m = /^\s*([a-z]+)\s*;\s*dur=(\d{1,7}(?:\.\d+)?)\s*$/.exec(p); if (m) o[m[1]] = Number(m[2]) }
  return numbers(o, HOST)
}

// ---- the browser's own network measurements ----
interface Seen { turn: boolean; start: number; end: number; net: NetTimes }
const seen: Seen[] = []
const span = (a: number, b: number) => (a > 0 && b >= a ? Math.round(b - a) : 0)
/** an observer, not `getEntriesByType`: that list stops at 250 entries, which this app reaches within minutes. No address is kept */
if (typeof window !== 'undefined' && typeof PerformanceObserver === 'function') {
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as PerformanceResourceTiming[]) {
        const path = e.name.split(/[?#]/)[0]
        const turn = path.endsWith('/api/genius/turn')
        if (!turn && !path.endsWith('/auth/v1/token')) continue
        seen.push({ turn, start: e.startTime, end: e.responseEnd || e.startTime + e.duration, net: { dns: span(e.domainLookupStart, e.domainLookupEnd), connect: span(e.connectStart, e.connectEnd), tls: span(e.secureConnectionStart, e.connectEnd), ttfb: span(e.requestStart, e.responseStart), download: span(e.responseStart, e.responseEnd) } })
        if (seen.length > 60) seen.shift()
      }
    }).observe({ type: 'resource', buffered: true })
  } catch { /* this browser cannot report them */ }
}

export class TurnClock {
  private readonly t0: number
  private stage: Stage | null = 'prepare'
  private from: number
  private sentAt?: number
  private endedAt?: number
  private readonly d: TurnDiag
  /** `startedAt`: when the person sent it (ms since epoch); what happened before this clock was made counts as preparing */
  constructor(request: string, trace: string, startedAt?: number) {
    this.t0 = this.from = clock() - Math.max(0, startedAt === undefined ? 0 : Date.now() - startedAt)
    this.d = { request, trace, stages: {}, tries: 0, refusals: 0 }
  }
  private close() {
    const n = clock()
    if (this.stage) this.d.stages[this.stage] = (this.d.stages[this.stage] ?? 0) + n - this.from
    this.from = n
  }
  enter(s: Stage) { if (this.endedAt !== undefined) return; this.close(); this.stage = s }
  private move(to: Stage, ...from: Stage[]) { for (const f of from) { const v = this.d.stages[f]; if (v !== undefined) { this.d.stages[to] = (this.d.stages[to] ?? 0) + v; delete this.d.stages[f] } } }
  try(n: number) { this.d.tries = n; this.enter('session') }
  sent() { this.enter('wait'); this.sentAt = clock() }
  /** the server refused the token: that trip was for nothing, and a renewal follows */
  refused() { this.d.refusals++; this.enter('renew'); this.move('refused', 'wait') }
  /** this try failed and another follows: whatever it spent after leaving the browser is the failed try's */
  again() { this.enter('retry'); this.move('retry', 'wait', 'route', 'model') }
  headers(h: Headers) {
    this.d.host = parseServerTiming(h.get('server-timing')) ?? this.d.host
    const b = h.get('x-whop-build'); if (b && BUILD.test(b)) this.d.build = b
  }
  heard() { this.enter('route'); this.d.firstEvent ??= clock() - this.t0 }
  server(o: unknown) { this.d.server = numbers(o, SERVER) }
  routed() { this.enter('model') }
  words() { if (this.d.firstText === undefined) { this.enter('answer'); this.d.firstText = clock() - this.t0 } }
  painted() { if (this.d.firstText !== undefined) this.d.paint ??= clock() - this.t0 - this.d.firstText }
  stop() { if (this.endedAt !== undefined) return; this.close(); this.stage = null; this.endedAt = clock() }

  /** as it is right now; the stage under way counts up to this moment */
  read(): TurnDiag {
    const n = clock(), end = this.endedAt ?? n
    const stages = { ...this.d.stages }
    if (this.stage) stages[this.stage] = (stages[this.stage] ?? 0) + n - this.from
    const auth = seen.filter((s) => !s.turn && s.start >= this.t0 && s.start <= end)
    const mine = this.sentAt === undefined ? undefined : seen.filter((s) => s.turn && Math.abs(s.start - this.sentAt!) < 100).sort((a, b) => Math.abs(a.start - this.sentAt!) - Math.abs(b.start - this.sentAt!))[0]
    return { ...this.d, stages, ...(auth.length ? { signIn: { calls: auth.length, ms: Math.round(auth.reduce((s, x) => s + x.end - x.start, 0)) } } : {}), ...(mine ? { net: mine.net } : {}) }
  }
}

const clocks = new Map<string, TurnClock>()
export function startClock(request: string, trace: string, startedAt?: number): TurnClock {
  const c = new TurnClock(request, trace, startedAt)
  clocks.delete(request); clocks.set(request, c)
  if (clocks.size > 30) clocks.delete(clocks.keys().next().value!)
  return c
}
export const clockOf = (request?: string): TurnClock | undefined => (request ? clocks.get(request) : undefined)

// ---- the text ----
export interface CardTimes { running: boolean; outcome?: string; ms?: number; startedAt: number; steps: { id: string; status: string; ms?: number; startedAt?: number }[]; diag?: TurnDiag }

const LABEL: Record<Exclude<Stage, 'wait'>, string> = {
  prepare: 'Showing the message, preparing the request', session: 'Waiting for the sign-in token', refused: 'Trip to the server that refused the token',
  renew: 'Renewing the sign-in after that', retry: 'Tries that failed, and the pauses between them', route: 'Server deciding what the message is',
  model: 'AI model (and any data it read) to the first words', answer: 'Rest of the answer arriving',
}
const STATUS: Record<string, string> = { done: 'completed', failed: 'failed', cancelled: 'cancelled', waiting: 'waiting for an answer' }
const ID = { request: /^req_[a-z0-9]{6,40}$/, trace: /^[0-9a-f]{32}$/, build: BUILD, step: /^[a-z]{2,20}$/, status: /^(?:pending|running|done|skipped|error)$/ }
const id = (v: unknown, re: RegExp, none = 'not known') => (typeof v === 'string' && re.test(v) ? v : none)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0)
const row = (label: string, ms: number) => `  ${label.padEnd(54)}${String(ms).padStart(7)} ms`

/** the wait for the server's first word, taken apart as far as the server and the hosting reported on it. Always adds up to `wait` */
function waitRows(wait: number, d: TurnDiag): [string, number][] {
  const ready = num(d.server?.ready), code = num(d.host?.code), render = num(d.host?.render)
  if (!ready && !render && !code) return [["Waiting for the server's first word", wait]]
  let left = wait
  const take = (n: number) => { const v = Math.max(0, Math.min(left, n)); left -= v; return v }
  const rows: [string, number][] = []
  if (code || render) rows.push(['Hosting: loading the server code', take(code)], ['Hosting: starting the server', take(render - code - ready)])
  rows.push(['Server: checking the sign-in and the request', take(ready)])
  return [...rows, [code || render ? 'Network, and what nobody reported' : 'Network and hosting (not reported separately)', left]]
}

export function diagnosticsText(card: CardTimes, now = Date.now()): string {
  const d = clockOf(card.diag?.request)?.read() ?? card.diag
  const shown = num(card.running ? now - card.startedAt : card.ms)
  const rows: [string, number][] = []
  if (d) for (const s of ['prepare', 'session', 'refused', 'renew', 'retry', 'wait', 'route', 'model', 'answer'] as Stage[]) {
    const ms = num(d.stages?.[s])
    if (s === 'wait') { if (ms) rows.push(...waitRows(ms, d)) } else if (ms || s === 'prepare' || s === 'session') rows.push([LABEL[s], ms])
  }
  const sum = rows.reduce((n, r) => n + r[1], 0), total = Math.max(shown, sum)
  const out = ['Genius diagnostics (times and ids only)', `Status: ${card.running ? 'in progress' : (STATUS[card.outcome ?? 'done'] ?? 'completed')}`, `When: ${new Date(num(card.startedAt)).toISOString()}`]
  if (d) out.push(`Request ID: ${id(d.request, ID.request)}`, `Trace ID: ${id(d.trace, ID.trace)}`, `Build ID: ${id(d.build, ID.build, 'not reported by this server')}`, `Times sent: ${num(d.tries)} (retries ${Math.max(0, num(d.tries) - 1)}, token refused ${num(d.refusals)})`)
  out.push('', 'Stages, one after the other')
  for (const r of rows) out.push(row(...r))
  out.push(row(d ? 'Unaccounted' : 'Not measured in stages', total - sum), row('Total', total))
  if (d) {
    out.push('', 'Details (parts of the stages above, not to be added to them)')
    if (d.firstEvent !== undefined) out.push(row('First word from the server after', num(d.firstEvent)))
    if (d.firstText !== undefined) out.push(row('First words of the answer after', num(d.firstText)))
    if (d.paint !== undefined) out.push(row('First words arriving to drawn on screen', num(d.paint)))
    out.push(`  Sign-in service: ${d.signIn ? `${num(d.signIn.calls)} finished request(s), ${num(d.signIn.ms)} ms together` : 'no finished request during this turn'}; browser lock: none is used`)
    if (d.server) out.push(`  Server: sign-in check ${num(d.server.auth)} ms, settings ${num(d.server.config)} ms, reading the request ${num(d.server.parse)} ms, ready after ${num(d.server.ready)} ms, turns served by this instance ${num(d.server.n)}`)
    if (d.host) out.push(`  Hosting: lookup ${num(d.host.lookup)} ms, build ${num(d.host.build)} ms, code ${num(d.host.code)} ms, render ${num(d.host.render)} ms`)
    out.push(d.net ? `  Network: DNS ${num(d.net.dns)} ms, connect ${num(d.net.connect)} ms (TLS ${num(d.net.tls)} ms), first byte ${num(d.net.ttfb)} ms, download ${num(d.net.download)} ms` : '  Network: not reported by the browser (yet)')
  }
  const steps = card.steps.filter((s) => ID.step.test(String(s.id)) && ID.status.test(String(s.status)))
  if (steps.length) out.push('', 'Steps on the card', ...steps.map((s) => `  ${s.id}: ${s.status}${s.status === 'running' && s.startedAt ? `, ${num(now - s.startedAt)} ms so far` : s.ms !== undefined ? `, ${num(s.ms)} ms` : ''}`))
  return out.join('\n')
}
