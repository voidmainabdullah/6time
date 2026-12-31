/**
 * The REAL Gemini model through the real stream router, turn, tools and SQL, on synthetic rows in an in-memory Postgres (tests/live/eval).
 *   bun tests/live/gemini/run.ts --pass=A [--only=id,id] [--stop-at=26]
 * - 40 provider calls for the whole campaign, counted at the network edge before each one starts: retries and other models count too.
 *   The count is a file (LIVE_DIR, /tmp/live/gemini-p3), so a second run goes on with what is left. `--stop-at` starts no further case past that.
 * - one run at a time (lock), a time limit per case, a result written after every case. A case that was judged is not run again; one that was
 *   blocked (quota, budget, time) is.
 * - only GEMINI_API_KEY is taken from the app's secrets. It stays in this process: not printed, not written, scrubbed from every text saved.
 */
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'

const APP = 'app_SN6eFe5dDLFhDk', OUT = 'docs/live-validation/2026-12-27'
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const env = process.env
env.LIVE_DIR ??= '/tmp/live/gemini-p3'
Object.assign(env, { LIVE_MAX_CALLS: '40', LIVE_BUDGET: 'p3', LIVE_MAX_TOKENS: '600000', LIVE_RPM: '1000', LIVE_MAX_429: '10', EXECUTION_SIGNING_SECRET: 'live-eval-signing-secret-0123456789abcdef' })
for (const k of Object.keys(env)) if (/SUPABASE|RESEND|WHOP|GOOGLE|META_/.test(k)) delete env[k]
mkdirSync(env.LIVE_DIR!, { recursive: true }); mkdirSync(OUT, { recursive: true })

const LOCK = `${env.LIVE_DIR}/lock`
if (existsSync(LOCK) && !existsSync(`/proc/${readFileSync(LOCK, 'utf8')}`)) unlinkSync(LOCK) // left by a run that was killed
try { const fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd) } catch { console.error('another run is active'); process.exit(3) }
process.on('exit', () => { try { unlinkSync(LOCK) } catch { /* gone */ } })
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => process.exit(130))

let key = ''
try { key = (JSON.parse(execFileSync('whop', ['apps', 'secrets', 'list', '--app', APP, '--format', 'json'], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 24 }).toString()) as { secrets: Record<string, string> }).secrets.GEMINI_API_KEY ?? '' } catch { /* the reason may quote values */ }
if (!key) { console.error('GEMINI_API_KEY could not be read'); process.exit(2) }
env.GEMINI_API_KEY = key
const scrub = (s: string) => s.split(key).join('[secret]').replace(/AIza[\w-]{20,}/g, '[secret]')

const { installMeter, setLabel, rows, budgetUsed, quotaStop, CAP } = await import('../meter')
const { createTestDb } = await import('../../sql/harness')
const { openEval } = await import('../eval/runner')
const { CASES } = await import('./cases')
const { readConfig } = await import('#/server/env')
installMeter()

type Verdict = 'passed' | 'wrong' | 'app-error' | 'quota' | 'budget' | 'timeout'
interface Saved { id: string; pass: string; dim: string; lang: string; verdict: Verdict; problems: string[]; calls: { model: string; status: number; ms: number; ttfb: number; in: number; cached: number; out: number; thought: number }[]; turns: object[]; at: string; commit: string }
const FILE = `${OUT}/gemini-cases.json`
const saved: Saved[] = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : []
const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD']).toString().trim()
const { apiKey: _k, ...ai } = readConfig().ai
const settle = () => new Promise((r) => setTimeout(r, 150))
let from = 0
const db = await createTestDb()
/** the free tier takes 5 requests a minute for the default model: a turn starts when no more than 2 are in the last minute */
const pace = async () => { while (rows.filter((r) => r.model === ai.model && Date.parse(r.at) > Date.now() - 61_000).length > 2) await new Promise((r) => setTimeout(r, 1000)) }
const evaluation = openEval(db, { pace, ai: { ...ai, apiKey: key }, asked: async () => { await settle(); const list = rows.slice(from).map((r) => r.model); from = rows.length; return list } })

const only = arg('only')?.split(','), pass = arg('pass'), stopAt = Number(arg('stop-at') ?? CAP.calls), LIMIT_MS = 300_000 // the waits between turns included; one turn has the app's own limits
console.log(`model ${ai.model}; used so far ${budgetUsed()}/${CAP.calls}`)
for (const c of CASES) {
  if ((pass && c.pass !== pass) || (only && !only.includes(c.id))) continue
  if (saved.some((s) => s.id === c.id && ['passed', 'wrong', 'app-error'].includes(s.verdict) && !only)) continue
  if (budgetUsed() >= stopAt || quotaStop()) { console.log(`not started: ${c.id} (${quotaStop() ? 'quota' : 'budget'})`); continue }
  const first = rows.length
  setLabel(c.id); from = first
  let result: Awaited<ReturnType<typeof evaluation.run>> | undefined, crash = '', late = false
  try { result = await Promise.race([evaluation.run(c), new Promise<undefined>((r) => setTimeout(() => { late = true; r(undefined) }, LIMIT_MS))]) } catch (e) { crash = scrub(String(e)).slice(0, 300) }
  await settle()
  const calls = rows.slice(first), errors = (result?.seen ?? []).filter((s) => s.error)
  const quota = calls.length > 0 && errors.some((s) => /ai_busy|ai_provider_error|ai_unavailable/.test(s.error!)) && calls.at(-1)!.status !== 200
  const verdict: Verdict = late ? 'timeout' : result && !result.problems.length ? 'passed' : budgetUsed() >= CAP.calls && (errors.length || crash) ? 'budget' : quota ? 'quota' : crash || errors.length ? 'app-error' : 'wrong'
  saved.push({ id: c.id, pass: c.pass, dim: c.dim, lang: c.lang, verdict, problems: [...(result?.problems ?? []), ...(crash ? [crash] : [])].map((p) => scrub(p).slice(0, 400)), calls: calls.map((r) => ({ model: r.model, status: r.status, ms: r.ms, ttfb: r.ttfb, in: r.in, cached: r.cached, out: r.out, thought: r.thought })), turns: (result?.seen ?? []).map((s) => { const say = c.steps[s.step]; return { said: 'say' in say ? say.say : '', route: s.route, models: s.models, crmReads: s.db, firstTextMs: s.textMs, ms: s.ms, ...(s.error ? { error: s.error } : {}), answer: scrub(s.text).slice(0, 700) } }), at: new Date().toISOString(), commit })
  writeFileSync(FILE, `${JSON.stringify(saved, null, 1)}\n`)
  console.log(`${verdict.padEnd(9)} ${c.id}  ${calls.length} calls (${budgetUsed()}/${CAP.calls} used)${verdict === 'passed' ? '' : `\n   ${scrub((result?.problems ?? [crash]).join('\n   '))}\n${(result?.seen ?? []).map((s) => `   > ${scrub(s.text).slice(0, 500).replaceAll('\n', ' / ')}`).join('\n')}`}`)
}
await db.close()
process.exit(0)
