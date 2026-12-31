/**
 * What saved chats cost: time, database calls and size of the prompts, over HTTP against the real endpoint, a scripted model that answers at
 * once and an in-memory Postgres. For comparing versions with each other; it says nothing about the live project.
 *   LATENCY_SCRIPT=tests/live/memory-perf.mjs bash tests/live/latency.sh
 */
import assert from 'node:assert/strict'
const DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`, N = Number(process.env.RUNS ?? 20)
const post = async (base, path, body, headers = {}) => (await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) })).json()
const { access_token } = await post(DB, '/auth/v1/token')
const auth = { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' }
const rpc = async (fn, args) => { const r = await post(DB, `/rest/v1/rpc/${fn}`, args, auth); if (r?.code && r?.message) throw new Error(`${fn}: ${r.message}`); return r }
const sql = (q, params) => post(DB, '/test/sql', { sql: q, params })
const counts = async () => (await fetch(`${DB}/test/calls`)).json()
const pct = (xs) => { const s = [...xs].sort((a, b) => a - b), at = (p) => +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1); return { n: s.length, median: at(0.5), p95: at(0.95), max: at(1) } }
const time = async (name, run) => { const ms = []; for (let i = 0; i < N + 2; i++) { const t = performance.now(); await run(i); if (i > 1) ms.push(performance.now() - t) } console.log(`[perf] ${name}: ${JSON.stringify(pct(ms))} ms`) }

await rpc('crm_ensure_personal_workspace', { p_preferred_id: null, p_name: 'Home' })
const ws = (await sql('select id from workspaces'))[0].id
await sql(`select public.grant_credits((select id from auth.users where email = 'browser@example.com'), 100000, 'admin', 'test', 'perf')`)
await post(DB, '/test/seed', { modules: [{ id: 'leads', name: 'Leads', fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }, { id: 'value', name: 'value', label: 'Deal Value', type: 'currency', currency: 'USD', order: 1 }] }] })
await sql(`insert into crm_records (workspace_id, id, module_id, data) select $1, 'l' || i, 'leads', jsonb_build_object('name', 'Lead ' || i, 'value', i * 1000) from generate_series(1, 200) i`, [ws])
const talk = (c, from, n) => Array.from({ length: n }, (_, i) => ({ base: 0, item: { id: `m_${c}_${from + i}`, kind: i % 2 ? 'assistant' : 'user', text: `Message ${from + i} of chat ${c} about invoice zebra${(from + i) % 97} and the next steps with the customer.` } }))
for (let c = 0; c < 60; c++) await rpc('genius_thread_sync', { p_workspace: ws, p_thread: `th_perf_${String(c).padStart(4, '0')}`, p_items: talk(c, 0, 40), p_removed: [], p_title: `Chat ${c}` })
for (let i = 0; i < 1000; i += 100) await rpc('genius_thread_sync', { p_workspace: ws, p_thread: 'th_perf_long', p_items: talk('long', i, 100), p_removed: [], p_title: 'Long chat' })
console.log(`[perf] stored: ${JSON.stringify((await sql('select (select count(*)::int from genius_threads) as chats, (select count(*)::int from genius_messages) as messages'))[0])}`)

await time('first page (newest chat, 60 messages of 1,000)', () => rpc('genius_thread_open', { p_workspace: ws, p_thread: 'th_perf_long', p_limit: 60 }))
await time('switch to another chat (40 messages)', (i) => rpc('genius_thread_open', { p_workspace: ws, p_thread: `th_perf_${String(i).padStart(4, '0')}`, p_limit: 60 }))
await time('list of chats', () => rpc('genius_threads_list', { p_workspace: ws }))
await time('search in 3,400 messages', (i) => rpc('genius_search', { p_workspace: ws, p_query: `zebra${i}` }))
await time('one message made durable (genius_turn_accept)', (i) => rpc('genius_turn_accept', { p_workspace: ws, p_thread: 'th_perf_ack', p_request: `req_perf_${i}_x`, p_hash: 'a'.repeat(64), p_message: { id: `ack_${i}`, kind: 'user', text: 'hello' }, p_reply_id: `ackr_${i}` }))

/** one message through the endpoint; what it asked of the database and the model */
let seq = 0
async function turn(text, { script = {}, input = {} } = {}) {
  await post(API, '/test/script', { classify: 'CHAT', ops: [], tools: [], say: 'Here they are.', ...script, chat: { text: 'Hello, how can I help you today?', firstMs: 0, wordMs: 0, defer: true } })
  const was = await counts(), t = performance.now(), epoch = Date.now(), k = ++seq
  const res = await fetch(`${API}/api/genius/turn`, { method: 'POST', headers: auth, body: JSON.stringify({ surface: 'studio', workspaceId: ws, stream: true, requestId: `req_turn_${k}_xx`, chat: { threadId: 'th_perf_turn', messageId: `tm_${k}`, replyId: `tr_${k}` }, input: { type: 'text', text, ...input } }) })
  let out = '', words = 0, saved = 0
  for await (const c of res.body.pipeThrough(new TextDecoderStream())) { out += c; if (!words && /"t":"(?:delta|done|result)"/.test(out)) words = performance.now() - t; if (!saved && /"t":"saved"/.test(out)) saved = performance.now() - t }
  const total = performance.now() - t
  await new Promise((r) => setTimeout(r, 60)) // work behind the answer
  const now = await counts(), db = Object.fromEntries(Object.entries(now).map(([f, n]) => [f, n - (was[f] ?? 0)]).filter(([, n]) => n)), asked = await (await fetch(`${API}/test/asked`)).json()
  const events = out.trim().split('\n').map((l) => JSON.parse(l)), end = events.findLast((e) => e.t === 'done' || e.t === 'result' || e.t === 'error')
  return { words, saved, total, db, asked, toModel: asked.length ? asked[0].at - epoch : null, end }
}
const report = (name, rows) => {
  const last = rows.at(-1), n = Object.values(last.db).reduce((a, b) => a + b, 0), model = last.asked.filter((a) => !a.what.startsWith('db:'))
  console.log(`[perf] ${name}: first words ${JSON.stringify(pct(rows.map((r) => r.words)))} ms; ${rows.every((r) => r.toModel !== null) ? `context ready for the model after ${JSON.stringify(pct(rows.map((r) => r.toModel)))} ms; ` : ''}${n} database calls ${JSON.stringify(last.db)}; ${model.length} model calls, prompts ${model.map((m) => `${m.what} ${m.chars} characters, about ${Math.round(m.chars / 4)} tokens`).join('; ') || 'none'}; ends ${last.end?.t}`)
}
const many = async (n, run) => { const rows = []; for (let i = 0; i < n + 2; i++) { const r = await run(i); if (i > 1) rows.push(r) } return rows }
const hello = await many(N, () => turn('hello'))
report('greeting', hello)
// what a greeting may use: storing it and the progress of its own run, and nothing of the memory, the preferences, earlier chats or the workspace
for (const r of hello) for (const f of Object.keys(r.db)) assert.match(f, /^(genius_turn_accept|genius_turn_finish|zedue_exec_(begin|set|get|event))$/, `a greeting used ${f}`)
for (const r of hello) assert.deepEqual(r.asked.map((a) => a.what), ['chat'])
const find = { classify: 'READ', tools: [{ name: 'find_records', args: { query: '', module: 'Leads', where: [{ field: 'Deal Value', op: 'greater', value: 150000 }] } }] }
const found = await many(Math.min(N, 10), () => turn('show leads over 150,000 USD', { script: structuredClone(find) }))
report('question about records', found)
const set = found.at(-1).end?.data?.recordSet
if (set) report('follow-up about the same records (retrieval, no model)', await many(Math.min(N, 10), () => turn('what is their combined value?', { script: { classify: 'READ' }, input: { focus: [set] } })))
else console.log('[perf] follow-up about the same records: this version does not keep them')
