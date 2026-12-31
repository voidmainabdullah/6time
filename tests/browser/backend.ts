import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { CrmRepository } from '../../src/server/crm/repository'
import { createTestDb, rpcClient } from '../sql/harness'

/**
 * A synthetic Supabase for the browser tests: every migration applied to an in-memory Postgres (PGlite), behind the few HTTP calls the app
 * makes (sign-in, "who is this token", rpc). Nothing here reaches a real project; the data is gone when the process stops.
 * Started by `tests/browser/run.sh`.
 */
const PORT = Number(process.env.BACKEND_PORT ?? 54329)
// E2E_DB_UP_TO=0999: a database that has none of the chat migrations yet
const db = await createTestDb(process.env.E2E_DB_UP_TO ? { upTo: process.env.E2E_DB_UP_TO } : {})
const EMAIL = 'browser@example.com'
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const person = async (email: string) => {
  const id = await db.addUser(email)
  const user = { id, aud: 'authenticated', role: 'authenticated', email, email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: { provider: 'email' }, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' }
  const token = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: id, role: 'authenticated', email, exp: 4102444800 })}.synthetic`
  return { user, token, refresh: email === EMAIL ? 'synthetic' : `synthetic-${email}` }
}
type Person = Awaited<ReturnType<typeof person>>
// the second one is a stranger to the first: for what must not be left behind after signing out
const people = [await person(EMAIL), await person('other@example.com')]
const main = people[0], id = main.user.id
const byToken = (auth?: string) => people.find((p) => auth === `Bearer ${p.token}`)
const session = (p: Person = main) => ({ access_token: p.token, token_type: 'bearer', expires_in: 86_400, expires_at: Math.floor(Date.now() / 1000) + 86_400, refresh_token: p.refresh, user: p.user })

/** the private bucket, in memory: enough of Supabase Storage for upload, download and removal with the server's key. Simulated, not Supabase */
const objects = new Map<string, { bytes: Buffer; type: string }>()
async function storage(req: IncomingMessage, res: ServerResponse, path: string) {
  const reply = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
  if (req.headers.authorization !== 'Bearer synthetic-service') return reply(400, { statusCode: '403', error: 'Unauthorized', message: 'only the server may reach the bucket' })
  const [bucket, ...rest] = decodeURIComponent(path).split('/'), name = rest.join('/')
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const raw = Buffer.concat(chunks)
  if (req.method === 'POST') {
    // the file is the last part and its field has no name, which formData() of Bun leaves out: cut it out of the bytes
    const edge = /boundary="?([^";]+)/.exec(req.headers['content-type'] ?? '')?.[1]
    const from = edge ? raw.indexOf('\r\n\r\n', raw.lastIndexOf(`--${edge}\r\n`)) + 4 : 0
    const bytes = edge ? raw.subarray(from, raw.lastIndexOf(`\r\n--${edge}--`)) : raw
    const type = edge ? /content-type: ([^\r\n]+)/i.exec(raw.subarray(raw.lastIndexOf(`--${edge}\r\n`), from).toString())?.[1] : req.headers['content-type']
    if (objects.has(`${bucket}/${name}`)) return reply(400, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' })
    objects.set(`${bucket}/${name}`, { bytes: Buffer.from(bytes), type: type ?? '' })
    await db.q('insert into storage.objects (bucket_id, name) values ($1, $2)', [bucket, name])
    return reply(200, { Id: crypto.randomUUID(), Key: `${bucket}/${name}` })
  }
  if (req.method === 'DELETE') {
    const gone = (JSON.parse(raw.toString() || '{}') as { prefixes?: string[] }).prefixes ?? [name]
    for (const n of gone) { objects.delete(`${bucket}/${n}`); await db.q('delete from storage.objects where bucket_id = $1 and name = $2', [bucket, n]) }
    return reply(200, gone.map((n) => ({ name: n })))
  }
  const o = objects.get(`${bucket}/${name}`)
  if (!o) return reply(400, { statusCode: '404', error: 'not_found', message: 'Object not found' })
  res.writeHead(200, { 'content-type': o.type || 'application/octet-stream', 'content-length': o.bytes.length }); res.end(o.bytes)
}

const name = (s: string) => { if (!/^[a-z0-9_]+$/.test(s)) throw new Error(`not a name: ${s}`); return s }
/** the AI memory writes its own tables with the server's key: insert, update and delete of PostgREST, through the real triggers as the service role */
async function writeTable(method: string, table: string, q: URLSearchParams, prefer: string, data: unknown): Promise<unknown[]> {
  const rows = Array.isArray(data) ? data as object[] : [(data ?? {}) as object]
  const { where, params } = filters(q)
  return db.as('service_role', async (run) => {
    const out: unknown[] = []
    if (method === 'DELETE') return run(`delete from public.${name(table)} where ${where.join(' and ') || 'false'} returning *`, params)
    for (const row of rows) {
      const cols = Object.keys(row).map(name).join(', ')
      if (method === 'PATCH') { out.push(...await run(`update public.${name(table)} set (${cols}) = (select ${cols} from jsonb_populate_record(null::public.${name(table)}, $${params.length + 1}::jsonb)) where ${where.join(' and ') || 'false'} returning *`, [...params, JSON.stringify(row)])); continue }
      const on = q.get('on_conflict')
      const clash = !on ? '' : /merge-duplicates/.test(prefer) ? ` on conflict (${on.split(',').map(name).join(', ')}) do update set ${Object.keys(row).map((c) => `${name(c)} = excluded.${c}`).join(', ')}` : ' on conflict do nothing'
      out.push(...await run(`insert into public.${name(table)} (${cols}) select ${cols} from jsonb_populate_record(null::public.${name(table)}, $1::jsonb)${clash} returning *`, [JSON.stringify(row)]))
    }
    return out
  })
}
function filters(q: URLSearchParams) {
  const params: unknown[] = [], where: string[] = []
  for (const [k, v] of q) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k)) continue
    const m = /^(is|in|eq|neq|gt|gte|lt|lte)\.(.*)$/s.exec(v)
    if (!m || !/^[a-z0-9_]+$/.test(k)) continue
    if (m[1] === 'is') { where.push(`${k} is ${m[2] === 'null' ? 'null' : m[2] === 'true' ? 'true' : 'false'}`); continue }
    if (m[1] === 'in') { params.push(m[2].replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, ''))); where.push(`${k}::text = any ($${params.length}::text[])`); continue }
    params.push(m[2])
    where.push(m[1] === 'eq' ? `${k}::text = $${params.length}` : `${k} ${{ neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }[m[1]]} $${params.length}`)
  }
  return { where, params }
}

/** what the test can ask for: after `after` more calls this rpc fails `times` times, or every call takes longer */
const chaos = { fail: null as string | null, after: 0, times: 0, delayMs: 0 }
const calls: Record<string, number> = {}
const body = async (r: IncomingMessage) => { let s = ''; for await (const c of r) s += c; return s ? JSON.parse(s) : {} }

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x')
  const send = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', ...(res.hasHeader('content-range') ? {} : { 'content-range': '0-0/0' }) }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data)) }
  try {
    if (req.method === 'OPTIONS') return send(200, {})
    if (url.pathname === '/test/chaos') { Object.assign(chaos, await body(req)); return send(200, chaos) }
    if (url.pathname === '/test/calls') return send(200, calls)
    if (url.pathname === '/test/sql') { const b = await body(req); return send(200, await db.q(b.sql, b.params)) }
    if (url.pathname === '/test/seed') {
      const repo = new CrmRepository(rpcClient(db, { user: id }))
      const ws = (await repo.listWorkspaces())[0].id
      for (const m of (await body(req)).modules as { id: string; name: string; fields: object[] }[]) await repo.upsertModule(ws, m as never, null)
      return send(200, { ws })
    }
    if (url.pathname === '/test/objects') return send(200, [...objects].map(([path, o]) => ({ path, size: o.bytes.length })))
    if (url.pathname.startsWith('/storage/v1/object/')) return await storage(req, res, url.pathname.slice('/storage/v1/object/'.length))
    if (url.pathname === '/auth/v1/token') { const b = await body(req) as { email?: string; refresh_token?: string }; return send(200, session(people.find((p) => p.user.email === b.email || p.refresh === b.refresh_token))) }
    if (url.pathname === '/auth/v1/user') { const p = byToken(req.headers.authorization); return p ? send(200, p.user) : send(401, { message: 'invalid token' }) }
    // an approved run acts as the person: the server exchanges a one-time link for a session of theirs
    const named = people.find((p) => url.pathname === `/auth/v1/admin/users/${p.user.id}`)
    if (named) return send(200, named.user)
    if (url.pathname === '/auth/v1/admin/generate_link') { const b = await body(req) as { email?: string }, p = people.find((x) => x.user.email === b.email) ?? main; return send(200, { ...p.user, action_link: 'http://127.0.0.1/', email_otp: '0', hashed_token: p.refresh, redirect_to: '', verification_type: 'magiclink' }) }
    if (url.pathname === '/auth/v1/verify') { const b = await body(req) as { token_hash?: string }; return send(200, session(people.find((p) => p.refresh === b.token_hash))) }
    if (url.pathname.startsWith('/auth/v1/')) return send(200, {})
    const fn = /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url.pathname)?.[1]
    if (fn) {
      calls[fn] = (calls[fn] ?? 0) + 1
      if (chaos.delayMs) await new Promise((r) => setTimeout(r, chaos.delayMs))
      if (chaos.fail === fn && chaos.after > 0) chaos.after--
      else if (chaos.fail === fn && chaos.times > 0) { chaos.times--; return send(400, { code: '22023', message: 'synthetic failure', details: null, hint: null }) }
      const auth = req.headers.authorization
      const p = byToken(auth), who = p ? { user: p.user.id } : auth === 'Bearer synthetic-service' ? 'service_role' as const : 'anon' as const
      const r = await rpcClient(db, who).rpc(fn, await body(req))
      return r.error ? send(400, r.error) : send(200, r.data)
    }
    // plain table reads by the server (plans, features, limits...): enough of PostgREST for select + eq + order + limit. Answering [] here made
    // the subscription gate say "Plans are not set up yet" to every question.
    const table = /^\/rest\/v1\/([a-z0-9_]+)$/.exec(url.pathname)?.[1]
    if (table && req.headers.authorization === 'Bearer synthetic-service') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        calls[`GET ${table}`] = (calls[`GET ${table}`] ?? 0) + 1
        const { where, params } = filters(url.searchParams), cond = where.length ? ` where ${where.join(' and ')}` : ''
        const order = (url.searchParams.get('order') ?? '').split(',').map((o) => /^([a-z0-9_]+)(\.desc)?/.exec(o)).filter((o) => !!o).map((o) => `${o![1]}${o![2] ? ' desc' : ''}`).join(', ')
        const rows = await db.q(`select * from public.${table}${cond}${order ? ` order by ${order}` : ''} limit ${Math.min(1000, Number(url.searchParams.get('limit') ?? 1000) || 1000)} offset ${Number(url.searchParams.get('offset') ?? 0) || 0}`, params)
        res.setHeader('content-range', `0-${Math.max(0, rows.length - 1)}/${rows.length}`)
        return send(200, req.headers.accept?.includes('vnd.pgrst.object') ? rows[0] ?? null : rows)
      }
      if (/^ai_/.test(table)) {
        calls[`${req.method} ${table}`] = (calls[`${req.method} ${table}`] ?? 0) + 1
        return send(200, await writeTable(req.method ?? '', table, url.searchParams, String(req.headers.prefer ?? ''), await body(req)))
      }
    }
    if (url.pathname.startsWith('/rest/v1/')) return send(200, req.headers.accept?.includes('vnd.pgrst.object') ? null : [])
    return send(404, { message: 'not found' })
  } catch (e) { return send(500, { message: e instanceof Error ? e.message : String(e) }) }
}).listen(PORT, '127.0.0.1', () => console.log(`synthetic backend on ${PORT}`))
