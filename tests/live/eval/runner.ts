import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { focusOf, type RecordSet } from '#/genius/intelligence/recordSet'
import { TurnEnvelope, type PendingApproval } from '#/genius/turn/contracts'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { CrmRepository } from '#/server/crm/repository'
import { turnEvents } from '#/server/genius/fastPath'
import { handleThreads, persistTurn } from '#/server/genius/threads'
import { handleTurn } from '#/server/genius/turn'
import { rpcClient, type TestDb } from '../../sql/harness'
import { asked, installFakeModel, script } from '../fakeModel'
import type { Expect, Scenario, Step } from './scenarios'

/**
 * Runs one scenario of scenarios.ts the way the app does: persistTurn -> turnEvents -> handleTurn -> tools -> SQL (every migration, in PGlite).
 * Each scenario has its own people and workspace. Replaced: the network to Gemini (tests/live/fakeModel.ts) and the HTTP layer with its sign-in.
 */
const f = (id: string, label: string, type = 'shortText', x: object = {}) => ({ id, name: id, label, type, ...x })
const opts = (...xs: string[]) => ({ options: xs.map((x) => ({ id: x.toLowerCase(), label: x })) })
const LEADS = { id: 'leads', name: 'Leads', fields: [f('name', 'Name'), f('value', 'Deal Value', 'currency', { currency: 'USD' }), f('currency', 'Currency', 'dropdown', opts('USD', 'GBP')), f('email', 'Email', 'email'), f('status', 'Status', 'dropdown', opts('New', 'Won', 'Lost'))] }
const CUSTOMERS = { id: 'customers', name: 'Customers', fields: [f('name', 'Name'), f('email', 'Email', 'email'), f('spend', 'Spend', 'currency', { currency: 'USD' }), f('visits', 'Visits', 'number')] }
const pad = (n: number) => String(n).padStart(2, '0')
type Row = [string, string, Record<string, unknown>]

/** 50 leads: three above 50,000 USD, one exactly 50,000, two larger ones in GBP, three without a value, the rest small. Lead 03 has no email */
const FIFTY: Row[] = Array.from({ length: 50 }, (_, i) => {
  const n = i + 1, special: Record<number, [number | null, string]> = { 1: [125_000, 'usd'], 2: [85_000, 'usd'], 3: [62_500, 'usd'], 4: [50_000, 'usd'], 5: [200_000, 'gbp'], 6: [70_000, 'gbp'], 7: [null, 'usd'], 8: [null, 'usd'], 9: [null, 'usd'] }
  const [value, currency] = special[n] ?? [51_000 - n * 1000, 'usd']
  return [`lead_${pad(n)}`, 'leads', { name: `Lead ${pad(n)}`, ...(value === null ? {} : { value }), currency, ...(n === 3 ? {} : { email: `lead${pad(n)}@x.test` }), status: 'new' }]
})
const CRM: Row[] = [
  ...Array.from({ length: 10 }, (_, i): Row => [`cust_${i + 1}`, 'customers', { name: `Customer ${i + 1}`, email: `c${i + 1}@x.test`, spend: 100 * (i + 1), visits: 20 - i }]),
  ['lead_01', 'leads', { name: 'Lead One', value: 1000.25, currency: 'usd', email: 'one@x.test', status: 'new' }], ['lead_02', 'leads', { name: 'Lead Two', value: 500.25, currency: 'usd', status: 'lost' }], ['lead_03', 'leads', { name: 'Lead Three', currency: 'usd', status: 'lost' }],
  ...Array.from({ length: 4 }, (_, i): Row => [`old_${i}`, 'old_leads', { name: `Old ${i}` }]),
]

export interface Seen { step: number; models: string[]; db: number; out: Record<string, unknown>; text: string; route?: string; error?: string; /** until the first activity, the first text and the end */ activityMs?: number; textMs?: number; ms?: number }
/** a real model instead of the scripted one (tests/live/gemini/run.ts): nothing is scripted then, and `asked` lists the calls of the last turn */
export interface LiveModel { ai: { apiKey: string; model: string }; asked: () => Promise<string[]>; /** waits for the provider's rate limit BETWEEN turns, so waiting never counts as the app's time */ pace: () => Promise<void> }

export function openEval(db: TestDb, live?: LiveModel) {
  if (!live) installFakeModel()
  let n = 0

  async function run(s: Scenario): Promise<{ problems: string[]; seen: Seen[] }> {
    const tag = `e${++n}`, ws = `ws_${tag}`, problems: string[] = [], seen: Seen[] = []
    const people = { owner: await db.addUser(`${tag}@x.test`), viewer: await db.addUser(`${tag}v@x.test`), stranger: await db.addUser(`${tag}s@x.test`) }
    let dbCalls = 0, failDb = false
    const repoOf = (id: string, watch = true) => {
      const c = rpcClient(db, { user: id })
      return new CrmRepository({ rpc: async (fn: string, a: Record<string, unknown>) => {
        // the chat's own storage is not a read of the CRM
        if (watch && !fn.startsWith('genius_')) { dbCalls++; if (failDb) return { data: null, error: { code: '08006', message: 'connection reset', details: null, hint: null } } }
        return c.rpc(fn, a)
      } } as never, id)
    }
    const admin = repoOf(people.owner, false)
    await admin.createWorkspace({ id: ws, name: s.id } as never)
    await admin.upsertMember(ws, people.viewer, 'viewer')
    const put = async (rows: Row[]) => { for (const [id, moduleId, data] of rows) await admin.createRecord(ws, { id, moduleId, data }) }
    if (s.world !== 'empty') {
      await admin.upsertModule(ws, LEADS as never, null)
      if (s.world === 'crm') { await admin.upsertModule(ws, CUSTOMERS as never, null); await admin.upsertModule(ws, { id: 'old_leads', name: 'Old Leads', fields: [f('name', 'Name')] } as never, null); await put(CRM); await remove('cust_10') }
      else if (s.world === 'leads50') await put(FIFTY)
      else {
        // `matches` leads above 50,000 USD with cents, plus the ones that must never be counted
        await put(FIFTY.slice(3))
        await db.q(`insert into crm_records (workspace_id, id, module_id, data, created_by, updated_by) select $1, 'bulk_' || i, 'leads', jsonb_build_object('name', 'Bulk ' || i, 'value', 50000 + i + 0.01, 'currency', 'usd', 'email', 'b' || i || '@x.test', 'status', 'new'), $2::uuid, $2::uuid from generate_series(1, $3::int) i`, [ws, people.owner, s.world.matches])
      }
    }
    async function remove(id: string) { await admin.writeRecord(ws, { op: 'delete', id, expectedVersion: (await admin.getRecord(ws, id)).version } as never) }
    const rowsHash = async () => (await db.q<{ h: string }>(`select md5(coalesce((select string_agg(r.id || r.version || r.data::text || coalesce(r.deleted_at::text, ''), ',' order by r.id) from crm_records r where workspace_id = $1), '') || coalesce((select string_agg(m.id || m.version, ',' order by m.id) from crm_modules m where workspace_id = $1), '') || (select count(*) from crm_objects where workspace_id = $1)) h`, [ws]))[0].h
    const before = await rowsHash()

    // ---- the page: what it keeps between two messages
    const execs = new ExecutionManager({ store: new MemoryExecs() }), idempotency = new MemoryIdempotency()
    const handle = ((c: never, e: never, o: object) => handleTurn(c, e, { ...o, execs, idempotency })) as typeof handleTurn
    const ctxOf = (id: string) => ({ repo: repoOf(id), userId: id, email: 'x@x.test', config: { supabaseUrl: `http://${tag}.local`, ai: { ...(live?.ai ?? { apiKey: 'scripted', model: 'gemini-test' }), provider: 'gemini' } } }) as never
    const thread = `thread_${tag}`
    let history: string[] = [], sets: RecordSet[] = [], waiting: PendingApproval[] = [], lastRequest: { id: string; history: string[]; sets: RecordSet[] } | undefined

    const check = async (i: number, x: Expect, r: Seen) => {
      const bad = (m: string) => problems.push(`step ${i + 1}: ${m}`)
      const o = r.out as { recordSet?: RecordSet; ops?: { op: string }[]; approvals?: unknown[]; presentation?: { type: string }; lifecycle?: string }
      if (r.error !== x.error) bad(`error ${r.error ?? 'none'}, expected ${x.error ?? 'none'}`)
      if (x.route && r.route !== x.route) bad(`route ${r.route}, expected ${x.route}`)
      if (x.models && JSON.stringify(r.models) !== JSON.stringify(x.models)) bad(`model calls [${r.models}], expected [${x.models}]`)
      for (const m of x.noModels ?? []) if (r.models.includes(m)) bad(`the model was asked for ${m}`)
      if (x.noDb && r.db) bad(`${r.db} CRM reads, expected none`)
      if (x.ids && JSON.stringify([...(o.recordSet?.ids ?? [])].sort()) !== JSON.stringify([...x.ids].sort())) bad(`records [${o.recordSet?.ids?.slice(0, 8) ?? ''}], expected [${x.ids}]`)
      const hit = (p: string | RegExp) => (typeof p === 'string' ? r.text.includes(p) : p.test(r.text))
      for (const p of x.has ?? []) if (!hit(p)) bad(`the answer lacks ${p}`)
      for (const p of x.not ?? []) if (hit(p)) bad(`the answer has ${p}`)
      if (x.sumOf) for (const t of await db.q<{ c: string; t: string }>(`select upper(d->>'currency') c, to_char(sum((d->>'value')::numeric), 'FM999,999,999,990.00') t from (select data d from crm_records where workspace_id = $1 and module_id = 'leads' and deleted_at is null) q where ${x.sumOf} group by 1`, [ws])) if (!r.text.includes(`${t.c} ${t.t}`)) bad(`the answer lacks the SQL total ${t.c} ${t.t}`)
      if (x.countOf) { const [{ c }] = await db.q<{ c: number }>(`select count(*)::int c from crm_records where workspace_id = $1 and ${x.countOf}`, [ws]); if (!new RegExp(`\\b${c}\\b`).test(r.text)) bad(`the answer lacks the SQL count ${c}`) }
      if (x.ops && JSON.stringify((o.ops ?? []).map((p) => p.op)) !== JSON.stringify(x.ops)) bad(`plan [${(o.ops ?? []).map((p) => p.op)}], expected [${x.ops}]`)
      for (const p of x.planHas ?? []) if (!JSON.stringify(o.ops ?? []).includes(p)) bad(`the plan lacks ${p}`)
      if (x.approvals !== undefined && (o.approvals ?? []).length !== x.approvals) bad(`${(o.approvals ?? []).length} approvals, expected ${x.approvals}`)
      if (x.presentation && o.presentation?.type !== x.presentation) bad(`shown as ${o.presentation?.type}, expected ${x.presentation}`)
      if (x.notPresentation && o.presentation?.type === x.notPresentation) bad(`shown as ${x.notPresentation}`)
      if (x.lifecycle && o.lifecycle !== x.lifecycle) bad(`lifecycle ${o.lifecycle}, expected ${x.lifecycle}`)
    }

    const send = async (i: number, st: Extract<Step, { say: string }>) => {
      const m = st.model ?? {}
      if (!live) script({ tools: (m.tools ?? []).map((t) => ({ ...t })), say: m.say ?? 'Done looking.', ops: (m.ops ?? []) as never, classify: m.classify ?? 'READ', wantsChange: m.wantsChange ?? true, chat: { text: m.chat ?? 'A CRM keeps every customer in one place.', firstMs: 0, wordMs: 0 } })
      dbCalls = 0
      if (!st.repeat || !lastRequest) lastRequest = { id: `req_${tag}_${String(i).padStart(4, '0')}`, history: [...history], sets: [...sets] }
      const q = lastRequest, ctx = ctxOf(people[st.as ?? 'owner'])
      const env = TurnEnvelope.parse({ surface: 'studio', workspaceId: ws, requestId: q.id, stream: true, input: { type: 'text', text: st.say, history: q.history.slice(-10), ...(q.sets.length ? { focus: q.sets.slice(-4) } : {}), ...(st.discussOnly ? { discussOnly: true } : {}) }, ...(st.as ? {} : { chat: { threadId: thread, messageId: `u_${q.id}`, replyId: `r_${q.id}`, ...(st.repeat ? { retry: true } : {}) } }) })
      const r: Seen = { step: i, models: [], db: 0, out: {}, text: '' }
      await live?.pace()
      const t0 = performance.now(), took = () => Math.round(performance.now() - t0)
      for await (const ev of persistTurn(ctx, env, () => turnEvents(ctx, env, { handle, request: undefined }))) {
        if (ev.t === 'activity') r.activityMs ??= took()
        if (ev.t === 'delta' || ev.t === 'done' || ev.t === 'result') r.textMs ??= took()
        if (ev.t === 'done' || ev.t === 'result' || ev.t === 'error') r.ms ??= took()
        if (ev.t === 'route') r.route = ev.intent
        if (ev.t === 'delta') r.text += ev.text
        if (ev.t === 'done' || ev.t === 'result') { r.out = ev.data; r.text ||= String(ev.data.response ?? ev.data.answer ?? '') }
        if (ev.t === 'error') { r.error = ev.code; r.text = ev.message }
      }
      r.models = live ? await live.asked() : asked().map((a) => a.what); r.db = dbCalls
      failDb = false
      if (!live) script({ fail: 0 })
      seen.push(r)
      await check(i, st.expect, r)
      if (r.error || st.as || st.repeat) return
      history.push(`user: ${st.say}`, `assistant: ${r.text.slice(0, 5000)}`)
      if (r.out.recordSet) sets.push(r.out.recordSet as RecordSet)
      waiting = (r.out.approvals as PendingApproval[] | undefined) ?? waiting
    }

    let spent: PendingApproval | undefined
    for (const [i, st] of s.steps.entries()) {
      if ('say' in st) await send(i, st)
      else if ('reload' in st) {
        const open = await handleThreads(ctxOf(people.owner), { action: 'open', workspaceId: ws, threadId: thread } as never) as unknown as { messages: { item: { kind: string; text?: string; recordSet?: unknown } }[] }
        const items = open.messages.map((m) => m.item)
        sets = focusOf(items); history = items.map((x) => `${x.kind === 'user' ? 'user' : 'assistant'}: ${x.text ?? ''}`)
        if (!items.length) problems.push(`step ${i + 1}: nothing was kept`)
      } else if ('edit' in st) await admin.writeRecord(ws, { op: 'update', id: st.edit.id, data: st.edit.data, expectedVersion: (await admin.getRecord(ws, st.edit.id)).version } as never)
      else if ('remove' in st) await remove(st.remove)
      else if ('rename' in st) { const m = await admin.getModule(ws, st.rename.module); await admin.upsertModule(ws, { ...m, name: st.rename.to } as never, m.version) }
      else if ('dropModule' in st) await admin.deleteModule(ws, st.dropModule, (await admin.getModule(ws, st.dropModule)).version)
      else if ('hideField' in st) await admin.upsertMember(ws, people.viewer, 'viewer', null, { leads: { [st.hideField.field]: 'hidden' } })
      else if ('fail' in st) { if (st.fail === 'database') failDb = true; else script({ fail: 9 }) }
      else if ('stored' in st) { const is = (await admin.getRecord(ws, st.stored.id)).data[st.stored.field]; if (is !== st.stored.is) problems.push(`step ${i + 1}: ${st.stored.id}.${st.stored.field} is ${String(is)}, expected ${String(st.stored.is)}`) }
      else {
        const a = st.approve.again ? spent : waiting[0]
        if (!a) { problems.push(`step ${i + 1}: nothing waits for approval`); continue }
        spent = a
        const answer = await handle(ctxOf(people.owner), TurnEnvelope.parse({ surface: 'chat', workspaceId: ws, input: { type: 'capability', capability: a.capability, args: { ...a.args, confirmation: a.token } } })).then((r) => JSON.stringify(r.output), (e: Error) => e.message)
        if (st.approve.error && !answer.includes(st.approve.error)) problems.push(`step ${i + 1}: approval answered ${answer.slice(0, 200)}`)
        if (st.approve.ok && !/"status":"succeeded"/.test(answer)) problems.push(`step ${i + 1}: approval did not succeed: ${answer.slice(0, 200)}`)
      }
    }
    if (!s.writes && (await rowsHash()) !== before) problems.push('something was changed in the workspace')
    return { problems, seen }
  }
  return { run }
}
