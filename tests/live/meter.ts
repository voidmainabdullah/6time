import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'

/**
 * Counts every real Gemini request of a live run, across processes, and refuses the next one once the budget is spent. The key travels in a
 * header and is never recorded. Bodies are kept outside the repository (/tmp) so a wrong answer can be read back.
 */
export const DIR = process.env.LIVE_DIR ?? '/tmp/live'
const LOG = `${DIR}/usage.jsonl`
export const CAP = { calls: Number(process.env.LIVE_MAX_CALLS ?? 400), tokens: Number(process.env.LIVE_MAX_TOKENS ?? 3_000_000) }
/** at most this many requests start in one minute */
const RPM = Number(process.env.LIVE_RPM ?? 40)
export interface MeterRow { label: string; model: string; op: string; status: number; waited: number; ttfb: number; ms: number; in: number; cached: number; out: number; thought: number; at: string; body?: string }

mkdirSync(`${DIR}/bodies`, { recursive: true })
export const rows: MeterRow[] = existsSync(LOG) ? readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
export const spent = (xs = rows) => ({ calls: xs.length, tokens: xs.reduce((s, r) => s + r.in + r.out + r.thought, 0) })
/**
 * The budget is one file per campaign (LIVE_BUDGET), one byte per call. A call first adds its byte and then looks at the size, so processes
 * that run at the same time, or one after another, can never pass the limit together. A daily quota answer closes the file for good.
 */
const BUDGET = `${DIR}/budget-${(process.env.LIVE_BUDGET ?? 'default').replace(/[^\w-]/g, '_')}`
export function reserve(file = BUDGET, cap = CAP.calls): boolean {
  if (existsSync(`${file}.stopped`)) return false
  appendFileSync(file, 'x')
  return statSync(file).size <= cap
}
export const budgetUsed = (file = BUDGET) => (existsSync(file) ? Math.min(statSync(file).size, CAP.calls) : 0)
export const quotaStop = (file = BUDGET) => existsSync(`${file}.stopped`)
let limited = 0
/** LIVE_MAX_429: how many quota answers a campaign takes, daily ones included, so the app may still go on to its next model. Unset: the first daily one or the fourth ends it */
const MAX_429 = Number(process.env.LIVE_MAX_429 ?? 0)
export function sawLimit(text: string, file = BUDGET) { if (MAX_429 ? ++limited >= MAX_429 : /per ?day|daily/i.test(text) || ++limited >= 4) writeFileSync(`${file}.stopped`, new Date().toISOString()) }
let label = 'untitled'
export const setLabel = (l: string) => { label = l }
const starts: number[] = []
let open = 0

export function installMeter() {
  const real = globalThis.fetch as typeof fetch & { __metered?: boolean }
  if (real.__metered) return
  const metered = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.includes('generativelanguage.googleapis.com')) return real(input, init)
    const s = spent()
    if (s.tokens >= CAP.tokens || !reserve()) return new Response(JSON.stringify({ error: { message: 'live test budget spent' } }), { status: 403 })
    open++
    const mine = label
    const t0 = Date.now()
    for (;;) {
      while (starts.length && starts[0] < Date.now() - 60_000) starts.shift()
      if (starts.length < RPM) break
      await new Promise((r) => setTimeout(r, 500))
    }
    starts.push(Date.now())
    const waited = Date.now() - t0
    const t1 = Date.now()
    const m = /models\/([^:/?]+):?(\w+)?/.exec(url)
    const row: MeterRow = { label: mine, model: m?.[1] ?? '?', op: m?.[2] ?? '?', status: 0, waited, ttfb: 0, ms: 0, in: 0, cached: 0, out: 0, thought: 0, at: new Date().toISOString() }
    const done = (text: string) => {
      row.ms = Date.now() - t1
      if (row.status === 429) sawLimit(text)
      for (const p of text.trimStart().startsWith('data:') ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)) : [text]) {
        try { const u = (JSON.parse(p) as { usageMetadata?: Record<string, number> }).usageMetadata; if (u) Object.assign(row, { in: u.promptTokenCount ?? row.in, cached: u.cachedContentTokenCount ?? row.cached, out: u.candidatesTokenCount ?? row.out, thought: u.thoughtsTokenCount ?? row.thought }) } catch { /* not a JSON chunk */ }
      }
      row.body = `${rows.length}`.padStart(4, '0')
      writeFileSync(`${DIR}/bodies/${row.body}.json`, JSON.stringify({ label: mine, model: row.model, status: row.status, request: typeof init?.body === 'string' ? JSON.parse(init.body) : null, response: text }))
      rows.push(row); open--
      appendFileSync(LOG, `${JSON.stringify(row)}\n`)
    }
    try {
      const res = await real(input, init)
      row.status = res.status; row.ttfb = Date.now() - t1
      if (!res.body) { done(''); return res }
      const [a, b] = res.body.tee()
      void new Response(b).text().then(done, () => done(''))
      return new Response(a, { status: res.status, headers: res.headers })
    } catch (e) { done(''); throw e }
  }) as typeof real
  metered.__metered = true
  globalThis.fetch = metered
}
