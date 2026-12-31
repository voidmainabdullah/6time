/**
 * Does what happens in the browser reach the real database? Every check writes through the app's screens (or an approved Genius plan) and
 * reads the row back with a new sign-in that shares nothing with the browser and goes straight to the project, not through the app.
 * Run by run.sh; writes only into workspaces created here, removes them at the end.
 */
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { online, ready, signIn } from '../../browser/ready.mjs'
import { readFileSync, readdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')

const e = process.env, RUN = e.LIVE_RUN, GUARD = e.E2E_GUARD, APP = `http://127.0.0.1:${e.E2E_APP_PORT}`, API = `http://127.0.0.1:${e.E2E_API_PORT}`
const REAL = !e.E2E_FAKE_MODEL
const who = { email: e.LIVE_TEST_EMAIL, password: e.TEST_SUPABASE_PASSWORD.trim() }
const opts = { auth: { persistSession: false, autoRefreshToken: false } }
const A = `zz_${RUN}_a`, B = `zz_${RUN}_b`
const mine = new Set()

let passed = 0, failed = 0
const step = async (name, run) => { try { const said = await run(); passed++; console.log(`ok    ${name}${said ? `: ${said}` : ''}`) } catch (x) { failed++; console.log(`FAIL  ${name}\n      ${String(x.message ?? x).split('\n').slice(0, 5).join('\n      ')}`) } }
const until = async (what, get, ok, ms = 30_000) => { let v; for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 400))) { v = await get(); if (ok(v)) return v } throw new Error(`${what}: still ${JSON.stringify(v)?.slice(0, 300)}`) }

/** a new session straight to the project; it can only read, and only our workspaces */
const READS = ['crm_get_record', 'crm_records_query', 'crm_get_module', 'crm_record_history']
async function freshReader() {
  const db = createClient(e.SUPABASE_URL.trim(), e.SUPABASE_ANON_KEY.trim(), opts)
  const { error } = await db.auth.signInWithPassword(who)
  if (error) throw new Error(`sign-in: ${error.status} ${error.code}`)
  return async (fn, args) => {
    if (!READS.includes(fn) || !mine.has(args.p_workspace)) throw new Error('reader: refused')
    const r = await db.rpc(fn, args)
    return r.error ? { refused: `${r.error.code} ${r.error.message}` } : r.data
  }
}
const row = async (read, id, ws = A) => { const r = await read('crm_get_record', { p_workspace: ws, p_id: id }); if (r?.refused && ws === A) throw new Error(`read-back refused: ${r.refused}`); return r && !r.refused ? r : null }
const all = async (read, ws = A) => (await read('crm_records_query', { p_workspace: ws, p_module: 'customers', p_query: { limit: 200 } })).records ?? []

// ---- the workspaces of this run, made through the guard -------------------------------------------------------------------------
const maker = createClient(GUARD, e.SUPABASE_ANON_KEY.trim(), opts)
{ const { error } = await maker.auth.signInWithPassword(who); if (error) { console.log(`sign-in failed: ${error.status} ${error.code}`); process.exit(1) } }
const call = async (fn, args = {}) => { const r = await maker.rpc(fn, args); if (r.error) throw new Error(`${fn}: ${r.error.code} ${r.error.message}`); return r.data }
await call('crm_list_workspaces')
for (const [id, what] of [[A, 'persistence'], [B, 'isolation']]) { await call('crm_workspace_create', { p_id: id, p_name: `ZZ Test ${what} ${RUN}` }); mine.add(id) }
const f = (id, label, order) => ({ id, name: id, label, type: 'shortText', order })
for (const ws of mine) await call('crm_module_upsert', { p_workspace: ws, p_module: { id: 'customers', name: 'Customers', fields: [f('name', 'Name', 0), f('city', 'City', 1), f('phone', 'Phone', 2)] }, p_expected_version: null })
console.log(`workspaces ${[...mine].join(', ')}`)

// ---- browsers ---------------------------------------------------------------------------------------------------------------------
const browser = await chromium.launch()
async function device() {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } })
  await ctx.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
  // these run work of the whole project (queue, outbox, reminders): never from here
  await ctx.route(/\/api\/(crm-outbox|queue-drain|booking|webhooks|crm-send|crm-payment|billing|owner|meetings|scheduling|integrations|crm-migrate)/, (r) => r.abort())
  await ctx.route('**/api/genius/turn', async (r) => { const h = { ...r.request().headers() }; delete h.host; return r.continue({ url: `${API}/api/genius/turn`, headers: h }) })
  await ctx.route('**/api/crm', (r) => { const b = r.request().postDataJSON(); return b.op === 'workspaces.list' || mine.has(b.workspaceId) ? r.fallback() : r.abort() })
  const page = await ctx.newPage(); page.setDefaultTimeout(20_000)
  await signIn(page, APP, who); await ready(page)
  return { ctx, page }
}
const inPage = (p, id) => p.evaluate(async (i) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); const r = useRecordStore.getState().records.find((x) => x.id === i); return r && !r.deletedAt ? r.data : null }, id)
const byName = (p, name) => p.evaluate(async (n) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); return useRecordStore.getState().records.find((x) => x.data.name === n && !x.deletedAt)?.id ?? null }, name)
const selected = (p) => p.evaluate(async () => { const { useWorkspaceStore } = await import('/src/stores/workspaceStore.ts'); const s = useWorkspaceStore.getState(); return { current: s.currentId, all: s.workspaces.map((w) => w.id) } })
const state = (p) => p.evaluate(async () => { const { useSyncStore } = await import('/src/crm/sync/engine.ts'); const s = useSyncStore.getState(); return { mode: s.mode, pending: s.pending, realtime: s.realtime, conflicts: s.conflicts.map((c) => c.key), rejected: s.rejected.map((r) => r.message) } })
/** before every write: the screen is in a workspace of this run and knows no other */
const safe = async (p) => { const s = await selected(p); if (!mine.has(s.current) || s.all.some((w) => !mine.has(w))) throw new Error(`the selected workspace is not a test workspace: stopped (${JSON.stringify(s)})`) }
const go = async (p, path) => { await p.goto(`${APP}${path}`, { waitUntil: 'load' }); await online(p) }
const show = (p, id) => p.evaluate(async (i) => { const { useUiStore } = await import('/src/stores/uiStore.ts'); useUiStore.getState().showRecord('customers', i) }, id)
const box = (p, label) => p.locator('form').last().locator('div', { has: p.locator('label', { hasText: new RegExp(`^${label}`) }) }).locator('input').last()
async function fill(p, values) { const form = p.locator('form').last(); await form.waitFor(); const inputs = form.locator('input'); const order = ['name', 'city', 'phone']; for (const [k, v] of Object.entries(values)) await inputs.nth(order.indexOf(k)).fill(v) }
async function editOnScreen(p, id, values) {
  await safe(p); await show(p, id)
  await p.getByRole('button', { name: 'Edit record' }).click()
  await fill(p, values)
  await p.getByRole('button', { name: 'Save changes' }).click()
  await p.getByRole('button', { name: 'Edit record' }).waitFor()
  await p.keyboard.press('Escape')
}

let one = await device()
const two = {}
let read = await freshReader()
let id = '', aiId = ''
const tag = (s) => `ZZ ${s} ${RUN}`

await step('the browser opens in a workspace of this run and sees no other', async () => { await safe(one.page); return JSON.stringify(await state(one.page)) })

await step('manual create (New record form) is in the database', async () => {
  await go(one.page, '/m/customers'); await safe(one.page)
  await one.page.evaluate(async () => { const { useUiStore } = await import('/src/stores/uiStore.ts'); useUiStore.getState().startNewRecord('customers') })
  await fill(one.page, { name: tag('Manual'), city: 'Lahore', phone: '111' })
  await one.page.locator('form').last().getByRole('button', { name: 'Create', exact: true }).click()
  id = await until('on the page', () => byName(one.page, tag('Manual')), Boolean)
  const r = await until('database', () => row(read, id), Boolean)
  assert.deepEqual([r.data.name, r.data.city, r.data.phone], [tag('Manual'), 'Lahore', '111'])
  return `version ${r.version}, city ${r.data.city}`
})
await step('manual edit (record form) is in the database', async () => {
  await editOnScreen(one.page, id, { city: 'Multan' })
  const r = await until('database', () => row(read, id), (x) => x?.data.city === 'Multan')
  return `version ${r.version}, city ${r.data.city}`
})

// ---- Genius ------------------------------------------------------------------------------------------------------------------------
const post = async (path, body) => (await fetch(`${API}${path}`, { method: 'POST', body: JSON.stringify(body) })).json()
const cards = (p) => p.evaluate(async () => { const { useStudioStore } = await import('/src/stores/studioStore.ts'); const s = Object.values(useStudioStore.getState().sessions).sort((a, b) => (b.chat?.length ?? 0) - (a.chat?.length ?? 0))[0]; return (s?.chat ?? []).slice(-4).map((c) => ({ kind: c.kind, state: c.lifecycle ?? c.state, text: String(c.response ?? c.text ?? c.message ?? '').slice(0, 260), errors: c.actions?.map((a) => a.error).filter(Boolean) })) })
async function genius(p, message, ops, full) {
  await go(p, '/genius'); await ready(p); await safe(p)
  if (!REAL) await post('/test/script', { ops })
  if (full) await p.getByRole('switch', { name: /full access/i }).first().click()
  await p.locator('textarea').last().fill(message); await p.keyboard.press('Enter')
  const button = p.locator('[data-testid=server-run-approve]:visible, [data-testid=approval-approve]:visible').last()
  await button.waitFor({ timeout: 90_000 }).catch(async () => { throw new Error(`no plan to approve: ${JSON.stringify(await cards(p))}`) })
  return { apply: async () => { await safe(p); await button.click() } }
}
await step('AI create: nothing is saved before Approve, the record is in the database after it', async () => {
  const run = await genius(one.page, REAL ? `Add a customer named ${tag('AI')} from Karachi` : `Add ${tag('AI')} as a row in the customers table`, [{ id: 's1', op: 'records.create', moduleId: 'customers', records: [{ id: `ai_${RUN}`, values: { name: tag('AI'), city: 'Karachi', phone: '222' } }] }])
  assert.ok(!(await all(read)).some((r) => r.data.name === tag('AI')), 'saved before approval')
  await run.apply()
  const r = await until('database', async () => (await all(read)).find((x) => x.data.name === tag('AI')), Boolean, 60_000).catch(async (x) => { throw new Error(`${x.message} ${JSON.stringify(await cards(one.page))}`) })
  aiId = r.id
  await until('shown without a refresh', () => inPage(one.page, aiId), (d) => d?.city === 'Karachi')
  return `version ${r.version}, city ${r.data.city}`
})
await step('AI sees a record committed a moment ago, and changes exactly that one', async () => {
  await editOnScreen(one.page, id, { city: 'Sialkot' })
  await until('database', () => row(read, id), (x) => x?.data.city === 'Sialkot')
  const run = await genius(one.page, 'Set the phone of all customers in Sialkot to 999', [{ id: 's2', op: 'records.bulk', moduleId: 'customers', where: [{ field: 'city', op: 'equals', value: 'Sialkot' }], action: 'update', set: { phone: '999' } }], true)
  await run.apply()
  const r = await until('database', () => row(read, id), (x) => x?.data.phone === '999', 60_000).catch(async (x) => { throw new Error(`${x.message} ${JSON.stringify(await cards(one.page))}`) })
  assert.notEqual((await row(read, aiId))?.data.phone, '999')
  await until('shown', () => inPage(one.page, id), (d) => d?.phone === '999')
  return `phone ${r.data.phone}, version ${r.version}; the other record is unchanged`
})
if (REAL) await step('real Gemini: a question straight after a save counts the new record', async () => {
  await go(one.page, '/m/customers'); await safe(one.page)
  await one.page.evaluate(async (n) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); useRecordStore.getState().create('customers', { name: n, city: 'Quetta' }) }, tag('Fresh'))
  await until('database', async () => (await all(read)).length, (n) => n === 3)
  await go(one.page, '/genius'); await ready(one.page)
  await one.page.locator('textarea').last().fill('Which customers are in Quetta?'); await one.page.keyboard.press('Enter')
  const said = await until('answer', () => cards(one.page), (c) => c.some((x) => x.kind === 'assistant' && x.text.includes(tag('Fresh'))), 90_000)
  return said.at(-1).text.slice(0, 120)
})

// ---- sessions and devices ------------------------------------------------------------------------------------------------------------
await step('refresh: both records are there again', async () => {
  await go(one.page, '/m/customers')
  assert.equal((await inPage(one.page, id))?.phone, '999'); assert.equal((await inPage(one.page, aiId))?.city, 'Karachi')
})
await step('sign out and in again: the same records', async () => {
  await safe(one.page)
  await one.page.evaluate(async () => { const { signOut } = await import('/src/genius/auth/authStore.ts'); void signOut() })
  await one.page.waitForURL('**/login**')
  assert.equal(await one.page.evaluate(() => Object.keys(localStorage).some((k) => /^sb-.*auth-token$/.test(k))), false, 'session left behind')
  // the same browser and storage, in a new tab: a tab that was signed out under the test can stop finishing its navigations
  const old = one.page
  one.page = await one.ctx.newPage(); one.page.setDefaultTimeout(20_000)
  await old.close()
  const trail = []
  one.page.on("framenavigated", (f) => { if (f === one.page.mainFrame()) trail.push(new URL(f.url()).pathname + new URL(f.url()).search) })
  one.page.on("console", (m) => { if (m.type() === "error" || /reload|optimized/i.test(m.text())) trail.push(m.text().slice(0, 120)) })
  await signIn(one.page, APP, who); await ready(one.page)
  await one.page.waitForTimeout(8000)
  const now = { url: one.page.url(), trail, sync: await state(one.page).catch(() => ({})), workspaces: await selected(one.page).catch(() => ({})) }
  if (now.sync.mode !== "online" || !now.workspaces?.current) throw new Error(JSON.stringify(now))
  assert.equal((await inPage(one.page, id))?.phone, '999'); assert.equal((await inPage(one.page, aiId))?.city, 'Karachi')
  read = await freshReader() // signing out ended the earlier sessions of this account
  return `page changes after signing in: ${trail.filter((t) => t.startsWith("/")).join(" > ") || "none"}`
})
await step('another device (empty browser) reads both records from the database', async () => {
  Object.assign(two, await device()); await safe(two.page)
  assert.equal((await inPage(two.page, id))?.phone, '999'); assert.equal((await inPage(two.page, aiId))?.city, 'Karachi')
  const live = await until('live connection', () => state(two.page), (s) => s.realtime === 'live', 20_000).catch(() => null)
  return `live connection: ${live ? 'on' : 'still off after 20 s, changes arrive by asking again'}`
})
const store = (p, i, patch) => p.evaluate(async ([x, d]) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); useRecordStore.getState().update(x, d) }, [i, patch])
await step('two devices edit different fields at once: both are kept', async () => {
  await safe(one.page); await safe(two.page)
  await Promise.all([store(one.page, id, { city: 'Gujrat' }), store(two.page, id, { phone: '333' })])
  const r = await until('database', () => row(read, id), (x) => x?.data.city === 'Gujrat' && x?.data.phone === '333', 45_000)
  for (const d of [one, two]) await until('shown', () => inPage(d.page, id), (x) => x?.city === 'Gujrat' && x?.phone === '333', 45_000)
  return `version ${r.version}, city ${r.data.city}, phone ${r.data.phone}, no question asked`
})
await step('two devices edit the same field at once: one is saved, the other is asked, nothing is lost', async () => {
  await safe(one.page); await safe(two.page)
  await Promise.all([store(one.page, id, { city: 'One' }), store(two.page, id, { city: 'Two' })])
  const [x, y] = await until('conflict', async () => [await state(one.page), await state(two.page)], (s) => s[0].conflicts.length + s[1].conflicts.length === 1, 45_000)
  const saved = (await row(read, id)).data.city, loser = x.conflicts.length ? one : two, winner = loser === one ? two : one
  assert.equal(saved, winner === one ? 'One' : 'Two')
  assert.equal((await inPage(loser.page, id)).city, loser === one ? 'One' : 'Two', 'the losing edit is gone from its screen')
  await go(loser.page, '/settings?tab=data'); await safe(loser.page)
  await loser.page.evaluate(async () => { const m = await import('/src/crm/sync/engine.ts'); m.resolveConflict(m.useSyncStore.getState().conflicts[0].key, 'mine') })
  const after = await until('database', () => row(read, id), (r) => r?.data.city !== saved)
  return `saved "${saved}", asked on the other device (also after a refresh there), "keep mine" then saved "${after.data.city}"`
})
await step('manual delete (Move to trash) reaches the database and the other device', async () => {
  await go(one.page, '/m/customers'); await safe(one.page); await show(one.page, aiId)
  await one.page.getByRole('dialog').getByRole('button', { name: 'Record actions' }).click()
  await one.page.getByRole('menuitem', { name: 'Move to trash' }).click()
  const ok = one.page.getByRole('button', { name: /^(Move to trash|Delete|Confirm)$/ }).last()
  await ok.click({ timeout: 4000 }).catch(() => {})
  const r = await until('database', () => row(read, aiId), (x) => !x || !!x.deletedAt)
  await until('other device', () => inPage(two.page, aiId), (d) => d === null, 45_000)
  return r ? 'marked deleted in the database' : 'no longer returned'
})

// ---- isolation -----------------------------------------------------------------------------------------------------------------------
await step('a record of one workspace is not in the other, by id or in a list, and cannot be changed through it', async () => {
  assert.equal(await row(read, id, B), null); assert.equal((await all(read, B)).length, 0)
  const w = await maker.rpc('crm_record_write', { p_workspace: B, p_op: 'update', p_id: id, p_data: { city: 'Hacked' }, p_expected_version: null })
  // the sign-out above ended this session as well
  if (w.error && /JWT|401|session/i.test(`${w.error.code}${w.error.message}`)) { await maker.auth.signInWithPassword(who); const again = await maker.rpc('crm_record_write', { p_workspace: B, p_op: 'update', p_id: id, p_data: { city: 'Hacked' }, p_expected_version: null }); assert.ok(again.error); return again.error.code }
  assert.ok(w.error, 'the write was accepted'); assert.notEqual((await row(read, id)).data.city, 'Hacked')
  return `refused with ${w.error.code}`
})
await step('without a sign-in, or with a made-up token, the test workspace cannot be read or written', async () => {
  const said = []
  for (const db of [createClient(e.SUPABASE_URL.trim(), e.SUPABASE_ANON_KEY.trim(), opts), createClient(e.SUPABASE_URL.trim(), e.SUPABASE_ANON_KEY.trim(), { ...opts, global: { headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.x' } } })]) {
    for (const [fn, a] of [['crm_get_record', { p_workspace: A, p_id: id }], ['crm_snapshot', { p_workspace: A }], ['crm_records_query', { p_workspace: A, p_module: 'customers' }], ['crm_record_write', { p_workspace: A, p_op: 'update', p_id: id, p_data: { city: 'Hacked' } }]]) {
      const r = await db.rpc(fn, a); assert.ok(r.error, `${fn} answered`); said.push(r.error.code)
    }
  }
  const t = await createClient(e.SUPABASE_URL.trim(), e.SUPABASE_ANON_KEY.trim(), opts).from('crm_records').select('id').eq('workspace_id', A).limit(1)
  assert.ok(t.error || !t.data.length, 'the table answered'); assert.notEqual((await row(read, id)).data.city, 'Hacked')
  return [...new Set(said)].join(', ')
})
await step('can a second account be made without an email? (settings only, nothing is created)', async () => {
  const s = await (await fetch(`${e.SUPABASE_URL.trim()}/auth/v1/settings`, { headers: { apikey: e.SUPABASE_ANON_KEY.trim() } })).json()
  return `sign-up ${s.disable_signup ? 'off' : 'on'}, email confirmation ${s.mailer_autoconfirm ? 'not needed' : 'needed'}`
})
await step('nothing waits, nothing was refused', async () => { for (const d of [one, two]) await until('state', () => state(d.page), (s) => s.mode === 'online' && !s.pending && !s.conflicts.length && !s.rejected.length); })

// ---- which functions of the migrations the project has. Asked by GET (a read-only transaction: a write inside would fail) and without a
// sign-in; a function with no required argument is not asked at all, because it could run. "Not found" is an answer of its own (PGRST202). --
await step('the project has the functions of every migration, with the same arguments', async () => {
  const want = new Map(), skipped = []
  for (const file of readdirSync('supabase/migrations').sort()) {
    const text = readFileSync(`supabase/migrations/${file}`, 'utf8').replace(/--.*$/gm, '')
    for (const m of text.matchAll(/create (?:or replace )?function public\.([a-z_0-9]+)\s*\(([\s\S]*?)\)\s*returns\s+(\w+)/gi)) if (m[3] !== 'trigger' && !new RegExp(`drop function if exists public\\.${m[1]}\\(`, 'i').test(text.slice(m.index))) want.set(m[1], { file, args: m[2].split(/,(?![^(]*\))/).map((a) => a.trim().split(/\s+/)[0]).filter(Boolean), required: m[2].split(/,(?![^(]*\))/).some((a) => a.trim() && !/default/i.test(a)) })
  }
  const absent = []
  for (const [fn, { file, args, required }] of want) {
    if (!required) { skipped.push(fn); continue }
    const r = await fetch(`${e.SUPABASE_URL.trim()}/rest/v1/rpc/${fn}?${args.map((a) => `${a}=zz`).join('&')}`, { headers: { apikey: e.SUPABASE_ANON_KEY.trim() } })
    if ((await r.json().catch(() => ({})))?.code === 'PGRST202') absent.push(`${file}: ${fn}`)
  }
  if (absent.length) throw new Error(`not found: ${absent.join('; ')}`)
  return `${want.size - skipped.length} found, ${skipped.length} without required arguments not asked`
})

// ---- clean up --------------------------------------------------------------------------------------------------------------------------
await browser.close() // the workspaces are deleted by run.sh (cleanup.mjs), also when this script stops half-way
const g = await (await fetch(`${GUARD}/__guard`)).json()
console.log(`guard: refused ${JSON.stringify(g.refused)}`)
console.log(`\n${passed} passed, ${failed} failed (${REAL ? 'real Gemini' : 'scripted model'})`)
process.exit(failed ? 1 : 0)
