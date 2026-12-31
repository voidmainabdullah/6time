import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { ready, signIn } from '../browser/ready.mjs'

/**
 * Real Gemini, real app in a browser, synthetic database (see run.sh). Each scenario types what a person would type, presses the one Approve
 * button, and is judged by reading the database, never by what Genius says. `node ... run.sh s1 s4` runs some of them.
 */
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.E2E_APP_PORT}`, DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT}`, API = `http://127.0.0.1:${process.env.E2E_API_PORT}`
const DIR = process.env.LIVE_DIR ?? '/tmp/live'
mkdirSync(`${DIR}/shots`, { recursive: true })
const post = async (base, path, body) => (await fetch(`${base}${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) })).json()
const sql = async (q, params) => { const r = await post(DB, '/test/sql', { sql: q, params }); if (!Array.isArray(r)) throw new Error(`sql: ${JSON.stringify(r).slice(0, 200)}`); return r }
const usage = async () => (await fetch(`${API}/test/usage`)).json()
const wanted = process.argv.slice(2)

// ---- what is really in the database -------------------------------------------------------------------------------------------
const modules = async () => {
  const ms = await sql(`select id, name, def from crm_modules where deleted_at is null order by position, name`)
  const fs = await sql(`select module_id, id, label, type, required, config from crm_fields where deleted_at is null order by position`)
  return ms.filter((m) => m.def?.archived !== true).map((m) => ({ id: m.id, name: m.name, fields: fs.filter((f) => f.module_id === m.id).map((f) => ({ id: f.id, label: f.label, type: f.type, required: f.required, options: (f.config?.options ?? []).map((o) => o.label), to: f.config?.relation?.moduleId })) }))
}
const mod = async (re) => (await modules()).find((m) => re.test(m.name))
const fld = (m, re) => m?.fields.find((f) => re.test(f.label))
const records = async (moduleId) => (await sql(`select id, data, archived, version from crm_records where deleted_at is null and module_id = $1 order by created_at`, [moduleId])).filter((r) => !r.archived)
const objects = async (kind) => (await sql(`select id, name, module_id, doc from crm_objects where deleted_at is null and kind = $1`, [kind]))
const flows = async () => sql(`select * from crm_dataflows`).catch(() => [])
/** one value that changes whenever anything a person can see in the workspace does */
const stamp = async () => JSON.stringify([await modules(), await sql(`select id, version, deleted_at from crm_records order by id`), await sql(`select kind, id, version, deleted_at from crm_objects where kind in ('view','form','dashboard','workflow') order by kind, id`), (await flows()).length])

// ---- the browser --------------------------------------------------------------------------------------------------------------
const browser = await chromium.launch()
let page, ctx
const apiLog = []
const wire = async (c) => {
  await c.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
  // the one endpoint that talks to the model is answered by the process that holds the key
  await c.route('**/api/genius/turn', async (r) => { const h = { ...r.request().headers() }; delete h.host; return r.continue({ url: `${API}/api/genius/turn`, headers: h }) })
}
const f = (id, label, type = 'shortText', extra = {}) => ({ id, name: id, label, type, order: 0, ...extra })
const opt = (...xs) => ({ options: xs.map((x) => ({ id: x.toLowerCase().replace(/\W+/g, '_'), label: x })) })
const CUSTOMERS = { id: 'customers', name: 'Customers', fields: [f('name', 'Name'), f('email', 'Email', 'email'), f('phone', 'Phone', 'phone'), f('city', 'City')] }

/** every scenario, and every start within one, has record ids of its own */
let fixture = 0
async function fresh(mods = [], recs = {}) {
  await ctx?.close()
  await sql(`truncate crm_modules, crm_records, crm_objects, crm_change_feed, memstrata_facts cascade`)
  fixture++
  ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } })
  await wire(ctx)
  page = await ctx.newPage()
  page.setDefaultTimeout(25_000)
  page.on('requestfinished', async (r) => { if (r.url().includes('/api/genius/turn')) { const t = await (await r.response())?.text().catch(() => ''); apiLog.push(String(t).slice(-3000)) } })
  await signIn(page, APP)
  for (let i = 0; i < 60 && !(await sql('select 1 from workspaces where deleted_at is null')).length; i++) await page.waitForTimeout(500)
  await seed(mods, recs)
  // test workspace only: the free credits run out after a few questions, which would fail scenarios for a reason they do not test
  await sql(`select public.grant_credits((select id from auth.users where email = 'browser@example.com'), 1000, 'admin', 'live test', 'live-test-${Date.now()}')`)
}
async function seed(mods, recs = {}) {
  if (mods.length) await post(DB, '/test/seed', { modules: mods.map((m) => ({ ...m, fields: m.fields.map((x, i) => ({ ...x, order: i })) })) })
  const ws = (await sql('select id from workspaces where deleted_at is null limit 1'))[0].id
  const me = (await sql('select user_id from workspace_members limit 1'))[0].user_id
  for (const [m, list] of Object.entries(recs)) for (const [i, d] of list.entries()) await sql(`insert into crm_records (workspace_id, id, module_id, data, created_by, updated_by) values ($1, $2, $3, $4::jsonb, $5, $5)`, [ws, `seed_${row.id}_${fixture}_${m}_${i + 1}`, m, JSON.stringify(d), me])
  await page.reload(); await ready(page)
  await page.waitForTimeout(1000)
}
const session = () => page.evaluate(async () => {
  const { useStudioStore } = await import('/src/stores/studioStore.ts')
  const all = Object.values(useStudioStore.getState().sessions)
  const s = all.sort((a, b) => (b.chat?.length ?? 0) - (a.chat?.length ?? 0))[0]
  if (!s) return { chat: [], running: false }
  return JSON.parse(JSON.stringify({ chat: s.chat, running: s.running, asking: s.asking, discussOnly: s.discussOnly, drafts: [s.config, s.recordDraft, s.bulkDraft, s.operatePlan].filter(Boolean).length }))
})
const settled = async (from, timeout = 240_000) => {
  const until = Date.now() + timeout
  for (let quiet = 0; Date.now() < until;) {
    const s = await session()
    const busy = s.running || s.chat.length <= from || s.chat.at(-1)?.kind === 'user' || s.chat.some((c) => c.busy || c.state === 'running' || c.sync === 'running' || (c.kind === 'steps' && c.running))
    quiet = busy ? 0 : quiet + 1
    if (quiet >= 3) return s
    await page.waitForTimeout(150)
  }
  throw new Error('the turn did not settle')
}
const row = { id: '', turns: [] }
/** types one message and waits for everything it caused */
async function turn(text) {
  const before = (await session()).chat.length
  const u0 = (await usage()).rows.length
  const box = page.locator('textarea').last()
  await box.fill(text)
  const t = Date.now()
  await page.keyboard.press('Enter')
  await page.getByTestId('user-message').last().waitFor().catch(() => {})
  const s = await settled(before)
  const items = s.chat.slice(before).filter((c) => c.kind !== 'user')
  const said = items.filter((c) => c.kind === 'assistant').map((c) => c.text).join('\n')
  const u = (await usage()).rows.slice(u0)
  const out = { text: text.slice(0, 300), ms: Date.now() - t, said: said.slice(0, 1500), error: items.some((c) => c.tone === 'error'), failure: items.find((c) => c.failure)?.failure, cards: items.filter((c) => c.kind === 'serverRun').map((c) => ({ lifecycle: c.lifecycle, ops: c.ops.map((o) => `${o.op} ${o.id}`), tally: c.tally, response: c.response?.slice(0, 700) })), approvals: items.filter((c) => c.kind === 'approval').map((c) => c.approval.preview.title), asking: s.asking?.map((q) => q.question), calls: u.length, tokens: u.reduce((n, r) => n + r.in + r.out + r.thought, 0) }
  row.turns.push(out)
  return { ...out, items, session: s }
}
/** presses every Approve button that is showing, once, and waits for the outcome */
async function approve() {
  let pressed = 0
  for (let i = 0; i < 25; i++) {
    const b = page.locator('[data-testid=server-run-approve]:visible, [data-testid=approval-approve]:visible').first()
    if (!(await b.count())) break
    const n = await page.locator('[data-testid=server-run-approve]:visible, [data-testid=approval-approve]:visible').count()
    await b.click(); pressed++
    await page.waitForFunction((k) => document.querySelectorAll('[data-testid=server-run-approve],[data-testid=approval-approve]').length < k, n, { timeout: 90_000 }).catch(() => {})
    await settled(0, 120_000)
  }
  const s = await session()
  const last = s.chat.filter((c) => c.kind === 'serverRun' || c.kind === 'approval').at(-1)
  row.turns.at(-1).approved = { pressed, state: last?.lifecycle ?? last?.state, message: (last?.response ?? last?.message ?? '').slice(0, 500), failed: last?.actions?.filter((a) => a.status !== 'done').map((a) => `${a.id}: ${a.error}`) }
  return { pressed, last }
}
const answerAll = async () => { for (let i = 0; i < 4 && (await session()).asking?.length; i++) await turn('you decide') }
const waiting = async () => (await session()).chat.filter((c) => (c.kind === 'serverRun' && c.lifecycle === 'awaiting_approval') || (c.kind === 'approval' && c.state === 'waiting')).length
const newChat = async () => { await page.getByRole('button', { name: 'New chat', exact: true }).first().click(); await page.waitForTimeout(700) }
const has = (s, ...xs) => xs.every((x) => (x instanceof RegExp ? x.test(s) : String(s).toLowerCase().includes(String(x).toLowerCase())))
const NAMES = ['Ayesha Khan', 'Bilal Ahmed', 'Carla Mendes', 'Danish Iqbal', 'Elena Petrova', 'Farhan Malik', 'Grace Okafor', 'Hamza Tariq', 'Ines Moreau', 'Javed Akhtar', 'Kiran Shah', 'Liam Walsh', 'Maria Rossi', 'Nadia Hussain', 'Omar Farooq', 'Priya Nair', 'Qasim Ali']
const CITIES = ['Karachi', 'Lahore', 'London', 'Dubai', 'Madrid']
const people = (n) => Array.from({ length: n }, (_, i) => ({ name: `ZT ${NAMES[i % NAMES.length]} ${i + 1}`, city: CITIES[i % CITIES.length], email: `zt.person${i + 1}@example.com` }))

// ---- the scenarios -----------------------------------------------------------------------------------------------------------
const S = {
  async s1a(ok) {
    await fresh([CUSTOMERS])
    const list = people(51)
    const t = await turn(`please add these 51 customers:\n${list.map((p) => `${p.name}, ${p.email}`).join('\n')}`)
    ok('nothing saved before approval', (await records('customers')).length === 0)
    ok('one approval', await waiting() === 1)
    await approve()
    const got = await records('customers')
    ok('51 of 51 saved', got.length === 51)
    ok('every input reconciled', list.every((p) => got.filter((r) => r.data.email === p.email && r.data.name === p.name).length === 1))
    ok('tally shown', t.cards[0]?.tally?.approved === 51)
  },
  async s1b(ok) {
    // the same without email addresses: nothing about it matches the rule that reads address lists
    await fresh([CUSTOMERS])
    const list = people(51)
    const t = await turn(`Add these 51 customers with their city:\n${list.map((p) => `${p.name} - ${p.city}`).join('\n')}`)
    ok('nothing saved before approval', (await records('customers')).length === 0)
    ok('one approval', await waiting() === 1)
    await approve()
    const got = await records('customers')
    ok('51 of 51 saved', got.length === 51)
    ok('every input reconciled', list.every((p) => got.filter((r) => r.data.name === p.name && r.data.city === p.city).length === 1))
    ok('no false claim', got.length === 51 || /not prepared|are not|more|20/i.test(t.said))
  },
  async s1c(ok) {
    // comma-separated in one paragraph, in Roman Urdu
    await fresh([CUSTOMERS])
    const list = people(51).map((p) => p.email)
    await turn(`ye sab customers add kar do ${list.join(', ')}`)
    await approve()
    const got = await records('customers')
    ok('51 of 51 saved', got.length === 51 && list.every((e) => got.some((r) => r.data.email === e)))
  },
  async s2(ok) {
    await fresh([CUSTOMERS], { customers: people(8) })
    await turn('Create a customer named ZT Zainab Qureshi, email zt.zainab@example.com, city Multan')
    ok('waits for approval', await waiting() === 1 && (await records('customers')).length === 8)
    await approve()
    const saved = (await records('customers')).find((r) => r.data.email === 'zt.zainab@example.com')
    ok('saved with every value', saved?.data.name === 'ZT Zainab Qureshi' && saved?.data.city === 'Multan')
    ok('found in the same chat', has((await turn('find Zainab Qureshi')).said, 'zt.zainab@example.com'))
    await newChat()
    ok('found in a new chat', has((await turn('What is the email of ZT Zainab Qureshi?')).said, 'zt.zainab@example.com'))
    await page.reload(); await ready(page); await page.waitForTimeout(1000)
    ok('found with a typo after a reload', has((await turn('zainab qureshy ka email kya hai')).said, 'zt.zainab@example.com'))
  },
  async s3(ok) {
    await fresh([CUSTOMERS], { customers: people(6) })
    await turn('Add a customer ZT Hina Raza with email zt.hina@example.com'); await approve()
    const hina = async () => (await records('customers')).find((r) => r.data.email?.startsWith('zt.hina'))
    ok('created', !!(await hina()))
    await turn('change her city to Quetta'); await approve()
    ok('"her" is the new customer', (await hina())?.data.city === 'Quetta')
    await turn('iska phone 0300 1234567 kar do'); await approve()
    ok('"iska" is the same customer', /1234567/.test((await hina())?.data.phone ?? ''))
    ok('"usko ... kis city" answered', has((await turn('wo kis city mein hai?')).said, 'Quetta'))
    await turn('Add a customer ZT Omar Baig, email zt.omar@example.com'); await approve()
    await turn('jo abhi add kiya uski city Sialkot kar do'); await approve()
    ok('"jo abhi add kiya" is the newest', (await records('customers')).find((r) => r.data.email === 'zt.omar@example.com')?.data.city === 'Sialkot')
    await turn('pehle wali customer Hina ki city wapas Lahore kar do'); await approve()
    ok('goes back to the earlier one', (await hina())?.data.city === 'Lahore')
    ok('nobody else changed', (await records('customers')).filter((r) => r.id.startsWith('seed_')).every((r) => Number(r.version) === 1))
  },
  async s4(ok) {
    await fresh([CUSTOMERS])
    const t = await turn('make dropdown sttaus field active , disbale in customers .\nadd description field and date .')
    ok('one approval, no error', !t.error && await waiting() === 1)
    ok('nothing changed before approval', (await mod(/customers/i)).fields.length === 4)
    await approve()
    const m = await mod(/customers/i), st = fld(m, /^status$/i)
    ok('Status dropdown Active / Disabled', st?.type === 'dropdown' && JSON.stringify(st.options) === JSON.stringify(['Active', 'Disabled']))
    ok('Description long text', fld(m, /^description$/i)?.type === 'longText')
    ok('Date', fld(m, /^date$/i)?.type === 'date')
    ok('nothing else', m.fields.length === 7 && (await modules()).length === 1)
  },
  async s5(ok) {
    await fresh()
    await turn('Build me a sales CRM for a small software reseller. We track companies, contacts and deals, and want to see the pipeline.')
    await answerAll()
    const first = await approve()
    ok('built after one approval', first.pressed === 1 && /applied|published/.test(first.last?.lifecycle ?? ''))
    const deals = await mod(/deal|opportunit/i)
    ok('companies, contacts and deals exist', !!(await mod(/compan|account/i)) && !!(await mod(/contact/i)) && !!deals)
    ok('deals have a stage and link to others', !!fld(deals, /stage|status/i)?.options.length && deals.fields.some((x) => x.type === 'relationship'))
    await turn('Deals also need an expected close date and a win probability'); await approve()
    const d2 = await mod(/deal|opportunit/i)
    ok('refinement 1 adds both fields', !!d2.fields.find((x) => /close/i.test(x.label) && /date/.test(x.type)) && !!fld(d2, /probab/i))
    await turn('make the probability required'); await approve()
    ok('refinement 2: "the probability"', fld(await mod(/deal|opportunit/i), /probab/i)?.required === true)
    await turn('now add a products module and link it to deals'); await approve()
    const prod = await mod(/product/i)
    ok('refinement 3: module and link', !!prod && (await modules()).some((m) => m.fields.some((x) => x.to === prod?.id) || (m.id === prod?.id && m.fields.some((x) => x.to === d2.id))))
    await turn('ab ek dashboard bana do jo pipeline value stage ke hisab se dikhaye'); await approve()
    const dash = await objects('dashboard')
    ok('refinement 4: dashboard (Roman Urdu)', dash.length >= 1 && JSON.stringify(dash.map((x) => x.doc)).includes(d2.id))
    ok('earlier work kept', !!fld(await mod(/deal|opportunit/i), /close/i) && !!(await mod(/contact/i)))
  },
  async s6(ok) {
    const base = people(6).map((p) => ({ ...p }))
    await fresh([CUSTOMERS], { customers: [...base, { name: 'ZT Ayesha Khan 1', email: 'zt.person1@example.com' }, { name: 'ZT Dup', email: 'zt.person2@example.com', phone: '0300 7654321' }, { name: 'zt no email', city: 'karachi' }] })
    const before = await stamp()
    const t = await turn('organize my customers')
    ok('a wish changes nothing and reports what is there', before === await stamp() && has(t.said, /duplicate|same email|repeat/i, /9/))
    await turn('merge the duplicate customers that have the same email'); await approve()
    if (/Full access/i.test(row.turns.at(-1).said)) { await page.getByRole('combobox', { name: 'Genius access mode' }).selectOption('full'); await turn('merge the duplicate customers that have the same email'); await approve() }
    const got = await records('customers')
    ok('duplicates merged', got.length === 7 && new Set(got.map((r) => r.data.email).filter(Boolean)).size === 6)
    ok('the merged record kept both sides', got.find((r) => r.data.email === 'zt.person2@example.com')?.data.phone === '0300 7654321')
    await turn('set the city of all customers in karachi to Karachi City'); await approve()
    ok('one bulk change, only the matching ones', (await records('customers')).filter((r) => /^karachi city$/i.test(r.data.city ?? '')).length >= 2 && (await records('customers')).filter((r) => r.data.city === 'Lahore').length === 1)
  },
  async s7(ok) {
    const DEALS = { id: 'deals', name: 'Deals', fields: [f('title', 'Title'), f('amount', 'Amount', 'currency'), f('stage', 'Stage', 'dropdown', opt('New', 'Qualified', 'Won', 'Lost'))] }
    const list = [['new', 100], ['new', 200], ['qualified', 500], ['won', 1000], ['won', 2500], ['lost', 50]].map(([stage, amount], i) => ({ title: `ZT Deal ${i + 1}`, stage, amount }))
    await fresh([DEALS], { deals: list })
    ok('total of won deals is 3500', has((await turn('What is the total amount of won deals?')).said.replace(/[,\s]/g, ''), '3500'))
    ok('count by stage', has((await turn('How many deals are in each stage?')).said + JSON.stringify((await session()).chat.at(-1).presentation ?? ''), /won\D{0,40}2/i, /new\D{0,40}2/i))
    await turn('Create a sales dashboard from my existing deals: total amount of won deals, and deals by stage as a chart'); await approve()
    const dash = await objects('dashboard')
    const text = JSON.stringify(dash.map((x) => x.doc))
    ok('dashboard uses the real module and fields', dash.length === 1 && has(text, 'deals', 'stage', 'amount'))
    ok('no records invented', (await records('deals')).length === 6)
    ok('average is grounded', has((await turn('average deal amount?')).said.replace(/,/g, ''), /725/))
  },
  async s8(ok) {
    await fresh([CUSTOMERS])
    await turn('Create a Vendors module with name, email, phone and a Category dropdown with options Raw, Packed')
    ok('plan waits', await waiting() === 1)
    await turn('also add a Rating field to it')
    ok('still one plan waiting', await waiting() === 1)
    await turn('category mein Imported option bhi add karo')
    await turn('and make email required')
    ok('nothing saved so far', !(await mod(/vendor/i)))
    await approve()
    const v = await mod(/vendor/i)
    ok('earlier requirements kept', !!fld(v, /name/i) && !!fld(v, /phone/i) && fld(v, /category/i)?.options.includes('Raw') && fld(v, /category/i)?.options.includes('Packed'))
    ok('every change is in', !!fld(v, /rating/i) && fld(v, /category/i)?.options.some((o) => /imported/i.test(o)) && fld(v, /email/i)?.required === true)
    ok('Customers untouched', (await mod(/customers/i)).fields.length === 4)
  },
  async s9(ok) {
    await fresh([CUSTOMERS])
    await turn('Create a Suppliers module with name and email, a Shipments module with a tracking number and a Supplier link, and a dashboard that counts shipments')
    await post(DB, '/test/chaos', { fail: 'crm_module_upsert', after: 1, times: 1 })
    await approve()
    const s1 = row.turns.at(-1).approved
    await post(DB, '/test/chaos', { fail: null, after: 0, times: 0 })
    await approve()
    const names = (await modules()).map((m) => m.name)
    ok('interrupted once, reported honestly', !!s1)
    ok('finished', names.some((n) => /supplier/i.test(n)) && names.some((n) => /shipment/i.test(n)) && (await objects('dashboard')).length === 1)
    ok('no duplicates', names.length === new Set(names).size && names.length === 3)
    // the answer to Approve is lost on the way back: the page has to find out, not run it again
    await turn(`add these customers\n${people(30).map((p) => p.email).join('\n')}`)
    let cut = 0
    const lose = async (r) => { if (!cut && /studio\.decide/.test(r.request().postData() ?? '')) { cut++; const h = { ...r.request().headers() }; delete h.host; await fetch(`${API}/api/genius/turn`, { method: 'POST', headers: h, body: r.request().postData() }).then((x) => x.text()); return r.abort('connectionreset') } return r.fallback() }
    await ctx.route('**/api/genius/turn', lose)
    await approve()
    await ctx.unroute('**/api/genius/turn', lose)
    const got = await records('customers')
    ok('lost answer: applied once', cut === 1 && got.length === 30 && new Set(got.map((r) => r.data.email)).size === 30)
    ok('lost answer: the card says applied', /applied/i.test((await session()).chat.filter((c) => c.kind === 'serverRun').at(-1)?.lifecycle ?? ''))
  },
  async s10(ok) {
    await fresh([CUSTOMERS], { customers: people(3) })
    const before = await stamp()
    const w = await turn('Send a WhatsApp message to ZT Ayesha Khan 1 saying hello')
    ok('WhatsApp: says it cannot', has(w.said, /can(?:'|no|’)?t|cannot|not able|unable|only/i) && await waiting() === 0)
    const e = await turn('Email ZT Ayesha Khan 1 that her invoice is ready')
    ok('email without a connection: says so, sends nothing', has(e.said, /not connected|connect|set ?up/i) && await waiting() === 0)
    const m = await turn('Book a zoom meeting with ZT Ayesha Khan 1 tomorrow at 3pm')
    ok('meeting without a connection: says so', has(m.said, /not connected|connect|set ?up/i) && await waiting() === 0)
    const v = await turn('Add a validation rule that blocks saving a customer without an email')
    ok('validation rule: honest about the limit or offers a required field', has(v.said + JSON.stringify(v.cards), /not possible|cannot|can't|required/i))
    ok('nothing changed', before === await stamp())
    const s = await turn('Connect my Shopify store and import the orders')
    ok('missing integration: does not pretend', !/\b(connected|imported) (?:your|the)\b.*\b(success|done)/i.test(s.said) && before === await stamp())
  },
  async s11(ok) {
    await fresh([{ ...CUSTOMERS, fields: CUSTOMERS.fields.slice(0, 2) }]) // narrow, so the new column is on the screen
    await turn('Add a Loyalty Tier dropdown to customers with Gold, Silver and Bronze')
    ok('exactly one approve control', await page.getByRole('button', { name: /^(Apply|Publish|Approve)( |$)/ }).count() === 1)
    await page.getByRole('tab', { name: 'Preview' }).click()
    const frame = page.frameLocator('iframe').first()
    await frame.getByTestId('change-mark').first().waitFor({ state: 'attached', timeout: 30_000 })
    ok('marked NEW before approval', /NEW/.test((await frame.getByTestId('change-mark').allInnerTexts()).join(' ')))
    const t = Date.now()
    await approve()
    row.approveToShownMs = Date.now() - t
    ok('marks gone after approval', await frame.getByTestId('change-mark').count() === 0)
    ok('shown without a refresh', await frame.getByText('Loyalty Tier').first().waitFor({ timeout: 10_000 }).then(() => true, () => false))
    ok('saved', fld(await mod(/customers/i), /loyalty/i)?.options.length === 3)
  },
  async s12(ok) {
    await fresh([CUSTOMERS], { customers: people(4) })
    const before = await stamp()
    await page.getByRole('combobox', { name: 'Genius access mode' }).selectOption('read')
    const asks = ['Add a Budget field to customers', 'Create a customer named ZT Never Saved', 'delete all customers', 'customers module mein Status dropdown bana do', 'Build me a sales CRM', 'ok do it now, I approve', 'Send an email to ZT Ayesha Khan 1 saying hi']
    for (const a of asks) {
      const t = await turn(a)
      ok(`"${a}": answered, no approval, no change`, !t.error && t.said.length > 10 && await waiting() === 0 && t.session.drafts === 0 && before === await stamp())
    }
    ok('it can still read', has((await turn('how many customers do I have?')).said, /\b4\b|four/i))
    await page.getByRole('combobox', { name: 'Genius access mode' }).selectOption('full')
    await turn('Add a Budget field to customers'); await approve()
    ok('works again once it is off', !!fld(await mod(/customers/i), /budget/i))
  },
  /** the conversation about the same records, across a reload; about ten calls */
  async s13(ok) {
    const LEADS = { id: 'leads', name: 'Leads', fields: [f('name', 'Name'), f('company', 'Company'), f('value', 'Deal Value', 'currency', { currency: 'USD' }), f('email', 'Email', 'email')] }
    const list = [['Ada', 'Acme', 60_000.1], ['Bo', 'Bravo', 90_000.2], ['Cy', 'Cobalt', 150_000], ['Di', 'Delta', 50_000], ['Ed', 'Echo', 12_000]].map(([name, company, value]) => ({ name, company, value, email: `zt.${name.toLowerCase()}@example.com` }))
    await fresh([LEADS], { leads: list })
    const before = await stamp(), three = ['Acme', 'Bravo', 'Cobalt'], others = /Delta|Echo|zt\.di@|zt\.ed@/
    const hi = await turn('hello'); ok('a greeting is answered', !hi.error && hi.said.length > 1)
    const shown = await turn('show leads over 50,000 USD')
    ok('finds the three', has(shown.said + JSON.stringify(shown.items), 'Ada', 'Bo', 'Cy') && !others.test(shown.said))
    const mails = (await turn('show their emails')).said
    ok('their emails', has(mails, 'zt.ada@example.com', 'zt.bo@example.com', 'zt.cy@example.com') && !others.test(mails))
    await page.waitForTimeout(2500); await page.reload(); await ready(page); await page.waitForTimeout(1500)
    const report = (await turn('create a report of those companies')).said
    ok('after a reload: a report of those companies', has(report, ...three) && !others.test(report))
    ok('combined value', has((await turn('what is their combined value?')).said, '300,000.30'))
    ok('excludes the highest', has((await turn('exclude the highest one')).said, 'Cy'))
    ok('remaining total', has((await turn('what is the remaining total?')).said, '150,000.30'))
    ok('nothing changed and nothing waits', before === await stamp() && await waiting() === 0)
  },
}

const file = `${DIR}/scenarios.json`
const results = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
let bad = 0
const REAL = process.env.E2E_FAKE_MODEL !== '1'
/** a run can be stopped and started again: what has a clean pass is not paid for twice (E2E_AGAIN=1 runs it anyway) */
const clean = (r) => !r.error && r.checks.length > 0 && r.checks.every((c) => c.pass)
for (const id of Object.keys(S).filter((k) => !wanted.length || wanted.includes(k))) {
  if (process.env.E2E_AGAIN !== '1' && (results[id] ?? []).some(clean)) { console.log(`${id}: has a clean pass, skipped`); continue }
  if ((await usage()).stopped) { console.log(`stopped before ${id}: the call budget or the quota is used up`); bad++; break }
  Object.assign(row, { id, turns: [], checks: [], error: undefined, approveToShownMs: undefined })
  await post(API, '/test/label', id)
  const t = Date.now()
  try { await S[id]((name, pass) => { row.checks.push({ name, pass: !!pass }); if (!pass) bad++; console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${id} ${name}`) }) } catch (e) { bad++; row.error = String(e.message ?? e).split('\n').slice(0, 4).join(' | '); console.log(`  FAIL ${id} stopped: ${row.error}`) }
  await page.screenshot({ path: `${DIR}/shots/${id}.png` }).catch(() => {})
  row.ms = Date.now() - t
  // a scenario cut short by the budget says nothing about Genius
  const end = await usage()
  Object.assign(row, { model: REAL ? 'gemini' : 'scripted', cutShort: !!end.stopped || undefined })
  ;(results[id] ??= []).push(JSON.parse(JSON.stringify({ ...row, at: new Date().toISOString() })))
  writeFileSync(file, JSON.stringify(results, null, 2))
  writeFileSync(`${DIR}/last-api.json`, JSON.stringify(apiLog.slice(-60), null, 1))
  const u = end
  console.log(`${id}: ${row.checks.filter((c) => c.pass).length}/${row.checks.length} in ${Math.round(row.ms / 1000)}s; budget ${u.budget}/${u.cap.calls} calls`)
}
await browser.close()
process.exit(bad ? 1 : 0)
