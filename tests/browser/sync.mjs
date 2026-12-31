/**
 * What a person changes on the screens is in the database: two tabs, no network for a while, a save whose answer is lost, a reload.
 * SCRIPT=sync.mjs bash tests/browser/run.sh
 */
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { ready, signIn } from './ready.mjs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.APP_PORT ?? 5199}`, DB = `http://127.0.0.1:${process.env.BACKEND_PORT ?? 54329}`
const post = async (path, body) => (await fetch(`${DB}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })).json()
const sql = (q, params) => post('/test/sql', { sql: q, params })
let passed = 0, failed = 0
const step = async (name, run) => { try { await run(); passed++; console.log(`ok    ${name}`) } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message ?? e).split('\n').slice(0, 5).join('\n      ')}`) } }
const until = async (what, get, ok, ms = 25_000) => { let v; for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) { v = await get(); if (ok(v)) return v } throw new Error(`${what}: still ${JSON.stringify(v)}`) }

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } })
await ctx.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
const a = await ctx.newPage()
await signIn(a, APP)
await until('workspace', () => sql('select 1 from workspaces'), (r) => r.length > 0, 30_000)
const f = (id, label, order) => ({ id, name: id, label, type: 'shortText', order })
await post('/test/seed', { modules: [{ id: 'customers', name: 'Customers', fields: [f('name', 'Name', 0), f('city', 'City', 1)] }] })
await a.reload(); await ready(a)
// a second person's browser: nothing is shared with the first but the database
const other = await browser.newContext({ viewport: { width: 1500, height: 900 } })
await other.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
const b = await other.newPage()
await signIn(b, APP); await ready(b)

const act = (p, name, ...args) => p.evaluate(async ([n, xs]) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); return JSON.parse(JSON.stringify(useRecordStore.getState()[n](...xs) ?? null)) }, [name, args])
const local = (p, id) => p.evaluate(async (i) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); return useRecordStore.getState().records.find((r) => r.id === i)?.data ?? null }, id)
const sync = (p) => p.evaluate(async () => { const { useSyncStore } = await import('/src/crm/sync/engine.ts'); const { mode, conflicts, rejected } = useSyncStore.getState(); return { mode, conflicts: conflicts.length, rejected: rejected.map((r) => r.message) } })
const stored = async (id) => (await sql('select data, deleted_at from crm_records where id = $1', [id]))[0]
let id = ''

await step('a record added on a screen is in the database', async () => {
  id = (await act(a, 'create', 'customers', { name: 'Ali', city: 'Lahore' })).record.id
  assert.equal((await until('stored', () => stored(id), Boolean)).data.city, 'Lahore')
})
await step('an edit is saved, and the other browser shows it without a refresh', async () => {
  await act(a, 'update', id, { city: 'Multan' })
  await until('stored', () => stored(id), (r) => r?.data.city === 'Multan')
  await until('other browser', () => local(b, id), (d) => d?.city === 'Multan')
})
await step('two people edit different fields at once: both are kept', async () => {
  await Promise.all([act(a, 'update', id, { name: 'Ali Raza' }), act(b, 'update', id, { city: 'Karachi' })])
  await until('stored', () => stored(id), (r) => r?.data.name === 'Ali Raza' && r?.data.city === 'Karachi')
  for (const p of [a, b]) await until('shown', () => local(p, id), (d) => d?.name === 'Ali Raza' && d?.city === 'Karachi')
})
await step('edits made without a network are kept and saved when it is back', async () => {
  await ctx.setOffline(true)
  await act(a, 'update', id, { city: 'Quetta' })
  await a.waitForTimeout(3000)
  await act(a, 'update', id, { name: 'Ali R.' })
  assert.equal((await stored(id)).data.city, 'Karachi')
  await ctx.setOffline(false)
  await until('stored', () => stored(id), (r) => r?.data.city === 'Quetta' && r?.data.name === 'Ali R.')
})
await step('a save whose answer is lost is not a conflict and is not made twice', async () => {
  let cut = 0
  const lose = async (r) => { if (!cut && /"op":"write"/.test(r.request().postData() ?? '')) { cut++; await r.fetch(); return r.abort('connectionreset') } return r.fallback() }
  await ctx.route('**/api/crm', lose)
  await act(a, 'update', id, { city: 'Sialkot' })
  await until('answer lost', async () => cut, (n) => n === 1)
  await act(a, 'update', id, { name: 'Ali Raza Khan' })
  await until('stored', () => stored(id), (r) => r?.data.city === 'Sialkot' && r?.data.name === 'Ali Raza Khan', 60_000)
  await ctx.unroute('**/api/crm', lose)
})
await step('a reload right after typing loses nothing', async () => {
  await act(a, 'update', id, { city: 'Gujrat' })
  await a.reload(); await ready(a)
  assert.equal((await local(a, id)).city, 'Gujrat')
  await until('stored', () => stored(id), (r) => r?.data.city === 'Gujrat')
})
await step('a deleted record goes away everywhere', async () => {
  await act(a, 'softDelete', [id])
  await until('stored', () => stored(id), (r) => !!r?.deleted_at)
  await until('other browser', () => b.evaluate(async (i) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); const r = useRecordStore.getState().records.find((x) => x.id === i); return !r || !!r.deletedAt }, id), Boolean)
})
await step('nothing was refused and nothing is in conflict', async () => { for (const p of [a, b]) assert.deepEqual(await sync(p), { mode: 'online', conflicts: 0, rejected: [] }) })
console.log(`\n${passed} passed, ${failed} failed`)
await browser.close()
process.exit(failed ? 1 : 0)
