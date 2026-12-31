/**
 * Where the time of a reply goes, with fixed costs: every model call takes MODEL_MS, every database call DB_MS, so the numbers show how many
 * steps wait for each other and nothing else. The endpoint, prompts, validation and migrations are the real ones. See latency.sh.
 */
const DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`
const MODEL_MS = Number(process.env.MODEL_MS ?? 1000), DB_MS = Number(process.env.DB_MS ?? 60), RUNS = Number(process.env.RUNS ?? 3)
const post = async (base, path, body, headers = {}) => (await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) })).json()
const sql = (q, params) => post(DB, '/test/sql', { sql: q, params })
const { access_token } = await post(DB, '/auth/v1/token')
const auth = { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' }
await post(DB, '/rest/v1/rpc/crm_ensure_personal_workspace', { p_preferred_id: null, p_name: 'Home' }, auth)
const ws = (await sql('select id from workspaces'))[0].id
await sql(`select public.grant_credits((select id from auth.users where email = 'browser@example.com'), 1000, 'admin', 'test', 'latency')`)
await post(DB, '/test/seed', { modules: [{ id: 'deals', name: 'Deals', fields: [{ id: 'title', name: 'title', label: 'Title', type: 'shortText', order: 0 }, { id: 'stage', name: 'stage', label: 'Stage', type: 'dropdown', order: 1, options: [{ id: 'won', label: 'Won' }] }] }], records: Array.from({ length: 40 }, (_, i) => ({ id: `r${i}`, moduleId: 'deals', data: { title: `Deal ${i}`, stage: 'won' } })) })

const CASES = {
  chat: ['hello, how are you?', []],
  question: ['How many deals are won?', []],
  field: ['Add a priority field to deals', [{ op: 'field.add', id: 'a1', moduleId: 'deals', field: { id: 'priority', label: 'Priority', type: 'shortText' } }]],
  fields: ['Add phone and email fields to deals', [{ op: 'field.add', id: 'a1', moduleId: 'deals', field: { id: 'phone', label: 'Phone', type: 'phone' } }, { op: 'field.add', id: 'a2', moduleId: 'deals', field: { id: 'email', label: 'Email', type: 'email' } }]],
  build: ['Create a Won deals view for deals and a dashboard with the number of deals', [
    { op: 'view.create', id: 'a1', view: { id: 'v_won', moduleId: 'deals', name: 'Won deals', type: 'table', filters: [{ fieldId: 'stage', op: 'equals', value: 'won' }] } },
    { op: 'dashboard.create', id: 'a2', dashboard: { id: 'd1', name: 'Deals overview', widgets: [{ id: 'w1', type: 'metric', title: 'Deals', moduleId: 'deals' }] } }]],
}
const only = process.argv.slice(2)
for (const [name, [text, ops]] of Object.entries(CASES)) {
  if (only.length && !only.includes(name)) continue
  const totals = [], closed = []; const median = (xs) => [...xs].sort((a, b) => a - b)[RUNS >> 1]; let last = [], t0 = 0, end = ''
  for (let i = 0; i < RUNS; i++) {
    await post(API, '/test/script', { ops, say: 'There are 40.', delayMs: MODEL_MS, dbDelayMs: DB_MS })
    t0 = Date.now()
    const res = await fetch(`${API}/api/genius/turn`, { method: 'POST', headers: auth, body: JSON.stringify({ surface: 'studio', workspaceId: ws, stream: true, input: { type: 'text', text } }) })
    let out = '', shown = 0
    // the time until the answer is there, which is when the browser shows it; the connection closes later, when the journal is written
    for await (const c of res.body.pipeThrough(new TextDecoderStream())) { out += c; if (!shown && /"t":"(?:done|result|error)"/.test(out)) shown = Date.now() - t0 }
    totals.push(shown); closed.push(Date.now() - t0)
    const ev = JSON.parse(out.trim().split('\n').at(-1)); end = ev.t === 'error' ? `ERROR ${ev.code} ${ev.message}` : (ev.data?.lifecycle ?? ev.t)
    last = await (await fetch(`${API}/test/asked`)).json()
  }
  const model = last.filter((x) => !x.what.startsWith('db:')), db = last.filter((x) => x.what.startsWith('db:') && x.at < t0 + totals.at(-1))
  console.log(`${name}: answer after ${median(totals)} ms (connection closed after ${median(closed)} ms), ${model.length} model calls (${model.map((m) => m.what).join(', ')}), ${db.length} database calls, ends ${end}`)
  if (process.env.TRACE) for (const x of last.sort((a, b) => a.at - b.at)) console.log(`   ${String(x.at - t0).padStart(5)} +${String(x.ms).padStart(4)}  ${x.what}${x.chars ? ` ${x.chars}` : ''}`)
}
