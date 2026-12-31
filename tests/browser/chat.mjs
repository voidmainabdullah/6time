/**
 * Conversation, from the Enter key to the pixels, in a real browser on synthetic data with a scripted model (500 ms to its first word, then a
 * word every 25 ms). The endpoint, sign-in check, routing and database are the real code. Run: E2E_SCRIPT=tests/browser/chat.mjs bash tests/browser/ops.sh
 *   MEASURE=1   only print the timings (used to compare with an older checkout); no assertions
 */
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { ready, signIn } from './ready.mjs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.E2E_APP_PORT}`, DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`
const MEASURE = process.env.MEASURE === '1'
const post = async (base, path, body) => (await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })).json()
const ANSWER = 'A CRM keeps every customer, deal and task in one place so nothing gets lost along the way.'
const model = (o = {}) => post(API, '/test/script', { classify: 'CHAT', ...o, chat: { text: ANSWER, firstMs: 500, wordMs: 25, defer: true, ...o.chat } })
const asked = async () => (await (await fetch(`${API}/test/asked`)).json()).map((a) => a.what)
const field = (id, label, type = 'shortText', extra = {}) => ({ id, name: id, label, type, order: 0, ...extra })
let failed = 0, passed = 0, net = 0
const step = async (name, run) => { if (MEASURE) return; try { await run(); passed++; console.log(`ok    ${name}`) } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.stack ?? e).split('\n').slice(0, 8).join('\n      ')}`) } }

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
await ctx.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
let turns = 0, lastHeaders = {}
await ctx.route('**/api/genius/turn', async (r) => { turns++; const h = { ...r.request().headers() }; lastHeaders = h; delete h.host; if (net) await new Promise((x) => setTimeout(x, net)); return r.continue({ url: `${API}/api/genius/turn`, headers: h }) })
const page = await ctx.newPage()
// when each piece of an answer reaches the page, read beside the app: what was delivered, whatever was drawn of it
await page.addInitScript(() => {
  const real = window.fetch
  window.fetch = async (...a) => {
    const res = await real(...a)
    if (!String(a[0]?.url ?? a[0]).includes('/api/genius/turn') || !res.body) return res
    const [mine, theirs] = res.body.tee(), wire = (window.__wire = { at: [], text: '' })
    void (async () => { let rest = ''; for await (const c of mine.pipeThrough(new TextDecoderStream())) { rest += c; const lines = rest.split('\n'); rest = lines.pop(); const d = lines.filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.t === 'delta'); if (d.length) { wire.at.push(Math.round(performance.now())); wire.text += d.map((e) => e.text).join('') } } })().catch(() => {})
    return new Response(theirs, { status: res.status, headers: res.headers })
  }
})
page.setDefaultTimeout(20_000)
const crashes = []
page.on('pageerror', (e) => crashes.push(e.message))
await signIn(page, APP)
await ready(page)
await page.waitForTimeout(1500)

const chatNew = async () => { await page.getByRole('button', { name: 'New chat', exact: true }).first().click().catch(() => {}); await page.waitForTimeout(1200) }
/** everything on the page's own clock, checked on every frame */
const send = async (text, { wait = 30_000 } = {}) => {
  await page.locator('textarea').last().fill(text)
  await page.evaluate((limit) => {
    const say = () => [...document.querySelectorAll('[data-testid=chat-list] > div.max-w-full')].map((e) => e.innerText).join('\n')
    const cards = () => [...document.querySelectorAll('[data-testid=activity-card]')]
    const users = () => document.querySelectorAll('[data-testid=user-message]').length
    window.__turn = new Promise((done) => addEventListener('keydown', () => {
      const t = performance.now(), before = say(), u0 = users(), c0 = cards().length, out = { labels: [], sizes: [], frames: [] }
      const at = () => Math.round(performance.now() - t)
      window.__wire = undefined
      const look = () => {
        out.frames.push(at())
        if (out.message === undefined && users() > u0) out.message = at()
        const mine = cards().slice(c0).at(-1)
        if (mine) { out.indicator ??= at(); const l = mine.innerText.split('\n')[0].replace(/ · .*$/, ''); if (out.labels.at(-1) !== l) out.labels.push(l) }
        const s = say()
        if (s !== before && s.length !== out.sizes.at(-1)) { out.first ??= at(); out.sizes.push(s.length) }
        const over = mine && mine.dataset.state !== 'running'
        if (over || at() > limit) { out.done = at(); out.state = mine?.dataset.state; out.lane = mine?.dataset.lane; out.text = say().slice(before.length); out.wire = window.__wire?.at.map((x) => Math.round(x - t)) ?? []; out.sent = window.__wire?.text ?? ''; return done(out) }
        requestAnimationFrame(look)
      }
      requestAnimationFrame(look)
    }, { once: true, capture: true }))
  }, wait)
  await page.keyboard.press('Enter')
  const r = await page.evaluate(() => window.__turn)
  await page.waitForTimeout(700)
  // what stays on screen once everything is drawn
  r.final = await page.evaluate(() => [...document.querySelectorAll('[data-testid=conversational-response]')].at(-1)?.innerText.replace(/\s+/g, ' ').trim() ?? '')
  return r
}
const brief = (r) => ({ message: r.message, indicator: r.indicator, first: r.first, done: r.done })
const show = (name, r, calls) => console.log(`[chat] ${JSON.stringify({ name, ...brief(r), ...(calls ? { calls } : {}) })}`)
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]

/** the messages of the incidents; Discuss Only as it was */
const discuss = async (on) => { const s = page.getByRole('combobox', { name: 'Genius access mode' }).first(); await s.selectOption(on ? 'read' : 'full'); assert.equal(await s.inputValue(), on ? 'read' : 'full') }
const all = []
const talk = async (name, text, o = {}) => { await model(o); const r = await send(text); const calls = await asked(); show(name, r, calls); all.push({ ...r, name }); return { r, calls } }
const plain = ({ r, calls }, answer = ANSWER) => {
  const seen = JSON.stringify({ wire: r.wire, frames: r.frames, sizes: r.sizes })
  // delivery first: many pieces, spread over the time the model took, every word once; only then how it was drawn
  assert.ok(r.wire.length >= 4 && r.wire.at(-1) - r.wire[0] > 150, `not delivered piece by piece: ${seen}`)
  assert.equal(r.sent, answer, 'the text that was delivered'); assert.equal(r.final, answer, 'the text on screen')
  assert.deepEqual(calls, ['chat'], 'one model call')
  assert.equal(r.state, 'done'); assert.equal(r.lane, 'chat')
  // in the same drawing as the message. The 100 ms limit is held by the median of all turns below: one drawing on a busy machine says nothing
  // about the app (on 27 Dec 2026 the same code took 45 to 162 ms), so a single turn only has a ceiling
  assert.ok(r.indicator - r.message <= 17, `message after ${r.message} ms, indicator only after ${r.indicator} ms`)
  assert.ok(r.indicator <= 250, `indicator after ${r.indicator} ms`)
  assert.ok(r.sizes.length >= 4, `text grew ${r.sizes.length} times: ${seen}`)
  assert.ok(r.done - r.first > 150, 'text was on screen before the end')
  assert.ok(!r.labels.some((l) => /Understanding|Analy|Planning|Thinking/i.test(l)), r.labels.join(' | '))
  assert.match(r.labels.at(-1), /^Answered in/)
}

for (const on of [false, true]) {
  const tag = `empty workspace, Discuss Only ${on ? 'on' : 'off'}`
  for (const text of ['Hello', 'heuy bropoo', 'exalin me categories of bnest crm']) {
    // The same access selector is available from the first message.
    await chatNew()
    await discuss(on)
    const out = await talk(`${tag}: ${text}`, text)
    await step(`${tag}: "${text}" is one call, one line, streamed`, async () => plain(out))
    if (text === 'heuy bropoo') { const o = await talk(`${tag}: follow-up`, 'itna slow kyun tha?'); await step(`${tag}: a follow-up in the same chat`, async () => plain(o)) }
  }
}

await post(DB, '/test/seed', { modules: [{ id: 'customers', name: 'Customers', fields: [field('name', 'Name'), field('city', 'City', 'shortText', { order: 1 })] }, { id: 'deals', name: 'Deals', fields: [field('title', 'Title')] }] })
// RELOADS=20: only the first question after a reload, again and again: what arrived, what was drawn, and how long the page drew nothing
if (process.env.RELOADS) {
  const rows = []
  for (let i = 0; i < Number(process.env.RELOADS); i++) {
    await page.reload(); await ready(page); await page.waitForTimeout(Number(process.env.SETTLE ?? 1500))
    if (process.env.DISCUSS !== '0') await discuss(true)
    const { r } = await talk(`reload ${i + 1}`, `exalin me categories of bnest crm ${i + 1}`)
    const from = r.wire[0], during = r.frames.filter((f) => f >= from), gap = Math.max(...during.map((f, n) => (n ? f - during[n - 1] : 0)))
    rows.push({ wire: r.wire.length, span: r.wire.at(-1) - r.wire[0], drawn: r.sizes.length, frames: during.length, gap, whole: r.sent === ANSWER && r.final === ANSWER })
    console.log(`[reload] ${JSON.stringify(rows.at(-1))}`)
  }
  const few = rows.filter((r) => r.drawn < 4)
  console.log(`[reload] ${rows.length} runs, ${few.length} drew fewer than 4 pieces; least delivered ${Math.min(...rows.map((r) => r.wire))} pieces; whole text ${rows.filter((r) => r.whole).length}`)
  await browser.close(); process.exit(0)
}
await page.reload(); await ready(page); await page.waitForTimeout(1500)
await discuss(true)
// Right after a reload the page has stretches of 100 to 200 ms in which it draws nothing (it is still loading its parts), and a short answer
// is over in 425 ms: that left 3 drawings although all pieces had arrived. A longer answer is judged by the same limits, and by more
const LONG = Array.from({ length: 4 }, (_, i) => `Part ${i + 1}: ${ANSWER}`).join(' ')
const pop = await talk('populated workspace, after a reload: categories of bnest crm', 'exalin me categories of bnest crm', { chat: { text: LONG } })
await step('a populated workspace does not turn a general question into an analysis of it', async () => { plain(pop, LONG); assert.ok(pop.r.wire.length >= 16 && pop.r.sizes.length >= 8, `${pop.r.wire.length} pieces, drawn ${pop.r.sizes.length} times`); assert.doesNotMatch(pop.r.text, /Customers|Deals/) })
await discuss(false)
const read = await talk('a question about their own records', 'Show my customers', { classify: 'READ' })
await step('a question about their own records still goes to the workspace', async () => { assert.notEqual(read.r.lane, 'chat'); assert.ok(!read.calls.includes('chat')) })

const more = []
for (let i = 0; i < 12; i++) { const { r } = await talk(`warm ${i + 1}`, `Explain lead scoring, part ${i + 1}`); more.push(r) }
console.log(`[chat] warm, ${more.length} turns, model first word at 500 ms: ${JSON.stringify({ indicator: med(more.map((r) => r.indicator)), first: med(more.map((r) => r.first)), firstMax: Math.max(...more.map((r) => r.first)), done: med(more.map((r) => r.done)) })}`)
await step('the message and what Genius is doing are on screen within 100 ms (median of every turn so far)', async () => {
  const at = all.map((r) => r.indicator)
  assert.ok(at.length >= 20 && at.every(Number.isFinite), at.join(' ')); assert.ok(med(at) <= 100, `median ${med(at)} ms of ${at.join(' ')}`)
})

net = 800
const cdp = await ctx.newCDPSession(page)
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
const slow = await talk('slow network (+800 ms) and a 4x slower processor', 'What is a sales funnel?')
await step('on a slow network and phone-like processor it still says what it is waiting for', async () => { assert.deepEqual(slow.calls, ['chat']); assert.ok(slow.r.labels.some((l) => /Connecting to Genius/.test(l)), slow.r.labels.join(' | ')); assert.equal(slow.r.state, 'done') })
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }); net = 0

await step('an answer that breaks off stays, is marked incomplete, and "Try again" finishes it', async () => {
  await model({ chat: { cutAfter: 6 } })
  const r = await send('What is churn?')
  assert.match(r.text, /A CRM keeps every customer, deal/)
  await page.getByTestId('incomplete-response').waitFor()
  assert.deepEqual(await asked(), ['chat'])
  await model()
  await page.getByTestId('retry-response').last().click()
  await page.getByText('lost along the way').last().waitFor()
  await page.getByTestId('incomplete-response').waitFor({ state: 'detached' })
})

/** "Copy diagnostics" on the newest card, read back from the clipboard: the stages must add up to the total and hold nothing private */
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: APP })
const copied = async () => {
  const card = page.getByTestId('activity-card').last(), button = card.getByTestId('copy-diagnostics')
  if (!(await button.count())) await card.getByRole('button', { expanded: false }).first().click()
  await button.click()
  await card.getByRole('button', { name: 'Diagnostics copied' }).waitFor()
  const text = await page.evaluate(() => navigator.clipboard.readText())
  const rows = text.split('Stages, one after the other\n')[1].split('\n\n')[0].split('\n').map((l) => [l.slice(2, 56).trim(), Number(/(\d+) ms$/.exec(l)[1])])
  const total = rows.pop()[1], of = Object.fromEntries(rows)
  assert.equal(rows.reduce((n, r) => n + r[1], 0), total, text)
  assert.doesNotMatch(text, /@|https?:|\?|eyJ|Bearer|synthetic|sales funnel|churn|pipeline review/i)
  return { text, total, of }
}
await step('Copy diagnostics: a finished answer, with every part of its time', async () => {
  await model(); await send('What is a pipeline review?')
  const { text, total, of } = await copied()
  console.log(text.replace(/^/gm, '      | '))
  assert.match(text, /Status: completed/); assert.match(text, /Request ID: req_/); assert.match(text, /Network: DNS/)
  // the stages change when the page hears of it: while it is busy drawing the message, "decided" is heard up to about 100 ms late and that part of
  // the model's 500 ms is counted as deciding. Together they must hold all of it, and most of it must be under the model's name
  const deciding = of['Server deciding what the message is'] ?? 0, thinking = of['AI model (and any data it read) to the first words']
  assert.ok(deciding + thinking >= 450, `the scripted model takes 500 ms: ${deciding} + ${thinking}`); assert.ok(thinking >= 300 && thinking > 2 * deciding, `${thinking} for the model, ${deciding} for deciding`)
  assert.ok(of.Unaccounted <= Math.max(60, total * 0.05), `unaccounted ${of.Unaccounted} of ${total}`)
})
await step('Copy diagnostics: while it is still running', async () => {
  await model({ chat: { firstMs: 4000 } })
  await page.locator('textarea').last().fill('What is a pipeline review, in short?'); await page.keyboard.press('Enter'); await page.waitForTimeout(1500)
  const { text, total } = await copied()
  assert.match(text, /Status: in progress/); assert.ok(total >= 1000 && total < 4000, `${total}`)
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid=activity-card]')].at(-1).dataset.state !== 'running')
})
await step('Copy diagnostics: a request that failed', async () => {
  const fail = (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"ok":false,"code":"server_error","message":"x"}' })
  await ctx.route('**/api/genius/turn', fail)
  try { await send('What is churn, again?'); assert.match((await copied()).text, /Status: failed/) } finally { await ctx.unroute('**/api/genius/turn', fail) }
})
await step('an expired session renewed in 2 s is shown as sign-in time, with one renewal, and not as the model or the server', async () => {
  let renewals = 0
  const slow = async (r) => { renewals++; await new Promise((x) => setTimeout(x, 2000)); return r.continue() }
  // the server refuses the token once, as for one that has just run out
  let refused = 0
  const refuse = (r) => (refused++ ? r.fallback() : r.fulfill({ status: 401, contentType: 'application/json', body: '{"ok":false,"code":"unauthorized","message":"x"}' }))
  await ctx.route('**/auth/v1/token**', slow); await ctx.route('**/api/genius/turn', refuse)
  try {
    await model(); const r = await send('What is churn, once more?'); assert.equal(r.state, 'done')
    const { text, of } = await copied()
    assert.equal(renewals, 1); assert.match(text, /token refused 1/)
    assert.ok(of['Renewing the sign-in after that'] >= 1900, text); assert.match(text, /Sign-in service: 1 finished request/)
  } finally { await ctx.unroute('**/auth/v1/token**', slow); await ctx.unroute('**/api/genius/turn', refuse) }
})

/** the sign-in service stops answering: what the 25 seconds may have been */
const stuck = async (secondsLeft) => {
  await ctx.route('**/auth/v1/token**', () => { /* never answered */ })
  await page.evaluate((s) => { for (const k of Object.keys(localStorage)) if (/^sb-.*-auth-token$/.test(k)) { const v = JSON.parse(localStorage.getItem(k)); v.expires_at = Math.floor(Date.now() / 1000) + s; localStorage.setItem(k, JSON.stringify(v)) } }, secondsLeft)
}
await step('a token that is about to expire is used while its renewal hangs', async () => {
  await stuck(60)
  // the app hears of the session through the library's own event, as after a refresh
  await page.evaluate(async () => { const m = await import('/src/genius/auth/authStore.ts'); const { data } = await Promise.race([m.getSupabase().auth.getSession(), new Promise((r) => setTimeout(() => r({ data: {} }), 1500))]); return !!data.session })
  await model()
  const r = await send('What is retention?')
  show('renewal hangs, token still good', r)
  assert.equal(r.state, 'done'); assert.ok(r.first < 2500, `first text after ${r.first} ms`)
})
await ctx.unroute('**/auth/v1/token**')

await step('no page errors', async () => assert.deepEqual(crashes, []))
console.log(`[chat] turns sent ${turns}; slow-turn header last sent: ${'x-genius-timings' in lastHeaders}`)
if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/chat.png` })
if (!MEASURE) console.log(`${passed} passed, ${failed} failed`)
await browser.close()
process.exit(failed ? 1 : 0)
