/**
 * The list of saved chats in a real browser, on synthetic data with a scripted model. After every action the database is asked which messages
 * are there: only "Delete", after its confirmation, may make the number smaller.
 *   E2E_SCRIPT=tests/browser/history.mjs bash tests/browser/ops.sh
 *   E2E_DB_UP_TO=0999 E2E_SCRIPT=tests/browser/history.mjs bash tests/browser/ops.sh     a database without the chat migrations
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { ready, signIn } from './ready.mjs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.E2E_APP_PORT}`, DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`
const OLD = !!process.env.E2E_DB_UP_TO
const post = async (base, path, body) => (await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })).json()
const sql = (q, params) => post(DB, '/test/sql', { sql: q, params })
const until = async (what, get, ok, ms = 20_000) => { let v; for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) { v = await get(); if (ok(v)) return v } throw new Error(`${what}: still ${JSON.stringify(v)}`) }
let passed = 0, failed = 0
const step = async (name, run) => { try { await run(); passed++; console.log(`ok    ${name}`) } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.stack ?? e).split('\n').slice(0, 9).join('\n      ')}`); await page.screenshot({ path: `/tmp/history-fail-${failed}.png` }).catch(() => {}); for (let i = 0; i < 3; i++) await page.keyboard.press('Escape').catch(() => {}) } }

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })
const local = (c) => c.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
await local(ctx)
await ctx.route('**/api/genius/turn', (r) => { const h = { ...r.request().headers() }; delete h.host; return r.continue({ url: `${API}/api/genius/turn`, headers: h }) })
const page = await ctx.newPage()
page.setDefaultTimeout(12_000)
const crashes = []
page.on('pageerror', (e) => crashes.push(e.message))
await post(API, '/test/script', { classify: 'CHAT', chat: { text: 'A short scripted answer about the pipeline.', firstMs: 50, wordMs: 5, defer: true } })
await signIn(page, APP)
await ready(page)
const [{ id: ws }] = await until('workspace', () => sql('select id from workspaces'), (r) => r.length > 0)

const chatText = () => page.getByTestId('chat-list').innerText().catch(() => '')
const send = async (text) => {
  await page.locator('textarea').last().fill(text)
  await page.keyboard.press('Enter')
  await until('answer', () => page.getByTestId('activity-card').last().getAttribute('data-state').catch(() => 'running'), (s) => s && s !== 'running')
}
const panel = page.getByTestId('chat-history')
const openPanel = async () => { if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Chats', exact: true }).first().click(); await panel.waitFor() }
const closePanel = async () => { await page.keyboard.press('Escape'); await panel.waitFor({ state: 'detached' }) }

if (OLD) await withoutMigrations()
else await withMigrations()
await step('no page error on the way', async () => assert.deepEqual(crashes, []))
console.log(`\n[history${OLD ? ', no chat migrations' : ''}] ${passed} passed, ${failed} failed`)
await browser.close()
process.exit(failed ? 1 : 0)

/** the one old document is the only copy there is: nothing on the page may empty it, replace it or write private words into it */
async function withoutMigrations() {
  const [{ id: me }] = await sql('select id from auth.users')
  const id = `chat_${me.replaceAll('-', '')}`
  const items = [{ id: 'o1', kind: 'user', text: 'the only saved question' }, { id: 'o2', kind: 'assistant', text: 'the only saved answer' }]
  await sql(`insert into crm_objects(workspace_id, kind, id, name, doc, created_by) values ($1, 'studio', $2, 'Genius chat', $3, $4) on conflict (workspace_id, kind, id) do update set doc = excluded.doc`, [ws, id, JSON.stringify({ items }), me])
  const kept = async () => { const [r] = await sql(`select doc, deleted_at from crm_objects where kind = 'studio' and id = $1`, [id]); assert.equal(r.deleted_at, null); assert.deepEqual(r.doc.items, items) }
  await page.reload(); await ready(page)
  await step('without the migrations the saved chat is shown', async () => { await until('chat', chatText, (t) => /the only saved answer/.test(t)); await kept() })
  await step('the panel says what is missing and offers no action on chats', async () => {
    await openPanel()
    await panel.getByText(/1000_genius_private_chats\.sql and 1010_genius_threads\.sql/).waitFor()
    assert.equal(await panel.getByRole('button', { name: 'New chat' }).isDisabled(), true)
    for (const name of [/^Options for/, /Export/]) assert.equal(await page.getByRole('button', { name }).count(), 0)
    assert.equal(await panel.locator('input').count(), 0)
    await closePanel()
  })
  await step('"New chat" is off everywhere and the chat stays', async () => {
    for (const b of await page.getByRole('button', { name: 'New chat', exact: true }).all()) assert.equal(await b.isDisabled(), true)
    assert.match(await chatText(), /the only saved answer/); await kept()
  })
  await step('an address of a chat that cannot exist here changes nothing', async () => {
    await page.goto(`${APP}/genius?w=${ws}&chat=th_doesnotexist01`); await ready(page)
    await until('chat', chatText, (t) => /the only saved answer/.test(t)); await kept()
  })
  await step('a new message is answered, said to be unsaved, kept after a reload, and not written into the shared document', async () => {
    await send('a private question')
    await until('status', () => page.getByTestId('chat-status').getAttribute('data-state').catch(() => null), (s) => s === 'unsaved')
    await kept()
    await page.reload(); await ready(page)
    await until('chat', chatText, (t) => /the only saved answer/.test(t) && /a private question/.test(t)); await kept()
  })
}

async function withMigrations() {
  const count = async () => (await sql('select count(*)::int as n from genius_messages where deleted_at is null'))[0].n
  const threads = () => sql('select id, title, status from genius_threads order by created_at')
  const saved = async (text) => until(`"${text}" stored`, () => sql(`select thread_id from genius_messages where deleted_at is null and role = 'user' and body = $1`, [text]), (r) => r.length === 1).then((r) => r[0].thread_id)
  /** both parts of a turn are stored and nothing more is on its way */
  const settled = async () => { let last = -1, same = 0; return until('settled', async () => { const n = await count(); same = n === last ? same + 1 : 0; last = n; return n }, () => same >= 8) }
  /** runs something that must not lose a message */
  const keeps = async (run) => { const before = await sql('select thread_id, id from genius_messages where deleted_at is null'); await run(); await settled(); const now = new Set((await sql('select thread_id, id from genius_messages where deleted_at is null')).map((m) => `${m.thread_id}/${m.id}`)); assert.deepEqual(before.filter((m) => !now.has(`${m.thread_id}/${m.id}`)), [], 'messages went missing') }
  const address = () => new URL(page.url()).searchParams.get('chat')
  const row = (title) => panel.locator('li').filter({ has: page.getByRole('button', { name: `Options for ${title}`, exact: true }) })
  const option = async (title, name) => { await page.getByRole('button', { name: `Options for ${title}`, exact: true }).click(); await page.getByRole('menuitem', { name, exact: true }).click() }
  const newChat = async () => { await openPanel(); await panel.getByRole('button', { name: 'New chat' }).click(); await panel.waitFor({ state: 'detached' }) }
  let one, two, three

  await step('the first message gives the chat its address', async () => {
    await send('alpha zebra invoice question'); one = await saved('alpha zebra invoice question')
    await until('address', async () => address(), (a) => a === one)
    await settled()
  })
  await step('new chat: the page is empty, the one before is kept and listed', async () => {
    await keeps(async () => {
      await newChat()
      await until('empty', chatText, (t) => !/alpha zebra/.test(t))
      await until('address', async () => address(), (a) => a === null)
      await send('beta giraffe question'); two = await saved('beta giraffe question')
      await until('address', async () => address(), (a) => a === two)
    })
    assert.notEqual(one, two)
    await openPanel(); await row('alpha zebra invoice question').waitFor(); await row('beta giraffe question').waitFor()
  })
  await step('open from the list, then back and forward', async () => {
    await keeps(async () => {
      await openPanel()
      await row('alpha zebra invoice question').locator('[data-row]').click()
      await until('first chat', chatText, (t) => /alpha zebra/.test(t) && !/beta giraffe/.test(t))
      assert.equal(address(), one)
      await page.goBack(); await until('second chat', chatText, (t) => /beta giraffe/.test(t) && !/alpha zebra/.test(t))
      await page.goForward(); await until('first chat', chatText, (t) => /alpha zebra/.test(t) && !/beta giraffe/.test(t))
    })
  })
  await step('open by address, in this tab and in a fresh one, and after a reload', async () => {
    await keeps(async () => {
      await page.goto(`${APP}/genius?w=${ws}&chat=${two}`); await ready(page)
      await until('second chat', chatText, (t) => /beta giraffe/.test(t) && !/alpha zebra/.test(t))
      await page.reload(); await ready(page)
      await until('second chat', chatText, (t) => /beta giraffe/.test(t))
      const tab = await ctx.newPage()
      await tab.goto(`${APP}/genius?w=${ws}&chat=${one}`); await ready(tab)
      await until('first chat', () => tab.getByTestId('chat-list').innerText().catch(() => ''), (t) => /alpha zebra/.test(t) && !/beta giraffe/.test(t))
      await tab.close()
    })
  })
  await step('an address of a chat that is not there says so and shows an own one', async () => {
    await keeps(async () => {
      await page.goto(`${APP}/genius?w=${ws}&chat=th_doesnotexist01`); await ready(page)
      await page.getByText('That chat is not available').waitFor()
      await until('address', async () => address(), (a) => a === one || a === two)
    })
  })
  await step('rename; cancelling changes nothing, and the next message does not undo it', async () => {
    await keeps(async () => {
      await page.goto(`${APP}/genius?w=${ws}&chat=${two}`); await ready(page)
      await until('second chat', chatText, (t) => /beta giraffe/.test(t))
      await openPanel()
      await option('beta giraffe question', 'Rename')
      const box = page.getByRole('dialog', { name: 'Rename chat' })
      await box.locator('input').fill('Never'); await box.getByRole('button', { name: 'Cancel' }).click()
      assert.ok(!(await threads()).some((t) => t.title === 'Never'))
      await option('beta giraffe question', 'Rename')
      await box.locator('input').fill('Quarterly plan'); await box.getByRole('button', { name: 'Rename' }).click()
      await row('Quarterly plan').waitFor()
      await closePanel()
      await send('beta follow up'); await saved('beta follow up')
    })
    assert.equal((await threads()).find((t) => t.id === two).title, 'Quarterly plan')
  })
  await step('search: titles, words in messages, no match; a hit opens its message', async () => {
    await keeps(async () => {
      await openPanel()
      const box = panel.locator('input').first()
      await box.fill('quarterly'); await panel.getByRole('list', { name: 'Chats with this title' }).getByText('Quarterly plan').waitFor()
      await box.fill('nothinglikethis'); await panel.getByText('Nothing found for “nothinglikethis”.').waitFor()
      await box.fill('zebr'); const hits = panel.getByRole('list', { name: 'Messages' }); await hits.locator('mark').first().waitFor()
      assert.equal(await hits.locator('li').count(), 1)
      await hits.locator('[data-row]').first().click()
      await until('first chat', chatText, (t) => /alpha zebra/.test(t))
      assert.equal(address(), one)
    })
  })
  await step('archive and move back; the list opens whole after a search', async () => {
    await keeps(async () => {
      await openPanel(); assert.equal(await panel.locator('input').first().inputValue(), ''); await option('Quarterly plan', 'Archive'); await row('Quarterly plan').waitFor({ state: 'detached' })
      assert.equal((await threads()).find((t) => t.id === two).status, 'archived')
      await panel.getByRole('button', { name: 'Archived', exact: true }).click(); await row('Quarterly plan').waitFor()
      await option('Quarterly plan', 'Move back to recent'); await panel.getByText('No archived chats.').waitFor()
      await panel.getByRole('button', { name: 'Recent', exact: true }).click(); await row('Quarterly plan').waitFor()
      assert.equal((await threads()).find((t) => t.id === two).status, 'active')
    })
  })
  await step('export: JSON has every message, CSV opens as text and holds no formula', async () => {
    await closePanel(); await newChat(); await send('=1+1 is a formula question'); three = await saved('=1+1 is a formula question'); await settled()
    await keeps(async () => {
      await openPanel()
      const get = async (name) => { await page.getByRole('button', { name: 'Export chats', exact: true }).click(); const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name }).click()]); const text = readFileSync(await d.path(), 'utf8'); await until('export over', () => page.getByRole('button', { name: 'Export chats', exact: true }).isEnabled(), Boolean); return text }
      const json = JSON.parse(await get(/JSON/))
      const want = (await sql('select thread_id, id from genius_messages where deleted_at is null')).map((m) => `${m.thread_id}/${m.id}`).sort()
      assert.deepEqual(json.messages.map((m) => `${m.threadId}/${m.id ?? m.item.id}`).sort(), want)
      assert.equal(json.manifest.threads.length, 3)
      const csv = await get(/CSV/)
      assert.match(csv, /alpha zebra invoice question/)
      assert.doesNotMatch(csv, /(^|,)"?=1\+1/m)
    })
  })
  await step('a list or export that fails says so, gives no file and loses nothing', async () => {
    await keeps(async () => {
      await post(DB, '/test/chaos', { fail: 'genius_export_page', after: 0, times: 5 })
      let files = 0; const count1 = () => { files++ }; page.on('download', count1)
      await page.getByRole('button', { name: 'Export chats', exact: true }).click(); await page.getByRole('menuitem', { name: /JSON/ }).click()
      await page.getByText('Export stopped').waitFor(); assert.equal(files, 0); page.off('download', count1)
      await post(DB, '/test/chaos', { fail: null, times: 0 })
      await closePanel()
      await ctx.setOffline(true)
      await openPanel(); await panel.getByRole('alert').waitFor()
      await ctx.setOffline(false)
      await row('Quarterly plan').waitFor()
    })
  })
  await step('offline, "New chat" and opening another keep the unsaved words on the page', async () => {
    await closePanel()
    await keeps(async () => {
      await ctx.setOffline(true)
      await page.locator('textarea').last().fill('written while offline'); await page.keyboard.press('Enter')
      await until('shown', chatText, (t) => /written while offline/.test(t))
      await openPanel(); await panel.getByRole('button', { name: 'New chat' }).click()
      await page.getByText('This chat is not saved yet').first().waitFor()
      assert.match(await chatText(), /written while offline/)
      await ctx.setOffline(false)
      assert.equal(await saved('written while offline'), three)
    })
    if (await panel.isVisible()) await closePanel()
  })
  await step('delete asks first; cancel and Escape keep it', async () => {
    await keeps(async () => {
      await openPanel()
      for (const how of ['cancel', 'escape']) {
        await option('Quarterly plan', 'Delete')
        const box = page.getByRole('dialog', { name: /Delete “Quarterly plan”/ }); await box.waitFor()
        if (how === 'cancel') await box.getByRole('button', { name: 'Cancel' }).click(); else await page.keyboard.press('Escape')
        await box.waitFor({ state: 'detached' })
        await row('Quarterly plan').waitFor()
      }
    })
  })
  await step('a confirmed delete removes that chat only; the open one stays', async () => {
    const others = await sql('select id from genius_messages where thread_id <> $1 and deleted_at is null', [two])
    await option('Quarterly plan', 'Delete'); await page.getByRole('button', { name: 'Delete chat', exact: true }).click()
    await row('Quarterly plan').waitFor({ state: 'detached' }); await settled()
    assert.deepEqual(await sql('select id from genius_messages where thread_id = $1 and deleted_at is null', [two]), [])
    assert.equal((await sql('select id from genius_messages where thread_id <> $1 and deleted_at is null', [two])).length, others.length)
    assert.equal(address(), three)
  })
  await step('deleting the open chat leaves an empty page that does not bring it back', async () => {
    const title = (await threads()).find((t) => t.id === three).title
    await option(title, 'Delete'); await page.getByRole('button', { name: 'Delete chat', exact: true }).click()
    await row(title).waitFor({ state: 'detached' }); await closePanel()
    await until('address', async () => address(), (a) => a !== three)
    await page.waitForTimeout(3000)
    assert.deepEqual(await sql('select id from genius_messages where thread_id = $1 and deleted_at is null', [three]), [])
    await page.goto(`${APP}/genius?w=${ws}&chat=${three}`); await ready(page); await page.getByText('That chat is not available').waitFor()
    await until('the chat that is left', chatText, (t) => /alpha zebra/.test(t))
  })
  await step('narrow screen: the list fits, its rows and options work, and opening closes it', async () => {
    await page.setViewportSize({ width: 375, height: 700 })
    await keeps(async () => {
      await openPanel(); const r = row('alpha zebra invoice question'); await r.waitFor()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the page scrolls sideways')
      // it slides in
      await until('panel inside the screen', () => panel.boundingBox(), (b) => b.x >= 0 && b.x + b.width <= 375, 3000)
      await page.getByRole('button', { name: 'Options for alpha zebra invoice question', exact: true }).click()
      const m = await page.getByRole('menu').boundingBox(); assert.ok(m.x >= 0 && m.x + m.width <= 375, JSON.stringify(m))
      await page.screenshot({ path: '/tmp/history-narrow.png' })
      await page.keyboard.press('Escape')
      if (!(await panel.isVisible())) await openPanel()
      await r.locator('[data-row]').click(); await panel.waitFor({ state: 'detached' })
      await until('chat', chatText, (t) => /alpha zebra/.test(t))
    })
  })
}
