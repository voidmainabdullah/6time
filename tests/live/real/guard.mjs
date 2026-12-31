/**
 * The only way from this machine's app to the REAL Supabase project during tests/live/real. It forwards what belongs to workspaces created in
 * this run and refuses everything else, so a mistake in a test or in the app cannot reach anybody's data. Default is refuse.
 *   - a workspace counts as "ours" only after crm_workspace_create succeeded through this process, with a name that starts with "ZZ Test " and
 *     holds the run id; its id is kept in memory and in LIVE_REGISTRY (for the clean-up)
 *   - crm_list_workspaces answers with our workspaces only (the first one marked as the personal one, so a new browser opens in it): the
 *     account's own workspaces never reach the test browser
 *   - calls for the whole project (queue, outbox, sweeps, schedules, owner configuration, invitations) are refused
 */
import { createServer } from 'node:http'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:tls'

const REAL = new URL(process.env.SUPABASE_URL.trim())
const RUN = process.env.LIVE_RUN, EMAIL = (process.env.LIVE_TEST_EMAIL ?? '').toLowerCase(), PORT = Number(process.env.LIVE_GUARD_PORT)
const REGISTRY = process.env.LIVE_REGISTRY, LOG = process.env.LIVE_GUARD_LOG
if (!RUN || !EMAIL || !PORT || !REGISTRY) throw new Error('LIVE_RUN, LIVE_TEST_EMAIL, LIVE_GUARD_PORT and LIVE_REGISTRY are needed')

// the same run id again (cleanup.mjs after a run that stopped half-way): what that run made is still ours
const ours = new Map(existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, 'utf8')) : []), foreign = new Set(), runs = new Set(), execs = new Set(), threads = new Set()
let me = '', listed = false
const counts = { forwarded: {}, refused: {} }
const note = (what, name) => { counts[what][name] = (counts[what][name] ?? 0) + 1; if (LOG) appendFileSync(LOG, `${new Date().toISOString()} ${what} ${name}\n`) }

const SELF = new Set(['get_wallet', 'get_storage', 'claim_free_credits', 'provision_user', 'expire_credits', 'reserve_credits', 'commit_credits', 'release_credits', 'effective_plan_id'])
const NEVER = /^(owner_|crm_member_(invite|upsert|remove)|crm_migration_|crm_outbox|crm_purge|crm_dataflow_(purge|due|claim|log)|zedue_(enqueue|dequeue|ack|dead_letter|queue_depth|ckpt_prune|draft_prune|exec_sweep|exec_resumable|intake|schedule|agent)|ai_|run_|grant_|refund_)/
/** why this database call is refused, or nothing */
function refuse(fn, a) {
  const ws = a.p_workspace ?? a.p_ws
  if (fn === 'crm_list_workspaces') return
  if (NEVER.test(fn)) return 'project-wide or not needed'
  if (fn === 'crm_workspace_create') return listed && !foreign.has(a.p_id) && String(a.p_name).startsWith('ZZ Test ') && String(a.p_name).includes(RUN) ? undefined : 'not a named test workspace of this run'
  if (fn === 'crm_workspace_update' || fn === 'crm_workspace_delete') return ours.has(a.p_id) ? undefined : 'workspace not created in this run'
  if (ws !== undefined) return ours.has(ws) ? undefined : 'workspace not created in this run'
  if (SELF.has(fn)) return me && a.p_user === me ? undefined : 'not the test account'
  if (fn === 'zedue_run_create') return ours.has(a.p_run?.workspace_id) && a.p_run?.user_id === me ? undefined : 'run outside this run'
  if (fn.startsWith('zedue_run_')) return runs.has(a.p_run_id) ? undefined : 'unknown run'
  if (fn.startsWith('zedue_exec_')) return execs.has(a.p_id) ? undefined : 'unknown execution'
  if (fn === 'zedue_ckpt_get') return
  if (fn.startsWith('zedue_ckpt_')) return threads.has(a.p_thread) ? undefined : 'unknown thread'
  return 'not on the list'
}
/** the same rule for the few direct table reads the server makes; no direct table write is ever forwarded */
const TABLES = /^(plans|plan_features|plan_limits|feature_registry|ai_action_costs|free_credit_settings|subscriptions|user_subscriptions|profiles|credit_\w+|pricing_\w+)$/
function refuseAuth(method, path, body) {
  if (method === 'GET' && ['/auth/v1/user', '/auth/v1/settings', '/auth/v1/health', '/auth/v1/.well-known/jwks.json'].includes(path)) return
  if (method === 'POST' && path === '/auth/v1/logout') return
  if (method === 'POST' && path === '/auth/v1/token') return body.refresh_token || String(body.email).toLowerCase() === EMAIL ? undefined : 'not the test account'
  // an approved run acts as the person: a one-time link is exchanged for a session of theirs; no mail is sent by these two
  if (method === 'GET' && me && path === `/auth/v1/admin/users/${me}`) return
  if (method === 'POST' && path === '/auth/v1/admin/generate_link') return body.type === 'magiclink' && String(body.email).toLowerCase() === EMAIL ? undefined : 'not the test account'
  if (method === 'POST' && path === '/auth/v1/verify') return body.type === 'magiclink' && body.token_hash ? undefined : 'not allowed'
  return 'not on the list'
}

const cors = (req) => ({ 'access-control-allow-origin': req.headers.origin ?? '*', 'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '*', 'access-control-allow-methods': '*', 'access-control-expose-headers': '*' })
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json', ...cors(req) }); res.end(JSON.stringify(data)) }
  try {
    if (req.method === 'OPTIONS') return send(200, {})
    if (url.pathname === '/__guard') return send(200, { ours: [...ours], foreign: foreign.size, me: !!me, ...counts })
    const chunks = []; for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    let body = {}; try { body = JSON.parse(raw.toString() || '{}') } catch { /* not JSON: refused below when it matters */ }
    const fn = /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url.pathname)?.[1]
    const table = /^\/rest\/v1\/([a-z0-9_]+)$/.exec(url.pathname)?.[1]
    const name = fn ?? (table ? `${req.method} ${table}` : `${req.method} ${url.pathname.replace(me || '-', '<me>')}`)
    if (table === 'owner_runtime_config_versions') { note('refused', name); return send(200, []) } // may hold mail and payment keys: this app never gets them
    const no = fn ? (req.method === 'POST' ? refuse(fn, body) : 'only POST') : table ? (req.method === 'GET' && TABLES.test(table) ? undefined : 'table access') : url.pathname.startsWith('/auth/v1/') ? refuseAuth(req.method, url.pathname, body) : 'not on the list'
    if (no) { note('refused', name); return send(403, { code: 'GUARD', message: `test guard: ${no}`, details: null, hint: null }) }
    note('forwarded', name)
    if (/^zedue_ckpt_(claim|put)$/.test(fn ?? '')) threads.add(body.p_thread) // its workspace was checked above; the next call may already be here
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length', 'accept-encoding', 'origin', 'referer'].includes(k)))
    const r = await fetch(new URL(req.url, REAL), { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : raw })
    let out = Buffer.from(await r.arrayBuffer())
    let data; try { data = JSON.parse(out.toString() || 'null') } catch { /* passed on as it is */ }
    if (r.ok) {
      if (url.pathname === '/auth/v1/token' && data?.user?.id) { if (me && me !== data.user.id) throw new Error('another account signed in'); me = data.user.id }
      if (fn === 'crm_list_workspaces' && Array.isArray(data)) {
        for (const w of data) if (!ours.has(w.id)) foreign.add(w.id)
        listed = true
        const first = [...ours.keys()][0]
        out = Buffer.from(JSON.stringify(data.filter((w) => ours.has(w.id)).map((w) => (w.id === first ? { ...w, isPersonal: true } : w))))
      }
      if (fn === 'crm_workspace_create') { ours.set(body.p_id, body.p_name); writeFileSync(REGISTRY, JSON.stringify([...ours])) }
      if (fn === 'zedue_run_create') for (const id of [body.p_run?.execution_id, data?.execution_id]) if (id) runs.add(id)
      if (fn === 'zedue_exec_begin') execs.add(data?.execution?.id)
    } else if (LOG) appendFileSync(LOG, `  status ${r.status} ${name} ${String(data?.code ?? '')} ${String(data?.message ?? '').slice(0, 120)}\n`)
    const back = {}
    for (const [k, v] of r.headers) if (!/^(content-(encoding|length)|transfer-encoding|connection|access-control-.*|set-cookie)$/.test(k)) back[k] = v
    res.writeHead(r.status, { ...back, ...cors(req) }); res.end(out)
  } catch (e) { note('refused', `error ${String(e.message).slice(0, 80)}`); if (!res.headersSent) send(502, { message: 'guard: the project could not be reached' }); else res.end() }
})
// live changes: a plain pipe to the project's own realtime service (it only ever sends what row-level security lets this account see)
server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/realtime/v1/websocket')) return socket.destroy()
  note('forwarded', 'realtime')
  const up = connect({ host: REAL.hostname, port: 443, servername: REAL.hostname, ALPNProtocols: ['http/1.1'] }, () => {
    up.write(`GET ${req.url} HTTP/1.1\r\n${Object.entries({ ...req.headers, host: REAL.hostname, origin: REAL.origin }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`)
    if (head.length) up.write(head)
    up.pipe(socket); socket.pipe(up)
  })
  for (const [x, y] of [[up, socket], [socket, up]]) { x.on('error', () => y.destroy()); x.on('close', () => y.destroy()) }
})
server.listen(PORT, '127.0.0.1', () => console.log(`guard on ${PORT}, run ${RUN}`))
