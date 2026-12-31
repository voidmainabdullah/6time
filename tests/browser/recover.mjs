/**
 * What people did with the published version (tag restore-genius-round3) stayed in their browsers. This runs that version, does the same, then
 * opens the SAME browser profile with the current code on the same address, against the same database. See recover.sh.
 */
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import assert from 'node:assert/strict'
import { ready, signIn } from './ready.mjs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? '/usr/lib/node_modules/@playwright/mcp/package.json')('playwright')
const APP = `http://127.0.0.1:${process.env.APP_PORT}`, DB = `http://127.0.0.1:${process.env.BACKEND_PORT}`, PROFILE = '/tmp/recover-profile'
const post = async (path, body) => (await fetch(`${DB}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })).json()
const sql = async (q, params) => { const r = await post('/test/sql', { sql: q, params }); if (!Array.isArray(r)) throw new Error(JSON.stringify(r)); return r }
let passed = 0, failed = 0
const step = async (name, run) => { try { const said = await run(); passed++; console.log(`ok    ${name}${said ? `: ${said}` : ''}`) } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message ?? e).split('\n').slice(0, 6).join('\n      ')}`) } }
const until = async (what, get, ok, ms = 30_000) => { let v; for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) { v = await get(); if (ok(v)) return v } throw new Error(`${what}: still ${JSON.stringify(v)?.slice(0, 400)}`) }

let app
async function serve(dir) {
  app = spawn('bunx', ['vite', 'dev', '--port', process.env.APP_PORT, '--host', '127.0.0.1', '--strictPort'], { cwd: dir, stdio: 'ignore', detached: true })
  await until('the app', () => fetch(`${APP}/login`).then((r) => r.ok, () => false), Boolean, 120_000)
}
const stop = async () => { try { process.kill(-app.pid) } catch { /* already gone */ } await until('stopped', () => fetch(APP).then(() => false, () => true), Boolean) }
process.on('exit', () => { try { process.kill(-app.pid) } catch { /* already gone */ } })
rmSync(PROFILE, { recursive: true, force: true })
async function open(first) {
  const ctx = await chromium.launchPersistentContext(PROFILE, { viewport: { width: 1500, height: 900 } })
  await ctx.route((u) => !['127.0.0.1', 'localhost'].includes(new URL(u).hostname), (r) => r.abort())
  const p = ctx.pages()[0] ?? await ctx.newPage()
  if (first) await signIn(p, APP); else await p.goto(`${APP}/genius`, { waitUntil: 'load', timeout: 120_000 })
  return { ctx, p }
}
const act = (p, name, ...args) => p.evaluate(async ([n, xs]) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); return JSON.parse(JSON.stringify(useRecordStore.getState()[n](...xs) ?? null)) }, [name, args])
const local = (p, id) => p.evaluate(async (i) => { const { useRecordStore } = await import('/src/stores/recordStore.ts'); return useRecordStore.getState().records.find((r) => r.id === i) ?? null }, id)
const sync = (p) => p.evaluate(async () => { const { useSyncStore } = await import('/src/crm/sync/engine.ts'); const s = useSyncStore.getState(); return { mode: s.mode, pending: s.pending, conflicts: s.conflicts.map((c) => c.key.split(':').pop()).sort(), rejected: s.rejected.length } })
const settle = (p, id, choice) => p.evaluate(async ([i, c]) => { const m = await import('/src/crm/sync/engine.ts'); m.resolveConflict(m.useSyncStore.getState().conflicts.find((x) => x.key.endsWith(`:${i}`)).key, c) }, [id, choice])
const stored = async (id) => (await sql('select data, deleted_at, archived, version from crm_records where id = $1', [id]))[0]

// ---- the published version ------------------------------------------------------------------------------------------------------
await serve(process.env.OLD_DIR)
let { ctx, p } = await open(true)
await until('workspace', () => sql('select 1 from workspaces'), (r) => r.length > 0)
const f = (id, label, order) => ({ id, name: id, label, type: 'shortText', order })
await post('/test/seed', { modules: [{ id: 'customers', name: 'Customers', fields: [f('name', 'Name', 0), f('city', 'City', 1), f('phone', 'Phone', 2)] }] })
const ws = (await sql('select id from workspaces'))[0].id, me = (await sql('select user_id from workspace_members'))[0].user_id
for (const n of ['same', 'clash', 'fields', 'gone', 'bin', 'gone2', 'theirs', 'binclash', 'arch', 'purged']) await sql(`insert into crm_records (workspace_id, id, module_id, data, created_by, updated_by) values ($1, $2, 'customers', $3::jsonb, $4, $4)`, [ws, n, JSON.stringify({ name: n, city: 'Old', phone: '0' }), me])
await p.reload(); await ready(p)
let added = '', twice = '', trash = ''
await step('published version: what is added, changed and deleted on the screens never reaches the database', async () => {
  added = (await act(p, 'create', 'customers', { name: 'Added', city: 'Lahore' })).record.id
  twice = (await act(p, 'create', 'customers', { name: 'Twice', city: 'Lahore' })).record.id
  await act(p, 'update', twice, { city: 'Multan' })
  trash = (await act(p, 'create', 'customers', { name: 'Trash' })).record.id; await act(p, 'softDelete', [trash])
  for (let i = 0; i < 120; i++) await act(p, 'create', 'customers', { name: `Many ${i}` })
  for (const n of ['same', 'clash', 'gone']) await act(p, 'update', n, { city: 'Mine' })
  await act(p, 'update', 'fields', { city: 'Mine' })
  await act(p, 'softDelete', ['bin', 'binclash']); await act(p, 'archive', ['arch'], true); await act(p, 'softDelete', ['purged']); await act(p, 'purge', ['purged'])
  await p.waitForTimeout(6000)
  assert.equal((await sql('select count(*)::int as n from crm_records'))[0].n, 10)
  assert.equal((await sql(`select count(*)::int as n from crm_records where data->>'city' <> 'Old' or deleted_at is not null or archived`))[0].n, 0)
  const s = await sync(p)
  return `shown as refused: ${s.rejected}, waiting: ${s.pending}`
})
await step('published version: after a reload all of it is still in the browser', async () => {
  const saved = () => p.evaluate(() => { const get = (re) => JSON.parse(Object.entries(localStorage).find(([k]) => re.test(k))?.[1] ?? 'null'); const s = get(/sync:v1$/); return JSON.stringify([get(/:records$/)?.find((r) => r.id === 'bin'), Object.entries(s?.bases ?? {}).filter(([k]) => /:bin$/.test(k)), Object.keys(s?.bases ?? {}).length]) })
  if (process.env.DEBUG) console.log(await saved())
  await p.reload(); await ready(p); await p.waitForTimeout(1500)
  if (process.env.DEBUG) console.log(await saved())
  assert.equal((await local(p, added))?.data.city, 'Lahore'); assert.equal((await local(p, 'same')).data.city, 'Mine'); assert.ok((await local(p, 'bin')).deletedAt)
  const keys = await p.evaluate(() => Object.entries(localStorage).filter(([k]) => /:(records|sync:v1)$/.test(k)).map(([k, v]) => `${k.replace(/crm:u:[^:]+/, 'crm:u:<user>')} ${v.length}`))
  return keys.join(', ')
})
await ctx.close(); await stop()

// ---- meanwhile somebody else, with a browser that does save -----------------------------------------------------------------------
const other = (id, set) => sql(`update crm_records set ${set}, version = version + 1, updated_at = now() where id = $1`, [id])
await other('clash', `data = data || '{"city":"Theirs"}'`); await other('fields', `data = data || '{"phone":"555"}'`); await other('theirs', `data = data || '{"city":"Theirs"}'`); await other('binclash', `data = data || '{"city":"Theirs"}'`)
await other('gone', 'deleted_at = now()'); await other('gone2', 'deleted_at = now()')

// ---- the current version on the same browser profile ---------------------------------------------------------------------------------
await serve(process.cwd())
;({ ctx, p } = await open(false)); await ready(p)
const ASK = ['binclash', 'clash', 'gone']
await step('current version, first load: records that never reached the database are saved', async () => {
  await until('database', async () => (await sql(`select count(*)::int as n from crm_records where data->>'name' like 'Many %'`))[0].n, (n) => n === 120)
  assert.equal((await stored(added)).data.city, 'Lahore'); assert.equal((await stored(twice)).data.city, 'Multan')
  assert.ok(await local(p, added)); assert.equal(await stored(trash), undefined)
  return '122 of 122; one that was added and binned before it was ever saved stays in this browser only'
})
await step('changes nobody else touched are saved: edit, delete, archive, permanent delete', async () => {
  assert.equal((await stored('same')).data.city, 'Mine')
  assert.ok((await stored('bin')).deleted_at); assert.equal((await stored('arch')).archived, true)
  const x = await stored('purged'); assert.ok(!x || x.deleted_at)
})
await step('someone else changed another field meanwhile: both are kept', async () => { const r = await until('database', () => stored('fields'), (x) => x.data.city === 'Mine'); assert.equal(r.data.phone, '555') })
await step('newer data in the database is not overwritten, a deleted record does not come back: the person is asked', async () => {
  assert.deepEqual((await sync(p)).conflicts, ASK)
  assert.equal((await stored('clash')).data.city, 'Theirs'); assert.equal((await local(p, 'clash')).data.city, 'Mine')
  assert.ok((await stored('gone')).deleted_at); assert.equal((await local(p, 'gone')).data.city, 'Mine')
  assert.equal((await stored('binclash')).deleted_at, null)
})
await step('what was not touched here follows the database', async () => { assert.equal((await local(p, 'theirs')).data.city, 'Theirs'); const g = await local(p, 'gone2'); assert.ok(!g || g.deletedAt) })
await step('a full read and a reload change nothing: the questions stay open, nothing is lost or sent twice', async () => {
  const before = JSON.stringify(await sql('select id, version from crm_records order by id'))
  await p.reload(); await ready(p); await p.waitForTimeout(2500)
  assert.deepEqual((await sync(p)).conflicts, ASK); assert.equal((await local(p, 'clash')).data.city, 'Mine')
  assert.equal(JSON.stringify(await sql('select id, version from crm_records order by id')), before)
})
await step('answers are followed: keep mine, keep theirs, bring back on purpose', async () => {
  await settle(p, 'clash', 'mine'); await settle(p, 'gone', 'mine'); await settle(p, 'binclash', 'theirs')
  await until('mine', () => stored('clash'), (r) => r.data.city === 'Mine')
  await until('brought back', () => stored('gone'), (r) => !r.deleted_at && r.data.city === 'Mine')
  assert.equal((await stored('binclash')).data.city, 'Theirs'); assert.equal((await local(p, 'binclash')).deletedAt, undefined)
  await until('nothing left', () => sync(p), (s) => !s.pending && !s.conflicts.length && !s.rejected)
})
console.log(`\n${passed} passed, ${failed} failed`)
await ctx.close()
process.exit(failed ? 1 : 0)
