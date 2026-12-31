/**
 * Schedules, agents, webhooks and outside tools through the two real endpoints (/api/genius/turn and /api/queue-drain), on the real
 * migrations, with a tool server and a model inside the process. Nothing leaves this machine. Run: bash tests/live/wiring.sh
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
const DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`
const call = async (base, path, body, headers = {}) => { const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) }); return { status: r.status, body: await r.json().catch(() => null) } }
const sql = async (q, params) => { const r = (await call(DB, '/test/sql', { sql: q, params })).body; if (!Array.isArray(r)) throw new Error(`sql: ${JSON.stringify(r).slice(0, 200)}`); return r }
const auth = { authorization: `Bearer ${(await call(DB, '/auth/v1/token')).body.access_token}` }
await call(DB, '/rest/v1/rpc/crm_ensure_personal_workspace', { p_preferred_id: null, p_name: 'Home' }, auth)
const ws = (await sql('select id from workspaces'))[0].id
const owner = (await sql(`select id from auth.users where email = 'browser@example.com'`))[0].id
await sql(`select public.grant_credits($1, 1000, 'admin', 'test', 'wiring')`, [owner])
await call(DB, '/test/seed', { modules: [{ id: 'deals', name: 'Deals', fields: [{ id: 'title', name: 'title', label: 'Title', type: 'shortText', order: 0 }] }], records: [{ id: 'r1', moduleId: 'deals', data: { title: 'One' } }] })
await sql(`insert into genius_intake_sources (id, workspace_id, owner_user_id, secret_hash, label) values ('hook', $1, $2, $3, 'Hook')`, [ws, owner, createHash('sha256').update('hook-secret').digest('hex')])

const cap = (capability, args = {}, surface = 'studio') => ({ surface, workspaceId: ws, input: { type: 'capability', capability, args } })
const turn = (capability, args, surface) => call(API, '/api/genius/turn', cap(capability, args, surface), auth)
const drain = (secret = 'synthetic-cron') => call(API, '/api/queue-drain', {}, { authorization: `Bearer ${secret}` })
const hook = (id, body, secret = 'hook-secret') => call(API, '/api/genius/turn', body, { 'x-genius-source': 'hook', 'x-delivery-id': id, authorization: `Bearer ${secret}` })
const events = () => sql('select delivery_id, status from genius_intake_events order by delivery_id')
const READ = cap('crm.tool', { call: { name: 'list_modules', arguments: {} } }, 'automation')
const WRITE = cap('crm.tool', { call: { name: 'create_record', arguments: { module: 'Deals', values: { title: 'Sneaked in' } } } }, 'automation')
const count = async () => Number((await sql(`select count(*)::int as n from crm_records where deleted_at is null`))[0].n)

// the payment queue needs a Postgres extension that is not here: first it is missing (a broken queue), later an empty stand-in
const emptyQueue = () => sql(`create function public.zedue_dequeue(p_vt integer, p_qty integer) returns jsonb language sql as $f$ select '[]'::jsonb $f$`)
let bad = 0
const check = async (name, f) => { try { await f(); console.log(`ok    ${name}`) } catch (e) { bad++; console.log(`FAIL  ${name}: ${String(e.message).slice(0, 700)}`) } }

await check('the scheduler refuses a wrong secret', async () => assert.equal((await drain('nope')).status, 401))
await check('a schedule that is due runs in the same pass, once, and not again before its time', async () => {
  const made = await turn('schedule.create', { id: 'every-min', sourceId: 'hook', intervalSeconds: 60, payload: READ })
  assert.equal(made.body.ok, true, JSON.stringify(made.body))
  await sql(`update genius_schedules set next_run_at = now() - interval '5 seconds'`)
  assert.equal((await drain()).status, 500)
  assert.deepEqual((await events()).map((e) => e.status), ['done'], 'a broken payment queue stopped the schedules')
  await emptyQueue(); await sql(`delete from genius_intake_events`)
  await sql(`update genius_schedules set next_run_at = now() - interval '5 seconds'`)
  const d = await drain()
  assert.equal(d.body.recovery?.schedules?.queued, 1, JSON.stringify(d.body)); assert.equal(d.body.intake?.done, 1, JSON.stringify(d.body))
  assert.equal((await drain()).body.recovery.schedules.queued, 0)
  assert.deepEqual((await events()).map((e) => e.status), ['done'])
})
await check('two passes at the same time run a due schedule once', async () => {
  // another time than the one before: one due time is one run, however often it is claimed
  await sql(`update genius_schedules set next_run_at = now() - interval '65 seconds'`)
  const both = await Promise.all([drain(), drain()])
  assert.equal(both.reduce((n, d) => n + (d.body.recovery?.schedules?.queued ?? 0), 0), 1)
  assert.equal((await events()).filter((e) => e.status === 'done').length, 2)
})
await check('a schedule that is switched off stays off', async () => {
  assert.equal((await turn('schedule.enable', { id: 'every-min', enabled: false })).body.ok, true)
  await sql(`update genius_schedules set next_run_at = now() - interval '5 seconds'`)
  assert.equal((await drain()).body.recovery.schedules.queued, 0)
})
await check('a webhook: right secret once, wrong secret never, the same delivery not twice', async () => {
  assert.equal((await hook('d1', READ, 'wrong')).status, 401)
  assert.equal((await hook('d1', READ)).body.status, 'done')
  assert.equal((await hook('d1', READ)).body.duplicate, true)
})
await check('a webhook and an agent can never write', async () => {
  const before = await count()
  assert.notEqual((await hook('d2', WRITE)).body.status, 'done')
  assert.equal((await turn('agent.create', { id: 'reader', name: 'Reader', role: 'Reads', allow: ['crm.tool'] })).body.ok, true)
  await turn('agent.send', { agentId: 'reader', payload: WRITE, key: 'w1' })
  await drain()
  assert.equal(await count(), before)
})
await check('an agent does its task on the next pass, once, and it is in its history', async () => {
  assert.equal((await turn('agent.create', { id: 'scout', name: 'Scout', role: 'Reads', allow: ['crm.tool'] })).body.ok, true)
  assert.equal((await turn('agent.send', { agentId: 'scout', payload: READ, key: 't1' })).body.queued, true)
  // the same message again answers with the first answer; it is not put in the inbox twice
  assert.equal((await turn('agent.send', { agentId: 'scout', payload: READ, key: 't1' })).body.turn.replayed, true)
  assert.equal((await sql(`select count(*)::int as n from genius_agent_messages where agent_id = 'scout'`))[0].n, 1)
  await drain(); await drain()
  const s = (await turn('agent.status', { agentId: 'scout' })).body
  assert.deepEqual([s.counts.queued, s.counts.runsLastHour, s.counts.failuresLastHour], [0, 1, 0], JSON.stringify(s))
})
await check('outside tools are listed; one that reads runs, a failing one says why', async () => {
  assert.deepEqual((await turn('mcp.tools', {})).body.tools?.map((t) => t.name), ['find', 'publish', 'broken'])
  const r = (await turn('mcp.call', { server: 'tools', tool: 'find', arguments: {} })).body
  assert.match(JSON.stringify(r), /did find/)
  assert.match(JSON.stringify((await turn('mcp.call', { server: 'tools', tool: 'broken', arguments: {} })).body), /out of order/)
})
await check('an outside tool that changes something waits for the person, then runs exactly once', async () => {
  const mcp = async () => (await (await fetch(`${API}/test/mcp`)).json()).filter((x) => x.startsWith('publish'))
  const args = { server: 'tools', tool: 'publish', arguments: { title: 'Hello' } }
  const first = (await turn('mcp.call', args)).body
  const token = first.approval?.token
  assert.deepEqual(await mcp(), []); assert.ok(token, JSON.stringify(first).slice(0, 500))
  assert.notEqual((await turn('mcp.call', { ...args, arguments: { title: 'Other' }, confirmation: token })).body.ok, true)
  assert.equal((await turn('mcp.call', { ...args, confirmation: token })).body.ok, true)
  await turn('mcp.call', { ...args, confirmation: token })
  assert.deepEqual(await mcp(), ['publish:{"title":"Hello"}'])
})
console.log(bad ? `\n${bad} failed` : '\nall passed')
process.exit(bad ? 1 : 0)
