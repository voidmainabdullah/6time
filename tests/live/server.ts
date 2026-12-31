/**
 * The real Genius endpoint (src/routes/api.genius.turn.ts) with the real Gemini model, on a synthetic database: an in-memory Postgres with
 * every migration (tests/browser/backend.ts). Nothing here can reach the live Supabase project: its address is replaced before any app
 * code loads. Started by tests/live/run.sh.
 */
const DB = `http://127.0.0.1:${process.env.E2E_BACKEND_PORT ?? 54331}`
const env = process.env
for (const k of ['TEST_SUPABASE_EMAIL', 'TEST_SUPABASE_PASSWORD']) delete env[k]
// E2E_GUARD: the real project, but only through tests/live/real/guard.mjs, which refuses every workspace this run did not create
const GUARD = env.E2E_GUARD
if (GUARD) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(GUARD)) throw new Error('E2E_GUARD must be the local guard')
  Object.assign(env, { SUPABASE_URL: GUARD, VITE_SUPABASE_URL: GUARD, VITE_SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY })
} else Object.assign(env, { BACKEND_PORT: env.E2E_BACKEND_PORT ?? '54331', SUPABASE_URL: DB, VITE_SUPABASE_URL: DB, SUPABASE_ANON_KEY: 'synthetic-anon', VITE_SUPABASE_ANON_KEY: 'synthetic-anon', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service' })
env.EXECUTION_SIGNING_SECRET = 'live-test-signing-secret-0123456789abcdef' // tokens are made and checked by this one process
// what a deployment without the service key can still do (the configuration the live test account would have had)
if (env.E2E_NO_SERVICE_ROLE === '1') delete env.SUPABASE_SERVICE_ROLE_KEY

const { installMeter, setLabel, spent, rows, CAP, budgetUsed, quotaStop } = await import('./meter')
const { installFakeModel, script, asked } = await import('./fakeModel')
// E2E_FAKE_MODEL=1: a scripted model instead of Gemini (tests/browser/ops.sh); a real key is dropped, so it can never be used by mistake
const FAKE = env.E2E_FAKE_MODEL === '1'
const { FAKE_MCP, ran } = await import('./fakeMcp')
if (FAKE) { Object.assign(env, { GEMINI_API_KEY: 'scripted', CRON_SECRET: 'synthetic-cron', GENIUS_MCP_SERVERS: JSON.stringify([{ id: 'tools', url: FAKE_MCP }]) }); installFakeModel() } else installMeter()
const { createServer } = await import('node:http')
if (!GUARD) await import('../browser/backend')
const { Route } = await import('../../src/routes/api.genius.turn')
const POST = (Route.options as unknown as { server: { handlers: { POST: (a: { request: Request }) => Promise<Response> } } }).server.handlers.POST
const { Route: Drain } = await import('../../src/routes/api.queue-drain')
const DRAIN = (Drain.options as unknown as { server: { handlers: { POST: (a: { request: Request }) => Promise<Response> } } }).server.handlers.POST
const PORT = Number(env.E2E_API_PORT ?? 54332)

createServer(async (req, res) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const body = Buffer.concat(chunks)
  if (req.url === '/test/label') { setLabel(body.toString()); res.writeHead(200, cors); return void res.end('{}') }
  if (FAKE && req.url === '/test/script') { script(JSON.parse(body.toString())); res.writeHead(200, cors); return void res.end('{}') }
  if (FAKE && req.url === '/test/asked') { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return void res.end(JSON.stringify(asked())) }
  if (req.url === '/test/usage') { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return void res.end(JSON.stringify({ spent: spent(), cap: CAP, budget: FAKE ? 0 : budgetUsed(), stopped: !FAKE && (quotaStop() || budgetUsed() >= CAP.calls), rows })) }
  if (FAKE && req.url === '/test/mcp') { res.writeHead(200, cors); return void res.end(JSON.stringify(ran)) }
  const drain = FAKE && req.url === '/api/queue-drain'
  if (req.method !== 'POST' || (req.url !== '/api/genius/turn' && !drain)) { res.writeHead(404, cors); return void res.end() }
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'connection', 'content-length', 'transfer-encoding'].includes(k)) headers.set(k, v)
  const out = await (drain ? DRAIN : POST)({ request: new Request(`http://127.0.0.1:${PORT}${req.url}`, { method: 'POST', headers, body }) })
  res.writeHead(out.status, { ...cors, ...Object.fromEntries(out.headers) })
  if (out.body) for await (const c of out.body as unknown as AsyncIterable<Uint8Array>) res.write(c)
  res.end()
}).listen(PORT, '127.0.0.1', () => console.log(`live Genius endpoint on ${PORT}; spent so far ${JSON.stringify(spent())}`))
export {}
