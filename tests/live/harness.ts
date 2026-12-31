import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

/**
 * LIVE Gemini harness. These tests call the real model with the deployment's own key (read from a private file, never printed, never
 * written to a report) and are skipped unless LIVE_GEMINI=1. Every request to the Gemini API is recorded (model, latency, tokens) and
 * paced to stay inside the free-tier request rate. Everything else in tests/ uses scripted models and is labelled as such.
 */
export const LIVE = process.env.LIVE_GEMINI === '1'
export const KEYFILE = process.env.LIVE_KEYFILE ?? '/tmp/live/key'
export const MODEL = process.env.LIVE_MODEL ?? 'gemini-3-flash-preview'
export const apiKey = () => readFileSync(KEYFILE, 'utf8').trim()
export const TRACE = '/tmp/live/trace.jsonl'
export interface GeminiCall { label: string; model: string; ms: number; status: number; inTokens: number; outTokens: number; thoughtTokens: number; at: string }
export const calls: GeminiCall[] = []
let label = 'untitled'
export const setLabel = (l: string) => { label = l }
let last = 0
const MIN_GAP_MS = Number(process.env.LIVE_GAP_MS ?? 4500)

export function installTracer() {
  const real = globalThis.fetch
  if ((real as { __live?: boolean }).__live) return
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.includes('generativelanguage.googleapis.com')) return real(input, init)
    const wait = last + MIN_GAP_MS - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    last = Date.now()
    const t0 = Date.now()
    const res = await real(input, init)
    let inT = 0, outT = 0, thT = 0
    try {
      const text = await res.clone().text()
      const parts = text.trimStart().startsWith('data:') ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()) : [text]
      let m: Record<string, number> | undefined
      for (const part of parts) { try { const j = JSON.parse(part) as { usageMetadata?: Record<string, number> }; if (j.usageMetadata) m = j.usageMetadata } catch { /* not JSON */ } }
      if (m) { inT = m.promptTokenCount ?? 0; outT = m.candidatesTokenCount ?? 0; thT = m.thoughtsTokenCount ?? 0 }
    } catch { /* usage is best effort */ }
    const model = /models\/([^:/?]+)/.exec(url)?.[1] ?? '?'
    const c: GeminiCall = { label, model, ms: Date.now() - t0, status: res.status, inTokens: inT, outTokens: outT, thoughtTokens: thT, at: new Date().toISOString() }
    calls.push(c)
    appendFileSync(TRACE, JSON.stringify(c) + '\n')
    return res
  }) as typeof fetch & { __live?: boolean }
  wrapped.__live = true
  globalThis.fetch = wrapped
}

export const ai = () => ({ apiKey: apiKey(), model: MODEL })
export const usageSince = (n: number) => { const xs = calls.slice(n); return { calls: xs.length, ms: xs.reduce((s, c) => s + c.ms, 0), inTokens: xs.reduce((s, c) => s + c.inTokens, 0), outTokens: xs.reduce((s, c) => s + c.outTokens, 0), thoughtTokens: xs.reduce((s, c) => s + c.thoughtTokens, 0), models: [...new Set(xs.map((c) => c.model))] } }
export const REPORT = '/tmp/live/report.json'
export const record = (id: string, data: unknown) => {
  // test files run in separate processes: merge into the shared report instead of overwriting it
  const all: Record<string, unknown> = existsSync(REPORT) ? JSON.parse(readFileSync(REPORT, 'utf8') || '{}') : {}
  all[id] = data
  writeFileSync(REPORT, JSON.stringify(all, null, 2))
}
