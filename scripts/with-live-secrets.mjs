// Runs a command with ONLY the allow-listed app secrets in its environment, and scrubs their values from everything it prints.
//   node scripts/with-live-secrets.mjs <command> [args...]
// The secret list is captured in memory; values are never printed, logged or written to disk. The service-role key, the JWT secret and every
// key that could send something (mail, Google, Meta, Whop, webhooks) are never passed on, so row-level security stays enforced.
import { execFileSync, spawn } from 'node:child_process'

const APP = 'app_SrFSpNqOcDybGN'
// `--only=GEMINI_API_KEY` narrows the list further: a run on the local synthetic database needs nothing else
const only = process.argv[2]?.startsWith('--only=') ? process.argv.splice(2, 1)[0].slice(7).split(',') : null
// `--app-server`: the local Genius endpoint of tests/live/real, and nothing else, may hold the service-role key (approved runs need it). It
// must talk to the guard (tests/live/real/guard.mjs), never to the project itself, so the project's address is not handed out with the key.
const appServer = process.argv[2] === '--app-server' && !!process.argv.splice(2, 1)
if (appServer && !(process.argv[2] === 'bun' && process.argv[3] === 'tests/live/server.ts' && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.E2E_GUARD ?? ''))) { console.error('--app-server is for the local Genius endpoint behind the guard only'); process.exit(2) }
const ALLOW = appServer ? ['SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', ...(process.env.E2E_FAKE_MODEL === '1' ? [] : ['GEMINI_API_KEY'])] : ['GEMINI_API_KEY', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'TEST_SUPABASE_EMAIL', 'TEST_SUPABASE_PASSWORD'].filter((k) => !only || only.includes(k))
const PASS = ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR', 'USER', 'PLAYWRIGHT_FROM', 'PLAYWRIGHT_BROWSERS_PATH']

let secrets
try {
  secrets = JSON.parse(execFileSync('whop', ['apps', 'secrets', 'list', '--app', APP, '--format', 'json'], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 24 }).toString()).secrets
} catch {
  console.error('The app secrets could not be read.') // the reason may quote values: never shown
  process.exit(2)
}
const env = {}
for (const [k, v] of Object.entries(process.env)) if (PASS.includes(k) || /^(LIVE|E2E)_/.test(k)) env[k] = v
const absent = []
for (const k of ALLOW) typeof secrets[k] === 'string' && secrets[k] ? (env[k] = secrets[k]) : absent.push(k)
if (absent.length) console.error(`Not configured: ${absent.join(', ')}`)
// every configured value is scrubbed, not only the ones passed on
const hidden = [...new Set(Object.values(secrets).filter((v) => typeof v === 'string' && v.length >= 6))].sort((a, b) => b.length - a.length)
secrets = undefined
const scrub = (s) => hidden.reduce((t, v) => t.split(v).join('[secret]'), s).replace(/eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g, '[token]')

const [cmd, ...args] = process.argv.slice(2)
if (!cmd) { console.error('usage: with-live-secrets.mjs <command> [args...]'); process.exit(2) }
const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  // whole lines only, so a value split across two chunks is still found
  let rest = ''
  from.setEncoding('utf8')
  from.on('data', (d) => { rest += d; const i = rest.lastIndexOf('\n'); if (i >= 0) { to.write(scrub(rest.slice(0, i + 1))); rest = rest.slice(i + 1) } })
  from.on('end', () => { if (rest) to.write(scrub(rest)) })
}
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s))
child.on('close', (code) => process.exit(code ?? 1))
