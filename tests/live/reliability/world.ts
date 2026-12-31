import { vi } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { TurnEnvelope, type PendingApproval } from '#/genius/turn/contracts'
import { RpcIdempotency } from '#/genius/turn/idempotency'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore } from '#/server/execution/grants'
import { handleGeniusExecute, type ExecuteDeps, type GeniusExecuteBody } from '#/server/genius/execute'
import { proposeOps, type ProposeModel } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { handleTurn } from '#/server/genius/turn'
import { rpcClient, type TestDb } from '../../sql/harness'
import { installFakeModel, script } from '../fakeModel'
import * as outreachModule from '#/server/genius/outreach'

/**
 * One isolated workspace for the reliability half of the evaluation set, over the real turn, planner, approval, execution and SQL (every
 * migration, in PGlite). Replaced: the words of the model (tests/live/fakeModel.ts) and the email service, which is a counter at the
 * network edge. Faults are injected where they happen in life: at the network, at the database call, at the bookkeeping after an effect.
 */
export const SECRET = 'eval-signing-secret-not-a-real-one-0123456789'

/** everything that was sent to the AI service */
export const toldModel: string[] = []
/** how the AI service fails, and how often it was asked meanwhile */
export const aiFault = { mode: 'none' as 'none' | 'network' | 'timeout' | 'garbage' | '429' | '503', calls: 0 }
/** what the email service does with the next request. In `drop`, `timeout` and `no_receipt` it HAS taken the email: only its answer is lost */
export type MailMode = 'ok' | 'reject' | 'server_error' | 'drop' | 'timeout' | 'no_receipt'
export const mail = { mode: 'ok' as MailMode, calls: 0, unlimited: 0, box: [] as { to: string[]; subject: string; text: string }[] }

const real = globalThis.fetch
const integrationDbs = new Map<string, TestDb>()
const actualOutreach = outreachModule.outreachFor

/** Synthetic PostgREST edge for the actual native integration adapter. The connection and messages
 * live in PGlite; only the HTTP transport is simulated. No live service can be reached. */
async function integrationRest(url: URL, init: RequestInit | undefined): Promise<Response> {
  const db = integrationDbs.get(url.hostname)
  if (!db) throw new Error('unknown synthetic database')
  const table = url.pathname.split('/').at(-1)!
  const method = init?.method?.toUpperCase() ?? 'GET'
  if (table === 'integration_connections' && method === 'GET') {
    const user = url.searchParams.get('user_id')
    if (!user?.startsWith('eq.')) throw new Error('missing account scope')
    const provider = url.searchParams.get('provider')
    const rows = await db.as('service_role', q => provider?.startsWith('eq.')
      ? q('select * from integration_connections where user_id=$1 and provider=$2', [user.slice(3), provider.slice(3)])
      : q('select * from integration_connections where user_id=$1', [user.slice(3)]))
    return Response.json(rows)
  }
  if (method === 'POST' && ['email_messages','integration_events'].includes(table)) {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    const allowed = table === 'email_messages'
      ? ['user_id','direction','provider','from_address','to_address','subject','body_text','body_html','source','rule_id','record_ref','module_ref','contact_ref','ticket_id','status','provider_message_id','error']
      : ['user_id','provider','level','message']
    const keys = Object.keys(body)
    if (keys.some(k => !allowed.includes(k))) throw new Error('unexpected integration field')
    const rows = await db.as('service_role',q => q(`insert into ${table} (${keys.join(',')}) values (${keys.map((_, i) => '$'+(i+1)).join(',')}) returning id`, keys.map(k=>body[k])))
    return url.searchParams.has('select') ? Response.json(rows[0], {status:201}) : new Response(null,{status:201})
  }
  throw new Error(`unexpected synthetic PostgREST operation: ${method} ${table}`)
}
/** the network: the email service is counted, the model is scripted, anything else is refused */
export function installNetwork() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url !== 'https://api.resend.com/emails') {
      const target = new URL(url)
      if (integrationDbs.has(target.hostname) && target.pathname.startsWith('/rest/v1/')) return integrationRest(target, init)
      throw new Error(`unexpected request to ${target.host}`)
    }
    mail.calls++
    if (!init?.signal) mail.unlimited++
    const m = JSON.parse(String(init?.body)) as { to: string[]; subject: string; text: string }
    if (mail.mode === 'reject') return Response.json({ message: 'the address is suppressed' }, { status: 422 })
    if (mail.mode === 'server_error') return Response.json({ message: 'internal' }, { status: 503 })
    mail.box.push(m)
    if (mail.mode === 'drop') throw new TypeError('fetch failed: socket closed')
    if (mail.mode === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError')
    return Response.json(mail.mode === 'no_receipt' ? {} : { id: `em_${mail.box.length}` })
  }) as typeof fetch
  installFakeModel()
  const healthy = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.includes('generativelanguage.googleapis.com')) return healthy(input, init)
    toldModel.push(String(init?.body ?? ''))
    if (aiFault.mode === 'none') return healthy(input, init)
    aiFault.calls++
    if (aiFault.mode === 'network') throw new TypeError('fetch failed')
    if (aiFault.mode === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError')
    if (aiFault.mode === 'garbage') return Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: 'erase_everything', args: 'not an object' } }] }, finishReason: 'STOP' }] })
    return Response.json({ error: { code: Number(aiFault.mode), message: 'synthetic' } }, { status: Number(aiFault.mode) })
  }) as typeof fetch
  for (const [k, v] of Object.entries({ EXECUTION_SIGNING_SECRET: SECRET, GEMINI_API_KEY: 'scripted', RESEND_API_KEY: 'synthetic', EMAIL_FROM: 'Shop <shop@x.test>' })) vi.stubEnv(k, v)
}
export function removeNetwork() { globalThis.fetch = real; integrationDbs.clear(); vi.unstubAllEnvs(); vi.restoreAllMocks() }

const f = (id: string, label: string, type = 'shortText', x: object = {}) => ({ id, name: id, label, type, order: 0, ...x })
export type Row = { id: string; data: Record<string, unknown>; version: number; deleted: boolean }
type Tool = { name: string; args: object }
type TurnOut = Record<string, any>

let n = 0
export async function openWorld(db: TestDb) {
  // Supply the synthetic service role only to the native adapter under test. Other parts of
  // the real turn keep their existing injected SQL/checkpoint fixtures, not a fake production key.
  vi.spyOn(outreachModule, 'outreachFor').mockImplementation(ctx => actualOutreach({
    ...ctx, config: {...ctx.config, serviceRoleKey:'fixture-service-role'}
  }))
  const tag = `rel${++n}`, ws = `ws_${tag}`
  const people = { owner: await db.addUser(`${tag}@x.test`), viewer: await db.addUser(`${tag}v@x.test`), member: await db.addUser(`${tag}m@x.test`), stranger: await db.addUser(`${tag}s@x.test`) }
  type Who = keyof typeof people
  /** `writesLeft` record writes, then the worker is gone; `readsFail`: the database does not answer; `noteFails`, `finishFails`: what was done cannot be written down */
  const fault = { writesLeft: Infinity, readsFail: false, noteFails: false, finishFails: false }
  const seen = { writes: 0 }
  const down = { data: null, error: { code: '08006', message: 'connection reset', details: null, hint: null } }
  const repoOf = (id: string, faults = true) => {
    const c = rpcClient(db, { user: id })
    return new CrmRepository({ rpc: async (fn: string, a: Record<string, unknown>) => {
      if (faults && fault.readsFail && fn !== 'crm_my_workspaces') return down
      if (faults && fn === 'crm_record_write') { if (fault.writesLeft <= 0) throw new Error('worker gone'); fault.writesLeft--; seen.writes++ }
      return c.rpc(fn, a)
    } } as never, id)
  }
  const admin = repoOf(people.owner, false)
  await admin.createWorkspace({ id: ws, name: tag } as never)
  await admin.upsertMember(ws, people.viewer, 'viewer')
  await admin.upsertMember(ws, people.member, 'member')
  await admin.upsertModule(ws, { id: 'customers', name: 'Customers', fields: [f('name', 'Name'), f('email', 'Email', 'email', { order: 1 }), f('phone', 'Phone', 'phone', { order: 2 })] } as never, null)
  await admin.upsertModule(ws, { id: 'contacts', name: 'Contacts', fields: [f('name', 'Name'), f('email', 'Email', 'email'), f('salary', 'Salary', 'number'), f('notes', 'Notes', 'longText')] } as never, null)

  integrationDbs.set(`${tag}.local`,db)
  await db.as('service_role',q=>q("insert into integration_connections(user_id,provider,status,account_label,connected_at) values($1,'resend','connected','Fixture Resend',now())",[people.owner]))
  const disconnectEmail = () => db.as('service_role',q=>q("update integration_connections set status='disconnected' where user_id=$1 and provider='resend'",[people.owner]))
  const rows = (moduleId: string) => db.q<Row>(`select id, data, version, deleted_at is not null as deleted from crm_records where workspace_id = $1 and module_id = $2 order by id`, [ws, moduleId])
  /** everything stored in the workspace, as one value: equal before and after means nothing was changed */
  const hash = async () => (await db.q<{ h: string }>(`select md5(coalesce((select string_agg(id || version || data::text || coalesce(deleted_at::text, ''), ',' order by id) from crm_records where workspace_id = $1), '') || coalesce((select string_agg(id || version, ',' order by id) from crm_modules where workspace_id = $1), '') || coalesce((select string_agg(id || version, ',' order by id) from crm_objects where workspace_id = $1), '')) h`, [ws]))[0].h

  // ---- a turn, as the endpoint calls it. The idempotency records are the real ones, in the database
  const clock = { ahead: 0 }
  const execStore = new MemoryExecs(() => Date.now() + clock.ahead)
  const idempotency = () => {
    const s = new RpcIdempotency(rpcClient(db, 'service_role'))
    const finish = s.finish.bind(s)
    s.finish = async (w, k, status, r) => { if (fault.finishFails && !k.startsWith('confirm:')) throw new Error('idempotency store unavailable'); return finish(w, k, status, r) }
    return s
  }
  const turn = async (envelope: Record<string, unknown>, who: Who = 'owner') => {
    const id = people[who]
    const ctx = { repo: repoOf(id), userId: id, config: { supabaseUrl: `http://${tag}.local`, ai: { apiKey: 'scripted', model: 'gemini-test', provider: 'gemini' } } } as never
    const execs = new ExecutionManager({ store: execStore, now: () => Date.now() + clock.ahead })
    return (await handleTurn(ctx, TurnEnvelope.parse({ workspaceId: ws, ...envelope }), { idempotency: idempotency(), execs })).output as TurnOut
  }
  const ask = (text: string, o: { tools?: Tool[]; say?: string; discussOnly?: boolean; as?: Who } = {}) => {
    script({ tools: (o.tools ?? []).map((t) => ({ ...t })) as never, say: o.say ?? 'It is waiting for your approval.', classify: 'MUTATE', ops: [] })
    return turn({ surface: 'crm', input: { type: 'text', text, ...(o.discussOnly ? { discussOnly: true } : {}) } }, o.as)
  }
  /** the person presses Approve */
  const approve = (a: PendingApproval, o: { as?: Who; requestId?: string; args?: Record<string, unknown> } = {}) =>
    turn({ surface: 'crm', ...(o.requestId ? { requestId: o.requestId } : {}), input: { type: 'capability', capability: a.capability, args: { ...a.args, ...o.args, confirmation: a.token } } }, o.as)

  // ---- a plan, from the message to the rows, with durable approvals
  let ops: unknown = []
  const model: ProposeModel = async () => ({ content: typeof ops === 'string' ? ops : JSON.stringify(ops) })
  const plan = async (body: Partial<GeniusExecuteBody> & { request: string }, o: { ops?: SchemaOp[] | string; as?: Who } = {}) => {
    if (o.ops !== undefined) ops = o.ops
    const id = people[o.as ?? 'owner']
    const store = new RunStore(rpcClient(db, 'service_role'))
    store.recordAction = async (...a) => { if (fault.noteFails) throw new Error('worker gone'); return RunStore.prototype.recordAction.apply(store, a) }
    const mods = ((await admin.snapshot(ws)).modules ?? []).filter((m) => !m.deletedAt)
    const deps: ExecuteDeps = {
      repo: repoOf(id), userId: id, secret: SECRET, hasModules: mods.length > 0, knownNames: mods.map((m) => m.name), answer: async () => 'It would do that.',
      grants: { store, repoFor: (u) => repoOf(u) }, propose: async () => { throw new Error('unscoped planning is not used') }, proposeScoped: (a) => proposeOps({ ...a, model }),
      runtime: { wanted: 'inline' }, checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')),
    }
    return handleGeniusExecute(deps, { workspaceId: ws, ...body })
  }
  const decide = (p: { threadId?: string; planHash?: string }, as?: Who) => plan({ request: 'x', threadId: p.threadId, planHash: p.planHash, decision: 'approve' }, { as })
  const modules = async () => ((await admin.snapshot(ws)).modules ?? []).filter((m) => !m.deletedAt).map((m) => ({ id: m.id, name: m.name, fields: m.fields as unknown as { id: string; label: string; type: string; options?: { label: string }[]; relation?: { moduleId: string } }[] }))
  const objects = () => db.q<{ kind: string; id: string; name: string; doc: Record<string, unknown> }>(`select kind, id, name, doc from crm_objects where workspace_id = $1 and deleted_at is null order by id`, [ws])
  return { ws, people, admin, fault, seen, clock, rows, hash, ask, approve, plan, decide, modules, objects, disconnectEmail }
}
export type World = Awaited<ReturnType<typeof openWorld>>
/** what a refused or failed call said */
export const refusal = (p: Promise<unknown>) => p.then((v) => { throw new Error(`expected a refusal, got ${JSON.stringify(v).slice(0, 300)}`) }, (e: Error & { code?: string }) => ({ code: e.code, message: e.message }))
