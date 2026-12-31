import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { signIn } from './ready.mjs'

/** Run with tests/browser/run.sh. Every request that is not for this machine is refused, so nothing real can be reached. */
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.APP_PORT ?? 5199}`, DB = `http://127.0.0.1:${process.env.BACKEND_PORT ?? 54329}`
const SHOTS = process.env.SHOTS
const post = async (path, body) => (await fetch(`${DB}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })).json()
const sql = (q, params) => post('/test/sql', { sql: q, params })
const measured = {}
const outside = new Set()
let failed = 0, passed = 0
const step = async (name, run) => {
  try { await run(); passed++; console.log(`ok    ${name}`) } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message ?? e).split('\n').slice(0, 6).join('\n      ')}`); await shot(`fail-${failed}`) }
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } })
await ctx.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => { outside.add(new URL(r.request().url()).hostname); return r.abort() })
const page = await ctx.newPage()
page.setDefaultTimeout(20_000)
const crashes = []
page.on('pageerror', (e) => crashes.push(e.message))
page.on('response', async (r) => { if (r.url().includes('/api/genius')) { const t = await r.text().catch(() => ''); if (r.status() >= 400 || /"t":"error"/.test(t)) console.log(`      [api ${r.status()}] ${t.slice(-400)}`) } })
const shot = async (n, p = page) => { if (SHOTS) await p.screenshot({ path: `${SHOTS}/${n}.png` }).catch(() => {}) }
const box = (p = page) => p.locator('textarea').last()
const send = async (text, p = page) => { await box(p).fill(text); await p.keyboard.press('Enter') }
const card = (p = page) => p.getByTestId('execution-card').last()
const state = (p = page) => card(p).getByTestId('execution-state')
const waitState = (re, p = page, timeout = 60_000) => state(p).filter({ hasText: re }).waitFor({ timeout })
const approve = (p = page) => p.getByTestId('server-run-approve')
const tabBtn = (n) => page.getByRole('tab', { name: n })
const frame = () => page.frameLocator('iframe').first()
const newChat = async () => { await page.getByRole('button', { name: 'New chat', exact: true }).first().click().catch(() => {}); await page.waitForTimeout(500) }
const field = (id, label, type = 'shortText') => ({ id, name: id, label, type, order: 0 })
const count = async () => Number((await sql(`select count(*)::int as n from crm_records where module_id = 'customers' and deleted_at is null`))[0].n)
const fields = async () => (await sql(`select label from crm_fields where module_id = 'customers' and coalesce((to_jsonb(crm_fields)->>'deleted_at'), '') = '' order by position`)).map((f) => f.label)

await signIn(page, APP)
// the app creates the personal workspace on the first sign-in
for (let i = 0; i < 60 && !(await sql('select 1 from workspaces')).length; i++) await page.waitForTimeout(500)
await post('/test/seed', { modules: [{ id: 'customers', name: 'Customers', fields: [field('name', 'Name'), { ...field('email', 'Email', 'email'), order: 1 }] }] })
await page.reload()
await page.getByText('Customers').first().waitFor({ timeout: 60_000 })
await page.waitForTimeout(2000)

const REQUEST = 'make dropdown sttaus field active , disbale in customers .\nadd description field and date .'

await step('the message shows at once', async () => {
  await box().fill(REQUEST)
  const t = Date.now()
  await page.keyboard.press('Enter')
  await page.getByTestId('user-message').last().waitFor()
  measured.uiAckMs = Date.now() - t
  await approve().waitFor()
  measured.planReadyMs = Date.now() - t
})

await step('one approval: only the card in the chat can approve', async () => {
  assert.equal(await approve().count(), 1)
  assert.equal(await page.getByRole('button', { name: /^(Apply|Publish|Approve)( |$)/ }).count(), 1)
  assert.match(await state().innerText(), /Awaiting approval/)
  assert.deepEqual(await fields(), ['Name', 'Email'])
  assert.doesNotMatch(await card().innerText(), /field\.add|All done|Created field/)
})

await step('Review changes lists every value and leads back to the card', async () => {
  await page.getByTestId('view-all-changes').last().click()
  const table = page.getByTestId('change-table')
  await table.waitFor()
  assert.equal(await table.getByTestId('change-row').count(), 5)
  assert.match(await table.innerText(), /Disabled/)
  await table.getByRole('searchbox').fill('Active')
  assert.equal(await table.getByTestId('change-row').count(), 1)
  await table.getByRole('searchbox').fill('')
  assert.equal(await page.getByTestId('planned-changes').getByRole('button', { name: /approve|apply|publish/i }).count(), 0)
  await page.getByTestId('go-to-approval').click()
  await page.waitForFunction(() => document.activeElement?.id?.startsWith('card-'))
  await shot('review')
})

await step('the preview marks the new fields without moving the page', async () => {
  await tabBtn('Preview').click()
  await frame().getByTestId('change-highlights').waitFor()
  const marks = frame().getByTestId('change-mark')
  await marks.first().waitFor({ state: 'attached' }) // drawn from fixed parts, so the wrapper itself has no size
  assert.ok(await marks.count() >= 2) // the ones that are on the screen; the table scrolls sideways
  assert.match((await marks.allInnerTexts()).join(' '), /NEW/)
  assert.equal(await frame().getByTestId('change-highlights').evaluate((e) => getComputedStyle(e).position + getComputedStyle(e).pointerEvents), 'fixednone')
  await shot('highlights')
})

await step('a reload keeps the waiting plan and does not apply it', async () => {
  await page.reload()
  await approve().waitFor()
  assert.deepEqual(await fields(), ['Name', 'Email'])
})

const second = await ctx.newPage()
await step('a second tab shows the same waiting plan', async () => {
  await second.goto(`${APP}/genius`)
  await approve(second).waitFor({ timeout: 40_000 })
})

await step('a double press applies once, and says so only when it is saved and shown', async () => {
  const t = Date.now()
  await approve().dblclick()
  await approve().waitFor({ state: 'detached' })
  await waitState(/^Applied/)
  measured.applyToShownMs = Date.now() - t
  assert.deepEqual(await fields(), ['Name', 'Email', 'Status', 'Description', 'Date'])
  assert.equal(Number((await sql(`select count(*)::int as n from crm_modules where name = 'Customers'`))[0].n), 1)
})

await step('the marks go away and the new fields stay, without a refresh', async () => {
  await tabBtn('Preview').click()
  await frame().getByText('Description').first().waitFor()
  assert.equal(await frame().getByTestId('change-mark').count(), 0)
})

await step('the other tab follows and has nothing left to approve', async () => {
  await approve(second).waitFor({ state: 'detached', timeout: 20_000 })
  assert.match(await state(second).innerText(), /Applied/)
})
await second.close()

await step('asking for the same fields again adds nothing', async () => {
  await send(REQUEST)
  await page.getByText(/already/i).last().waitFor()
  assert.deepEqual(await fields(), ['Name', 'Email', 'Status', 'Description', 'Date'])
  assert.equal(await approve().count(), 0)
})

const people = Array.from({ length: 51 }, (_, i) => `person${i + 1}@example.com`)
await step('51 customers with one repeat and one bad entry: every entry is accounted for', async () => {
  await send(`add these customers\n${people.join('\n')}\nPERSON1@example.com\nbroken@`)
  await approve().waitFor()
  const t = await page.getByTestId('list-account').last().innerText()
  assert.match(t, /53 requested/); assert.match(t, /51 valid/); assert.match(t, /1 repeated/); assert.match(t, /1 not usable/)
  assert.ok(await page.getByTestId('sample-row').count() <= 10)
  assert.equal(await count(), 0)
  await shot('list')
})

await step('approving saves all 51, and it is called applied only then', async () => {
  const t = Date.now()
  await approve().click()
  await approve().waitFor({ state: 'detached' })
  assert.doesNotMatch(await state().innerText(), /^(Applied|Completed)/)
  await waitState(/^Applied/)
  measured.add51ToShownMs = Date.now() - t
  assert.equal(await count(), 51)
  assert.match(await page.getByTestId('list-account').last().innerText(), /51 saved and checked/)
})

await step('the menu count follows without a refresh', async () => {
  const t = Date.now()
  await page.waitForFunction(() => /Customers\s*\n?\s*51/.test(document.body.innerText), null, { timeout: 5000 })
  measured.menuAfterAppliedMs = Date.now() - t
})

await step('the same list again adds nobody', async () => {
  await send(`add these customers\n${people.join('\n')}`)
  await page.getByText(/already/i).last().waitFor()
  await page.waitForTimeout(1500)
  assert.equal(await approve().count(), 0)
  assert.equal(await count(), 51)
})

await step('500 customers: a short sample in the chat, a paged table, all of them saved', async () => {
  await send(`add these customers\n${Array.from({ length: 500 }, (_, i) => `big${i + 1}@example.com`).join('\n')}`)
  await approve().waitFor({ timeout: 60_000 })
  assert.ok(await page.getByTestId('sample-row').count() <= 10)
  await page.getByTestId('view-all-changes').last().click()
  const t0 = Date.now()
  await page.getByTestId('change-range').filter({ hasText: /of 500|of 1000/ }).waitFor()
  measured.review500Ms = Date.now() - t0
  assert.equal(await page.getByTestId('change-row').count(), 100)
  await page.getByRole('button', { name: 'Next' }).click()
  assert.match(await page.getByTestId('change-range').innerText(), /^101 to 200/)
  const t = Date.now()
  await approve().click()
  await waitState(/^Applied/, page, 120_000)
  measured.add500ToShownMs = Date.now() - t
  assert.equal(await count(), 551)
})

await step('a wish is answered from the real data, and changes nothing', async () => {
  await send('Clean up my customers')
  await page.getByText(/Customers has 551 records/).last().waitFor()
  assert.equal(await count(), 551)
})

await step('Cancel ends the plan and removes its marks', async () => {
  await send('add phone field in customers')
  await approve().waitFor()
  await card().getByRole('button', { name: 'Cancel' }).click()
  await approve().waitFor({ state: 'detached' })
  await waitState(/Cancelled/)
  assert.ok(!(await fields()).includes('Phone'))
  await tabBtn('Preview').click()
  await page.waitForTimeout(800)
  assert.equal(await frame().getByTestId('change-mark').count(), 0)
})

await step('Discuss only: a change request changes nothing', async () => {
  await page.getByRole('combobox', { name: 'Genius access mode' }).selectOption('read')
  await send('add phone field in customers')
  await page.waitForTimeout(4000)
  assert.equal(await approve().count(), 0)
  assert.ok(!(await fields()).includes('Phone'))
  await page.getByRole('combobox', { name: 'Genius access mode' }).selectOption('full')
})

await step('a failed step is partial, and doing it again makes no copies', async () => {
  await post('/test/chaos', { fail: 'crm_record_write', after: 30, times: 1000 })
  await send(`add these customers\n${Array.from({ length: 60 }, (_, i) => `part${i + 1}@example.com`).join('\n')}`)
  await approve().waitFor()
  await approve().click()
  await page.getByTestId('execution-state').filter({ hasText: /^Partially completed/ }).waitFor({ timeout: 90_000 })
  assert.equal(await count(), 581)
  // what is missing is offered as a plan of its own: exactly the other 30, and one approval for it
  await page.getByText('30 planned items are not there yet').waitFor()
  assert.equal(await approve().count(), 1)
  await shot('partial')
  await post('/test/chaos', { fail: null, after: 0, times: 0 })
  await approve().click()
  await waitState(/^Applied/, page, 90_000)
  assert.equal(await count(), 611)
  assert.equal(Number((await sql(`select count(*)::int as n from (select data->>'email' from crm_records where module_id='customers' and deleted_at is null group by 1 having count(*) > 1) x`))[0].n), 0)
})

await step('no script error on the page', async () => assert.deepEqual(crashes, []))
console.log(`\n${passed} passed, ${failed} failed`)
console.log(`[measure] ${JSON.stringify(measured)}`)
console.log(`refused outside hosts: ${[...outside].join(', ') || 'none'}`)
await browser.close()
process.exit(failed ? 1 : 0)
