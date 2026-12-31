/**
 * Times and calls per turn for comparing two checkouts with the same fixtures: a scripted model and a database of fixed speed, so the figures
 * show what the app itself adds. The first turn of each kind in a fresh process is "cold" for that kind, the rest are warm.
 *   PERF_OUT=/tmp/new.json MODEL_MS=600 DB_MS=30 RUNS=20 LATENCY_SCRIPT=tests/live/perf.mjs bash tests/live/latency.sh
 */
import { writeFileSync } from 'node:fs'
const DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`
const N = Number(process.env.RUNS ?? 20), MODEL_MS = Number(process.env.MODEL_MS ?? 600), DB_MS = Number(process.env.DB_MS ?? 30)
const post = async (base, path, body, headers = {}) => (await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) })).json()
const sql = (q, params) => post(DB, '/test/sql', { sql: q, params })
const { access_token } = await post(DB, '/auth/v1/token')
const auth = { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' }
await post(DB, '/rest/v1/rpc/crm_ensure_personal_workspace', { p_preferred_id: null, p_name: 'Home' }, auth)
const ws = (await sql('select id from workspaces'))[0].id
await sql(`select public.grant_credits((select id from auth.users where email = 'browser@example.com'), 100000, 'admin', 'test', 'perf')`)
await post(DB, '/test/seed', { modules: [{ id: 'leads', name: 'Leads', fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }, { id: 'value', name: 'value', label: 'Deal Value', type: 'currency', currency: 'USD', order: 1 }] }] })
await sql(`insert into crm_records (workspace_id, id, module_id, data) select $1, 'l' || i, 'leads', jsonb_build_object('name', 'Lead ' || i, 'value', i * 1000) from generate_series(1, 200) i`, [ws])

const find = { name: 'find_records', args: { query: '', module: 'Leads', where: [{ field: 'Deal Value', op: 'greater', value: 190000 }] } }
const CASES = {
  greeting: ['hello', {}],
  count: ['How many leads do I have?', { classify: 'READ', tools: [{ name: 'aggregate_records', args: { module: 'Leads', metric: 'count' } }], say: 'You have 200 leads.' }],
  'records by amount': ['show leads over 190,000 USD', { classify: 'READ', tools: [find] }],
  'follow-up total': ['what is their combined value?', { classify: 'READ' }],
  'add one field': ['Add a priority field to leads', { classify: 'MUTATE', ops: [{ op: 'field.add', id: 'a1', moduleId: 'leads', field: { id: 'priority', name: 'priority', label: 'Priority', type: 'shortText' } }] }],
}
let seq = 0, focus
async function turn(text, script, withFocus) {
  await post(API, '/test/script', { classify: 'CHAT', ops: [], tools: [], say: 'Here they are.', ...structuredClone(script), delayMs: MODEL_MS, dbDelayMs: DB_MS, chat: { text: 'Hello, how can I help you today?', firstMs: 0, wordMs: 0 } })
  const t = performance.now(), k = ++seq, r = {}, at = () => +(performance.now() - t).toFixed(1)
  const res = await fetch(`${API}/api/genius/turn`, { method: 'POST', headers: auth, body: JSON.stringify({ surface: 'studio', workspaceId: ws, stream: true, requestId: `req_perf_${k}_xx`, chat: { threadId: `th_perf_${text.length}`, messageId: `pm_${k}`, replyId: `pr_${k}` }, input: { type: 'text', text, ...(withFocus && focus ? { focus: [focus] } : {}) } }) })
  let out = ''
  for await (const c of res.body.pipeThrough(new TextDecoderStream())) {
    out += c
    if (/"t":"(?:received|activity|route)"/.test(out)) r.activity ??= at()
    if (/"t":"(?:delta|done|result)"/.test(out)) r.text ??= at()
    if (/"t":"(?:done|result|error)"/.test(out)) r.done ??= at()
  }
  await new Promise((x) => setTimeout(x, DB_MS + 80)) // work behind the answer
  const asked = await (await fetch(`${API}/test/asked`)).json(), end = out.trim().split('\n').map((l) => JSON.parse(l)).findLast((e) => ['done', 'result', 'error'].includes(e.t))
  if (end?.data?.recordSet && !withFocus) focus = end.data.recordSet
  return { ...r, model: asked.filter((a) => !a.what.startsWith('db:')).length, db: asked.filter((a) => a.what.startsWith('db:')).length, end: end?.t === 'error' ? `error ${end.code}` : end?.t }
}
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(p * xs.length) - 1)]
const out = { modelMs: MODEL_MS, dbMs: DB_MS, warmRuns: N, cases: {} }
for (const [name, [text, script]] of Object.entries(CASES)) {
  const follow = name === 'follow-up total', cold = await turn(text, script, follow), warm = []
  for (let i = 0; i < N; i++) warm.push(await turn(text, script, follow))
  const of = (k) => ({ median: pct(warm.map((r) => r[k] ?? NaN), 0.5), p95: pct(warm.map((r) => r[k] ?? NaN), 0.95) })
  out.cases[name] = { cold, warm: { activity: of('activity'), text: of('text'), done: of('done'), modelCalls: of('model'), dbCalls: of('db'), ends: [...new Set(warm.map((r) => r.end))] } }
  console.log(name, JSON.stringify(out.cases[name]))
}
if (process.env.PERF_OUT) writeFileSync(process.env.PERF_OUT, `${JSON.stringify(out, null, 1)}\n`)
