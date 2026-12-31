/**
 * What the page asks for after a reload, second by second, and whether the network ever goes quiet. SCRIPT=idle.mjs bash tests/browser/run.sh
 */
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.APP_PORT ?? 5199}`, DB = `http://127.0.0.1:${process.env.BACKEND_PORT ?? 54329}`
const post = async (path, body) => (await fetch(`${DB}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })).json()
const sql = (q, params) => post('/test/sql', { sql: q, params })
const browser = await chromium.launch()
const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage()
await page.goto(`${APP}/login`, { waitUntil: 'load', timeout: 120_000 })
await page.waitForTimeout(3000)
await page.fill('input[type=email]', 'browser@example.com')
await page.fill('input[type=password]', 'synthetic-pass-1')
await page.click('button[type=submit]')
await page.waitForURL('**/genius', { timeout: 60_000 })
for (let i = 0; i < 60 && !(await sql('select 1 from workspaces')).length; i++) await page.waitForTimeout(500)
const f = (id, label, type, order) => ({ id, name: id, label, type, order })
await post('/test/seed', { modules: [{ id: 'customers', name: 'Customers', fields: [f('name', 'Name', 'shortText', 0), f('email', 'Email', 'email', 1), f('city', 'City', 'shortText', 2)] }] })
const ws = (await sql('select id from workspaces limit 1'))[0].id, me = (await sql('select user_id from workspace_members limit 1'))[0].user_id
for (let i = 0; i < 9; i++) await sql('insert into crm_records (workspace_id, id, module_id, data, created_by, updated_by) values ($1, $2, $3, $4::jsonb, $5, $5)', [ws, `seed_${i}`, 'customers', JSON.stringify({ name: `P${i}`, email: `p${i % 7}@example.com` }), me])
let t0 = 0
const open = new Map(), log = []
page.on('request', (r) => { open.set(r, Date.now() - t0); log.push([Date.now() - t0, r]) })
page.on('requestfinished', (r) => open.delete(r))
page.on('requestfailed', (r) => open.delete(r))
const name = (r) => `${r.method()} ${r.url().replace(APP, '').replace(DB, 'db:').slice(0, 90)} ${(r.postData() ?? '').slice(0, 90)}`
for (let n = 1; n <= 3; n++) {
  open.clear(); log.length = 0; t0 = Date.now()
  const idle = await page.reload({ waitUntil: 'networkidle', timeout: 30_000 }).then(() => Date.now() - t0, () => null)
  await page.waitForTimeout(20_000)
  const late = log.filter(([t]) => t > 8000).map(([t, r]) => `${t} ${name(r)}`)
  console.log(`[idle] reload ${n}: ${idle === null ? 'NEVER within 30 s' : `${idle} ms`}; ${log.length} requests, ${late.length} after 8 s, still open: ${[...open].map(([r, t]) => `${t} ${name(r)}`).join(' | ') || 'none'}`)
  for (const l of late.slice(0, 40)) console.log(`   ${l}`)
}
await browser.close()
