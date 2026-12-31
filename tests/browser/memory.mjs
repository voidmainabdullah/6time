/**
 * What Genius keeps, in a real browser on synthetic data with a scripted model: a conversation about the same records checked against the
 * database, the saved mark, two devices, the AI memory panel, dated preferences, saved designs, quiet chat re-entry, original files, signing
 * out and emptied browser storage. Object storage is simulated (backend.ts), it is not Supabase Storage.
 *   E2E_SCRIPT=tests/browser/memory.mjs bash tests/browser/ops.sh
 *   E2E_DB_UP_TO=1029 E2E_SCRIPT=tests/browser/memory.mjs bash tests/browser/ops.sh     a database without migrations 1030 and 1040
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { ready, signIn } from './ready.mjs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.E2E_APP_PORT}`, DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`
const NEW = !process.env.E2E_DB_UP_TO // 1030 and 1040 are there
const post = async (base, path, body) => (await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })).json()
const sql = async (q, params) => { const r = await post(DB, '/test/sql', { sql: q, params }); if (!Array.isArray(r)) throw new Error(`sql: ${JSON.stringify(r)}`); return r }
const one = async (q, params) => (await sql(q, params))[0]
const until = async (what, get, ok, ms = 20_000) => { let v; for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) { v = await get(); if (ok(v)) return v } throw new Error(`${what}: still ${JSON.stringify(v)}`) }
const model = (o = {}) => post(API, '/test/script', { classify: 'CHAT', ops: [], tools: [], say: 'Done looking.', ...o, chat: { text: 'A short scripted answer about the pipeline.', firstMs: 50, wordMs: 5, defer: true, ...o.chat } })
const asked = async () => (await (await fetch(`${API}/test/asked`)).json()).map((a) => a.what)
let passed = 0, failed = 0
const step = async (name, run) => { try { await run(); passed++; console.log(`ok    ${name}`) } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.stack ?? e).split('\n').slice(0, 9).join('\n      ')}`); await page.screenshot({ path: `/tmp/memory-fail-${failed}.png` }).catch(() => {}); for (let i = 0; i < 3; i++) await page.keyboard.press('Escape').catch(() => {}) } }

const browser = await chromium.launch(), crashes = []
/** a device of its own: nothing is shared with another one but the database */
async function device() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })
  await ctx.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
  await ctx.route('**/api/genius/turn', (r) => { const h = { ...r.request().headers() }; delete h.host; return r.continue({ url: `${API}/api/genius/turn`, headers: h }) })
  const p = await ctx.newPage()
  p.setDefaultTimeout(12_000)
  p.on('pageerror', (e) => crashes.push(e.message))
  return p
}
const page = await device()
await model()
await signIn(page, APP); await ready(page)
const { id: ws } = (await until('workspace', () => sql('select id from workspaces'), (r) => r.length > 0))[0]
const { id: me } = await one(`select id from auth.users where email = 'browser@example.com'`)
await sql(`select public.grant_credits($1, 1000, 'admin', 'test', 'memory-test')`, [me])

const field = (id, label, type, order, x = {}) => ({ id, name: id, label, type, order, ...x })
await post(DB, '/test/seed', { modules: [{ id: 'leads', name: 'Leads', fields: [field('name', 'Name', 'shortText', 0), field('company', 'Company', 'shortText', 1), field('value', 'Deal Value', 'currency', 2, { currency: 'USD' }), field('email', 'Email', 'email', 3)] }] })
// at the limit, just under it, and one that was deleted: none of the three may ever be counted
const LEADS = [['l_a', 'Ada', 'Acme', 60_000.1], ['l_b', 'Bo', 'Bravo', 90_000.2], ['l_c', 'Cy', 'Cobalt', 150_000], ['l_d', 'Di', 'Delta', 50_000], ['l_e', 'Ed', 'Echo', 49_999.99], ['l_f', 'Flo', 'Foxtrot', 70_000]]
for (const [id, name, company, value] of LEADS) await sql(`insert into crm_records (workspace_id, id, module_id, data, created_by, updated_by, deleted_at) values ($1, $2, 'leads', $3::jsonb, $4, $4, ${id === 'l_f' ? 'now()' : 'null'})`, [ws, id, JSON.stringify({ name, company, value, email: `${id}@x.test` }), me])
await page.reload(); await ready(page)

const textOf = (p) => p.getByTestId('chat-list').innerText().catch(() => '')
const mark = (p) => p.getByTestId('chat-status').getAttribute('data-state', { timeout: 1000 }).catch(() => null)
const isSaved = (p, ms) => until('saved mark', () => mark(p), (s) => s === 'saved', ms)
const cards = (p) => p.getByTestId('activity-card').count()
const idle = (p) => until('the turn to end', () => p.evaluate(async () => { const { useStudioStore } = await import('/src/stores/studioStore.ts'); return Object.values(useStudioStore.getState().sessions).some((s) => s.running) }), (r) => r === false)
const type = async (p, text) => { await p.locator('textarea').last().fill(text); await p.keyboard.press('Enter') }
/** sends one message, waits for the end of its turn and gives back what Genius said to it */
const send = async (p, text) => {
  const before = await p.evaluate(async (w) => { const { useStudioStore } = await import('/src/stores/studioStore.ts'); return (useStudioStore.getState().sessions[w]?.chat ?? []).length }, ws)
  await type(p, text)
  await until('the message', () => textOf(p), (t) => t.includes(text.slice(0, 60)))
  await idle(p)
  return p.evaluate(async ([w, n]) => { const { useStudioStore } = await import('/src/stores/studioStore.ts'); return (useStudioStore.getState().sessions[w]?.chat ?? []).slice(n).filter((c) => c.kind === 'assistant').map((c) => c.text).join('\n') }, [ws, before])
}
const stored = (thread) => sql(`select id, role, body from genius_messages where deleted_at is null and thread_id = $1 order by seq`, [thread])
const threadOf = async (text) => (await until(`"${text}" stored`, () => sql(`select thread_id from genius_messages where deleted_at is null and role = 'user' and body = $1`, [text]), (r) => r.length === 1))[0].thread_id
const open = async (p, thread) => { await p.goto(`${APP}/genius?w=${ws}&chat=${thread}`); await ready(p) }
const chats = (p) => p.getByTestId('chat-history')
const openChats = async (p) => { if (!(await chats(p).isVisible())) await p.getByRole('button', { name: 'Chats', exact: true }).first().click(); await chats(p).waitFor() }
const newChat = async (p) => { await openChats(p); await chats(p).getByRole('button', { name: 'New chat' }).click(); await chats(p).waitFor({ state: 'detached' }) }
const memory = async (p) => { const b = p.getByRole('button', { name: 'AI memory', exact: true }).first(); if ((await b.getAttribute('aria-expanded')) !== 'true') await b.click(); await p.getByRole('list', { name: 'Remembered facts' }).waitFor() }
const closeMemory = async (p) => { await p.keyboard.press('Escape'); await p.getByRole('list', { name: 'Remembered facts' }).waitFor({ state: 'detached' }) }
/** the page is looked at again after the person was elsewhere */
const lookAgain = (p) => p.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
const crm = async () => JSON.stringify([await sql('select id, version, data, deleted_at from crm_records order by id'), await sql('select id, version, deleted_at from crm_modules order by id'), await sql('select id, label, type from crm_fields order by module_id, id')])
let talk = ''

// ---- the conversation about the same records ------------------------------------------------------------------------------------------
const untouched = await crm()
const over = `module_id = 'leads' and deleted_at is null and (data->>'value')::numeric > 50000`
const money = (n) => `USD ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const inDb = await sql(`select data->>'name' as name, data->>'company' as company, data->>'email' as email, (data->>'value')::numeric::text as value from crm_records where ${over} order by (data->>'value')::numeric desc`)
const rest = await sql(`select data->>'company' as company, data->>'email' as email from crm_records where module_id = 'leads' and not (${over})`)
const none = (text) => { for (const r of rest) for (const w of [r.company, r.email]) assert.ok(!text.includes(w), `${w} is not one of them: ${text}`) }
await step('leads over 50,000 USD: the records in the database and no others', async () => {
  assert.deepEqual(inDb.map((r) => r.name), ['Cy', 'Bo', 'Ada'])
  await model({ classify: 'READ', say: 'Three leads are above USD 50,000: Ada, Bo and Cy.', tools: [{ name: 'find_records', args: { query: '', module: 'Leads', where: [{ field: 'Deal Value', op: 'greater', value: 50000 }] } }] })
  await send(page, 'show leads over 50,000 USD')
  talk = await threadOf('show leads over 50,000 USD')
  await isSaved(page)
  const [r] = await until('the found records saved with the answer', () => sql(`select m.payload->'recordSet'->'ids' as ids from genius_messages m where thread_id = $1 and m.payload ? 'recordSet'`, [talk]), (x) => x.length > 0)
  assert.deepEqual([...r.ids].sort(), ['l_a', 'l_b', 'l_c'])
  // from here on the model must not be needed: whatever it is asked would say something wrong
  await model({ classify: 'READ', say: 'WRONG: this came from the model.' })
})
await step('"show their emails": exactly theirs', async () => { const t = await send(page, 'show their emails'); for (const r of inDb) assert.ok(t.includes(r.email), t); none(t) })
await step('after a REFRESH of the browser "those companies" are still the same ones', async () => {
  await isSaved(page)
  await page.reload(); await ready(page)
  await until('the chat', () => textOf(page), (t) => /show their emails/.test(t))
  const t = await send(page, 'create a report of those companies')
  for (const r of inDb) assert.ok(t.includes(r.company), t); none(t)
})
await step('their combined value is the exact sum in the database', async () => {
  const { n } = await one(`select sum((data->>'value')::numeric)::text as n from crm_records where ${over}`)
  assert.equal(n, '300000.3'); const t = await send(page, 'what is their combined value?'); assert.ok(t.includes(money(n)), t)
})
await step('without the highest one: the right one goes, and the remaining total is exact', async () => {
  const t = await send(page, 'exclude the highest one'); assert.ok(t.includes(inDb[0].name), t)
  const { n } = await one(`select sum((data->>'value')::numeric)::text as n from crm_records where ${over} and id <> 'l_c'`)
  const u = await send(page, 'what is the remaining total?'); assert.ok(u.includes(money(n)) && money(n) === 'USD 150,000.30', u)
})
await step('the model was not asked again, nothing in the CRM changed, and every message is stored once', async () => {
  assert.deepEqual((await asked()).filter((w) => w !== 'classify'), [])
  assert.equal(await crm(), untouched)
  await isSaved(page)
  const all = await stored(talk), said = all.filter((m) => m.role === 'user').map((m) => m.body)
  assert.deepEqual(said, ['show leads over 50,000 USD', 'show their emails', 'create a report of those companies', 'what is their combined value?', 'exclude the highest one', 'what is the remaining total?'])
  assert.equal(new Set(all.map((m) => m.id)).size, all.length)
  assert.ok(!all.some((m) => /WRONG/.test(m.body ?? '')))
})

// ---- saved or not ---------------------------------------------------------------------------------------------------------------------
await step('"Saved" is only said once the database has the message', async () => {
  await newChat(page); await model({ chat: { firstMs: 700, wordMs: 40 } })
  await type(page, 'is this kept?')
  const early = []
  for (let i = 0; i < 200; i++) {
    const s = await mark(page), has = (await sql(`select count(*)::int as n from genius_messages where deleted_at is null and body = 'is this kept?'`))[0].n
    if (s === 'saved' && (await textOf(page)).includes('is this kept?')) { early.push(has); break }
    await page.waitForTimeout(40)
  }
  assert.deepEqual(early, [1]); await idle(page); await isSaved(page)
  assert.match((await stored(await threadOf('is this kept?'))).at(-1).body, /scripted answer/)
})
await step('without a connection it says "not saved", keeps the words on this device, and saves them when it is back', async () => {
  await model()
  await page.context().setOffline(true)
  await type(page, 'written on a train')
  await until('unsaved', () => mark(page), (s) => s === 'unsaved')
  assert.equal(await page.getByTestId('chat-status').getAttribute('data-cause'), 'offline')
  assert.equal((await sql(`select 1 from genius_messages where body = 'written on a train'`)).length, 0)
  assert.ok(await page.evaluate(() => Object.keys(localStorage).some((k) => localStorage.getItem(k).includes('written on a train'))), 'not kept on the device')
  await page.context().setOffline(false)
  await isSaved(page, 45_000); await threadOf('written on a train')
})

// ---- two devices ----------------------------------------------------------------------------------------------------------------------
const second = await device()
await signIn(second, APP); await ready(second)
await step('a second device has the conversation, and each shows what the other wrote when it is looked at again', async () => {
  await model(); await open(page, talk); await open(second, talk)
  await until('the chat on the second device', () => textOf(second), (t) => /what is the remaining total/.test(t))
  await send(page, 'from the first device'); await isSaved(page)
  await lookAgain(second); await until('on the second', () => textOf(second), (t) => /from the first device/.test(t))
  await send(second, 'from the second device'); await isSaved(second)
  await lookAgain(page); await until('on the first', () => textOf(page), (t) => /from the second device/.test(t))
})
await step('both write at the same moment: nothing is lost or doubled, and both show the same', async () => {
  await Promise.all([send(page, 'at once, one'), send(second, 'at once, two')])
  await Promise.all([isSaved(page), isSaved(second)])
  await lookAgain(page); await lookAgain(second)
  for (const p of [page, second]) await until('both messages', () => textOf(p), (t) => /at once, one/.test(t) && /at once, two/.test(t))
  const all = await stored(talk)
  for (const m of ['at once, one', 'at once, two']) assert.equal(all.filter((x) => x.role === 'user' && x.body === m).length, 1)
  assert.equal(new Set(all.map((m) => m.id)).size, all.length)
  const ids = (p) => p.evaluate(async (w) => { const { useStudioStore } = await import('/src/stores/studioStore.ts'); return useStudioStore.getState().sessions[w].chat.filter((c) => c.kind === 'user' || c.kind === 'assistant').map((c) => c.id).sort() }, ws)
  assert.deepEqual(await ids(page), await ids(second))
})

// ---- dated preferences ----------------------------------------------------------------------------------------------------------------
const now = new Date(), first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), before = new Date(first - 86_400_000)
const day = (d) => `${d.getUTCDate()} ${d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })} ${d.getUTCFullYear()}`
await step('GBP, then USD from a date: the time before keeps GBP, amounts that are stored stay as they are', async () => {
  assert.match(await send(page, 'Use GBP'), /GBP for everything/)
  assert.match(await send(page, `From ${day(first)} use USD`), new RegExp(`GBP until ${day(first)}, then USD from ${day(first)}`))
  assert.match(await send(page, `Which currency did we use on ${day(before)}?`), /: GBP\.$/)
  assert.match(await send(page, 'Which currency do we use today?'), /: USD\.$/)
  assert.equal(await crm(), untouched)
})
await step('the history is in the AI memory panel, on the other device too', async () => {
  for (const p of [page, second]) {
    await memory(p)
    const rows = p.getByRole('list', { name: 'Dated preferences' }).locator('li')
    await until('two periods', () => rows.count(), (n) => n === 2)
    const t = (await rows.allInnerTexts()).join(' | ')
    assert.match(t, new RegExp(`USD from ${day(first)}`)); assert.match(t, new RegExp(`GBP until ${day(before)}`))
    await closeMemory(p)
  }
})

// ---- the AI memory panel --------------------------------------------------------------------------------------------------------------
const learn = (key, text) => sql(`insert into ai_facts (tenant_id, user_id, kind, key, text, provenance) values ($1, $1, 'preference', $2, $3, $4) returning id`, [me, key, text, JSON.stringify({ surface: 'studio', conversation: `genius:${ws}:${talk}` })])
const live = (key) => sql(`select id, text, version, source from ai_facts where user_id = $1 and key = $2 and deleted_at is null`, [me, key])
const fact = (p, text) => p.getByRole('list', { name: 'Remembered facts' }).locator('li').filter({ hasText: text })
await step('inspect: what is remembered is listed with the chat it came from', async () => {
  await learn('report day', 'Wants reports on Mondays'); await learn('tone', 'Likes short emails')
  await memory(page); await fact(page, 'Wants reports on Mondays').waitFor(); await fact(page, 'Likes short emails').waitFor()
  await fact(page, 'Likes short emails').getByRole('button', { name: /Learned/ }).waitFor()
})
await step('correct: the database and the other device have the new words', async () => {
  await fact(page, 'Wants reports on Mondays').getByRole('button', { name: 'Wants reports on Mondays' }).click()
  const box = page.getByRole('textbox', { name: 'Edit remembered fact' }); await box.fill('Wants reports on Fridays'); await box.press('Enter')
  await fact(page, 'Wants reports on Fridays').waitFor(); await fact(page, 'Corrected by you').waitFor()
  const [f] = await live('report day'); assert.equal(f.text, 'Wants reports on Fridays'); assert.equal(f.source, 'user_edit')
  await memory(second); await fact(second, 'Wants reports on Fridays').waitFor(); assert.equal(await fact(second, 'Mondays').count(), 0); await closeMemory(second)
})
await step('forget: it is gone from the database, after a reload and on the other device', async () => {
  const f = fact(page, 'Likes short emails'); await f.hover(); await f.getByRole('button', { name: 'Forget', exact: true }).click(); await f.waitFor({ state: 'detached' })
  assert.deepEqual(await live('tone'), [])
  await page.reload(); await ready(page); await memory(page); await fact(page, 'Wants reports on Fridays').waitFor(); assert.equal(await fact(page, 'Likes short emails').count(), 0)
  await memory(second); await fact(second, 'Wants reports on Fridays').waitFor(); assert.equal(await fact(second, 'Likes short emails').count(), 0); await closeMemory(second)
})
const toggle = (p) => p.getByRole('switch', { name: 'Remember things about me' })
await step('Memory Off: nothing new is kept, chats still are; back on, it keeps again', async () => {
  const learned = async () => (await one(`select (select count(*) from ai_facts)::int + (select count(*) from ai_conversations)::int + (select count(*) from ai_summaries)::int as n`)).n
  await toggle(page).click(); await until('off', () => toggle(page).getAttribute('aria-checked'), (v) => v === 'false')
  await page.getByText('Memory is off on all your devices.').waitFor()
  assert.equal((await one('select memory_off from genius_memory_prefs where user_id = $1', [me])).memory_off, true)
  await closeMemory(page)
  const n = await learned()
  await model(); await send(page, 'said while memory is off'); await isSaved(page); await threadOf('said while memory is off')
  assert.match(await send(page, 'Use EUR'), /Memory is off/)
  await learn('sneaky', 'Written by something that ignores the switch').catch(() => {})
  assert.equal(await learned(), n)
  assert.equal((await sql(`select 1 from memstrata_facts where value::text like '%EUR%'`)).length, 0)
  await memory(second); await until('off on the other device', () => toggle(second).getAttribute('aria-checked'), (v) => v === 'false'); await closeMemory(second)
  await memory(page); await toggle(page).click(); await until('on', () => toggle(page).getAttribute('aria-checked'), (v) => v === 'true')
  await closeMemory(page)
  await learn('later', 'Kept again'); await memory(page); await fact(page, 'Kept again').waitFor(); await fact(page, 'Wants reports on Fridays').waitFor(); await closeMemory(page)
})

// ---- saved designs --------------------------------------------------------------------------------------------------------------------
const designs = (p) => chats(p).getByRole('region', { name: 'Saved designs' })
await step(NEW ? 'saved designs: listed, opened without applying anything, there after a reload, deleted for good' : 'without 1030 there is no list of designs, and saving a draft still works', async () => {
  const r = await page.evaluate(async (w) => { const m = await import('/src/genius/service/serverExec.ts'); await m.saveDraftOnServer(w, 'p_browser', { meta: { name: 'Clinic CRM' }, modules: [{ id: 'clinics', singular: 'Clinic', plural: 'Clinics', fields: [{ id: 'name', label: 'Name', type: 'text' }] }], relationships: [], workflows: [] }, 'validated', { objective: 'A CRM for clinics', requirements: [{ text: 'All amounts in PKR', status: 'accepted' }, { text: 'Never add a phone field', status: 'rejected' }], questions: ['Which city?'], instruction: '' }); return m.listDesigns(w) }, ws)
  if (!NEW) { assert.deepEqual([r.available, r.designs], [false, []]); await openChats(page); await page.waitForTimeout(1500); assert.equal(await designs(page).count(), 0); return void await page.keyboard.press('Escape') }
  await until('stored', () => sql('select id from genius_designs where deleted_at is null').catch(() => sql('select id from genius_designs')), (x) => x.length === 1)
  const was = await crm()
  await page.reload(); await ready(page); await openChats(page)
  await designs(page).getByText('Clinic CRM').click(); await chats(page).waitFor({ state: 'detached' })
  await until('what was settled', () => textOf(page), (t) => /Saved design: Clinic CRM/.test(t) && /All amounts in PKR/.test(t) && /Never add a phone field/.test(t) && /Nothing was changed/.test(t))
  assert.equal(await crm(), was)
  await idle(page); await isSaved(page); await openChats(page)
  await designs(page).getByRole('button', { name: 'Delete Clinic CRM' }).first().click(); await page.getByRole('button', { name: 'Delete', exact: true }).last().click()
  await designs(page).waitFor({ state: 'detached' })
  assert.deepEqual((await page.evaluate(async (w) => (await import('/src/genius/service/serverExec.ts')).listDesigns(w), ws)).designs, [])
  await page.reload(); await ready(page); await openChats(page); await page.waitForTimeout(1500); assert.equal(await designs(page).count(), 0); await page.keyboard.press('Escape')
})

// ---- quiet chat re-entry ---------------------------------------------------------------------------------------------------------------
await step('Reopen after two hours: pending approval and conversation remain, without a return banner', async () => {
  await newChat(page)
  await model({ ops: [{ op: 'field.add', id: 'a1', moduleId: 'leads', field: { id: 'region', label: 'Region', type: 'shortText' } }] })
  await send(page, 'Add a region field to leads. Never add a phone field.')
  await page.getByTestId('server-run-approve').waitFor(); await isSaved(page)
  const t = new URL(page.url()).searchParams.get('chat')
  await page.reload(); await ready(page); await until('the chat', () => textOf(page), (x) => /region field/.test(x))
  assert.equal(await page.getByTestId('resume-card').count(), 0, 'nobody was away')
  await sql(`update genius_threads set last_activity_at = now() - interval '2 hours' where id = $1`, [t])
  await open(page, t)
  await page.getByTestId('server-run-approve').waitFor()
  assert.equal(await page.getByTestId('resume-card').count(), 0, 'no summary banner on re-entry')
  await page.screenshot({ path: '/tmp/memory-reentry.png' })
  assert.equal((await sql(`select 1 from crm_fields where id = 'region' and deleted_at is null`)).length, 0)
  await model(); await type(page, 'Thanks, I will decide tomorrow'); await idle(page); await isSaved(page)
  assert.equal(await page.getByTestId('resume-card').count(), 0)
})

// ---- original files -------------------------------------------------------------------------------------------------------------------
const CSV = 'name,city\r\nÄnne,Köln\r\nنور,لاہور\r\n', PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const objects = async () => (await fetch(`${DB}/test/objects`)).json()
let files = '', fileId = ''
await step(NEW ? 'attach: the originals are stored byte for byte, with the message, and there after a reload' : 'without 1040 an attachment is sent as text, with no error and no file shown', async () => {
  await newChat(page); await model()
  await page.locator('input[type=file][multiple]').last().setInputFiles([{ name: 'people.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) }, { name: 'dot.png', mimeType: 'image/png', buffer: PNG }])
  await until('both attached', () => page.getByRole('list', { name: 'Attached files' }).locator('li').count(), (n) => n === 2)
  await page.locator('textarea').last().fill('What is in these files?'); await page.keyboard.press('Enter')
  await until('the message', () => textOf(page), (t) => /What is in these files/.test(t)); await idle(page); await isSaved(page)
  files = new URL(page.url()).searchParams.get('chat')
  assert.match((await stored(files))[0].body, /Köln/)
  const shown = page.getByRole('list', { name: 'Files in this message' })
  if (!NEW) { assert.equal(await shown.count(), 0); assert.deepEqual(await objects(), []); assert.equal(await page.getByText(/was not stored/).count(), 0); return }
  assert.equal((await objects()).length, 2)
  await page.reload(); await ready(page); await shown.waitFor(); assert.equal(await shown.locator('li').count(), 2)
  fileId = (await one(`select file_id from genius_files where thread_id = $1 and kind = 'csv'`, [files])).file_id
})
if (NEW) {
  await step('open and download: the text shows, the image draws, the downloaded bytes are the original', async () => {
    await page.getByRole('button', { name: /^people\.csv/ }).click()
    const box = page.getByRole('dialog', { name: 'people.csv' })
    await until('the file or a reason', async () => ((await box.count()) ? 'open' : (await page.locator('body').innerText()).match(/Not opened[^\n]*\n[^\n]*/)?.[0]), Boolean, 8000).then((s) => assert.equal(s, 'open'))
    await box.getByText('لاہور').waitFor(); await box.getByRole('button', { name: 'Close' }).click(); await box.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: /^dot\.png/ }).click()
    const img = page.getByRole('dialog', { name: 'dot.png' }); await until('drawn', () => img.locator('img').evaluate((e) => e.naturalWidth), (n) => n === 1); await img.getByRole('button', { name: 'Close' }).click(); await img.waitFor({ state: 'detached' })
    const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download people.csv' }).click()])
    assert.equal(d.suggestedFilename(), 'people.csv'); assert.equal(readFileSync(await d.path(), 'utf8'), CSV)
  })
  await step('delete: the file leaves the database and the bucket, the message stays, and a reload does not bring it back', async () => {
    await page.getByRole('button', { name: 'Delete people.csv' }).click(); await page.getByRole('button', { name: 'Delete file', exact: true }).click()
    await page.getByText('people.csv was deleted').waitFor()
    assert.equal((await sql('select 1 from genius_files where file_id = $1', [fileId])).length, 0)
    await until('object gone', objects, (o) => o.length === 1)
    await page.reload(); await ready(page); await until('the message', () => textOf(page), (t) => /What is in these files/.test(t))
    const again = page.getByRole('button', { name: /^people\.csv/ })
    if (await again.count()) { await again.click(); await page.getByText('Not opened').waitFor(); assert.equal(await page.getByRole('dialog', { name: 'people.csv' }).count(), 0) }
    assert.equal(await page.getByRole('button', { name: /^dot\.png/ }).count(), 1)
  })
}

// ---- signing out, and a browser that forgot everything ---------------------------------------------------------------------------------
const back = async () => { await open(page, talk); await until('the chat', () => textOf(page), (t) => /what is the remaining total/.test(t) && /from the second device/.test(t)) }
await step('emptied browser storage: after signing in again everything is there', async () => {
  const n = (await one('select count(*)::int as n from genius_messages where deleted_at is null')).n
  await page.evaluate(async () => { localStorage.clear(); sessionStorage.clear(); for (const d of await indexedDB.databases()) indexedDB.deleteDatabase(d.name) }); await page.context().clearCookies()
  await signIn(page, APP); await ready(page); await back()
  await memory(page); await fact(page, 'Wants reports on Fridays').waitFor(); await closeMemory(page)
  assert.equal((await one('select count(*)::int as n from genius_messages where deleted_at is null')).n, n)
})
await step('signed out, somebody else on the same browser finds nothing; signed in again, all of it is back', async () => {
  await page.goto(`${APP}/settings`)
  const out = page.getByRole('button', { name: 'Sign out', exact: true })
  // /settings opens the popup with this button by itself, 3 to 4 s after the load on the dev server. Clicking the avatar meanwhile raced with
  // it: the popup came up over the avatar and the click never landed
  await out.waitFor()
  // the router shows /login first, then the page is loaded anew: wait until that is over
  const gone = async () => { await page.waitForURL('**/login**'); await page.waitForTimeout(1500); await page.waitForLoadState('load') }
  await out.first().click(); await gone()
  await signIn(page, APP, { email: 'other@example.com' }); await ready(page)
  const seen = async () => `${await page.locator('body').innerText()} ${await page.evaluate(async () => { const { useStudioStore } = await import('/src/stores/studioStore.ts'); const { useAiMemoryStore } = await import('/src/genius/state/aiMemoryStore.ts'); return JSON.stringify([useStudioStore.getState().sessions, useAiMemoryStore.getState().byWs]) })}`
  const nothing = async () => assert.doesNotMatch(await seen(), /remaining total|region field|What is in these files|reports on Fridays|l_a@x\.test/)
  await nothing()
  await page.goto(`${APP}/genius?chat=${talk}`); await ready(page); await page.waitForTimeout(1500); await nothing()
  if (NEW) {
    const png = (await one(`select file_id from genius_files where thread_id = $1`, [files])).file_id
    const status = await page.evaluate(async ([w, id]) => { const { sessionToken } = await import('/src/genius/auth/authStore.ts'); return (await fetch(`/api/chat-files?ws=${w}&id=${id}`, { headers: { authorization: `Bearer ${await sessionToken()}` } })).status }, [ws, png])
    assert.equal(status, 404)
  }
  await page.evaluate(async () => { const m = await import('/src/genius/auth/authStore.ts'); await m.signOut() }).catch(() => {})
  await gone()
  await signIn(page, APP); await ready(page); await back()
})
await step('no page error on the way', async () => assert.deepEqual(crashes, []))
console.log(`\n[memory${NEW ? '' : `, database up to ${process.env.E2E_DB_UP_TO}`}] ${passed} passed, ${failed} failed`)
await browser.close()
process.exit(failed ? 1 : 0)
