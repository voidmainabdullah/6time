/**
 * Cold start of the BUILT server on the real Workers runtime (workerd), without a network, a key or a database: every sample starts a fresh
 * isolate and times its first unauthenticated POST /api/genius/turn (a 401, so only loading the code is measured), then a second one.
 *   node scripts/cold-start.mjs [samples=7] [dist/server]
 * It compares builds with each other. It is not the time of a deployed request: the host also has to fetch the code.
 */
import { readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { createRequire } from 'node:module'

const need = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'))
const { Miniflare, convertV4MiniflareOptions } = need('miniflare')
const samples = Number(process.argv[2] ?? 7)
const root = resolve(process.argv[3] ?? 'dist/server')
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? (f === '.vite' ? [] : walk(p)) : [p] })
const files = walk(root)
const js = files.filter((f) => f.endsWith('.js'))
const size = (list) => Math.round(list.reduce((n, f) => n + statSync(f).size, 0) / 1024)
const modules = [join(root, 'index.js'), ...js.filter((f) => relative(root, f) !== 'index.js')].map((path) => ({ type: 'ESModule', path }))
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const first = [], second = []
for (let i = 0; i < samples; i++) {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules, modulesRoot: root, compatibilityDate: '2025-09-02', compatibilityFlags: ['nodejs_compat'] }))
  await mf.ready
  const hit = async () => { const t = performance.now(); const r = await mf.dispatchFetch('http://x.test/api/genius/turn', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); await r.text(); if (r.status !== 401) throw new Error(`expected 401, got ${r.status}`); return performance.now() - t }
  first.push(await hit()); second.push(await hit())
  await mf.dispose()
}
console.log(JSON.stringify({ samples, codeKB: size(js), mapsKB: size(files.filter((f) => f.endsWith('.map'))), firstMs: { median: Math.round(median(first)), all: first.map(Math.round) }, secondMs: { median: Math.round(median(second)) } }))
