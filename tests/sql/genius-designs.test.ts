import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// the server's own key, against the test database instead of a real one
const admin = vi.hoisted(() => ({ client: undefined as unknown }))
vi.mock('#/server/context', async (orig) => ({ ...(await orig<typeof import('#/server/context')>()), adminClient: () => admin.client }))
// acting as the person who approved: their own rights in the test database, instead of a minted session
vi.mock('#/server/execution/wiring', async (orig) => {
  const real = await orig<typeof import('#/server/execution/wiring')>()
  return { ...real, grantDeps: (e: Parameters<typeof real.grantDeps>[0]) => { const g = real.grantDeps(e); return { ...g, grants: { ...g.grants, repoFor: async (u: string) => new CrmRepository(rpcClient(db, { user: u }) as never, u) } } } }
})

import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { DRAFT_TTL_MS, MemoryDrafts } from '#/genius/turn/drafts'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { runTurn } from '#/genius/turn/runTurn'
import type { TurnEnvelope } from '#/genius/turn/contracts'
import { planHashOf } from '#/server/execution/grants'
import { CrmRepository } from '#/server/crm/repository'
import { Designs } from '#/server/genius/designs'
import { buildRegistry, loadSnapshot } from '#/server/genius/turn'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** An unfinished design outlives its draft, its approval and every process; opening it approves and changes nothing. Synthetic data only. */
const WS = 'ws_designs', DAY = 86_400_000
const sql = (p: string) => readFileSync(`supabase/${p}`, 'utf8')
const field = (id: string, label = id, type = 'shortText') => ({ id, name: id, label, type })
const blueprint = (name: string, ...fields: string[]) => ({ meta: { name }, modules: [{ id: 'clinics', singular: 'Clinic', plural: 'Clinics', fields: fields.map((f) => ({ id: f, label: f, type: 'text' })) }], relationships: [{ id: 'r', label: 'Company', sourceModuleId: 'clinics', targetModuleId: 'companies' }], workflows: [{ id: 'w', name: 'Welcome' }] })
const OPS = [
  { id: 'm', op: 'module.create', module: { id: 'visits', name: 'Visits', fields: [field('title', 'Title')] } },
  { id: 'f', op: 'field.add', moduleId: 'companies', field: field('size', 'Size') },
] as unknown as SchemaOp[]

let db: TestDb, owner = '', member = '', outsider = ''
/** everything a new process would have: nothing is shared with the call before except the database (and the drafts when given) */
async function call<T = any>(capability: string, args: Record<string, unknown>, o: { user?: string; drafts?: MemoryDrafts } = {}): Promise<T> {
  const user = o.user ?? owner
  const ctx = { repo: new CrmRepository(rpcClient(db, { user }) as never, user), userId: user, email: 'x@x.test', config: { supabaseUrl: 'http://designs', ai: {} } } as never
  const registry = buildRegistry({ ctx, workspaceId: WS, snapshot: await loadSnapshot(ctx, WS), drafts: o.drafts ?? new MemoryDrafts(), checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')) })
  const env: TurnEnvelope = { surface: 'studio', workspaceId: WS, input: { type: 'capability', capability, args } }
  return (await runTurn(env, { registry, principal: { kind: 'user', id: user, permissions: [] }, idempotency: new MemoryIdempotency() })).output as T
}
const designs = (user = owner) => new Designs(new CrmRepository(rpcClient(db, { user }) as never, user), WS)
const moduleIds = async () => (await db.q<{ id: string }>(`select id from crm_modules where workspace_id = '${WS}' and deleted_at is null order by id`)).map((r) => r.id)
const repo = () => new CrmRepository(rpcClient(db, { user: owner }) as never, owner)

beforeAll(async () => {
  db = await createTestDb()
  admin.client = rpcClient(db, 'service_role')
  owner = await db.addUser('designs@example.com'); member = await db.addUser('designs-m@example.com'); outsider = await db.addUser('designs-o@example.com')
  await repo().createWorkspace({ id: WS, name: 'Designs' })
  await repo().upsertModule(WS, { id: 'companies', name: 'Companies', fields: [field('name', 'Name'), field('city', 'City')] } as never, null)
  await db.q(`insert into workspace_members (workspace_id, user_id, role) values ('${WS}', '${member}', 'member')`)
}, 120_000)
afterAll(async () => db?.close())
beforeEach(() => { vi.stubEnv('EXECUTION_SIGNING_SECRET', 'unit-test-signing-secret-not-a-real-one-0123456789') })
afterEach(() => { vi.unstubAllEnvs() })

describe('a design in the preview', () => {
  it('keeps revisions, requirements, refusals, questions and instructions after the draft expired and the server restarted', async () => {
    let now = Date.now()
    const drafts = new MemoryDrafts(() => now)
    await call('studio.saveDraft', { proposalId: 'p1', blueprint: blueprint('Clinic CRM', 'name'), state: 'validated', about: { objective: 'A CRM for clinics', requirements: [{ text: 'All amounts in PKR', status: 'accepted' }, { text: 'Never add a phone field', status: 'rejected' }], questions: ['Which cities?'] } }, { drafts })
    await call('studio.saveDraft', { proposalId: 'p2', blueprint: blueprint('Clinic CRM', 'name', 'city'), state: 'validated', about: { continues: 'p1', instruction: 'add a city', questions: [], requirements: [{ text: 'Only Lahore', status: 'accepted' }] } }, { drafts })
    now += DRAFT_TTL_MS + 1
    expect((await call('studio.loadDraft', { proposalId: 'p2' }, { drafts })).draft).toBeNull()

    const { designs: rows } = await call('studio.designs', {})
    expect(rows).toHaveLength(1)
    const o = await call('studio.openDesign', { id: rows[0].id })
    expect(o.design).toMatchObject({ title: 'Clinic CRM', revision: 2, content: blueprint('Clinic CRM', 'name', 'city') })
    expect(o.design.state).toMatchObject({ objective: 'A CRM for clinics', questions: [], workflows: ['Welcome'], relationships: ['clinics.Company -> companies'], modules: [{ id: 'clinics', name: 'Clinics', fields: ['name', 'city'] }] })
    expect(o.design.state.requirements).toEqual([{ text: 'All amounts in PKR', status: 'accepted' }, { text: 'Never add a phone field', status: 'rejected' }, { text: 'Only Lahore', status: 'accepted' }])
    expect(o.design.history.map((h: { instruction: string }) => h.instruction)).toEqual(['', 'add a city'])
    expect((await call('studio.openDesign', { id: rows[0].id, revision: 1 })).design.content).toEqual(blueprint('Clinic CRM', 'name'))
    expect(o).toMatchObject({ needsApproval: true, approval: { phase: 'none' } })
    expect(await moduleIds()).toEqual(['companies'])
  })
  it('the same content again is not a new revision, and two tabs saving at once both count', async () => {
    const d = (await designs().list())!.find((x) => x.kind === 'blueprint')!
    await call('studio.saveDraft', { proposalId: 'p2', blueprint: blueprint('Clinic CRM', 'name', 'city'), state: 'validated' })
    expect((await designs().find({ id: d.id }))!.revision).toBe(2)
    await Promise.all([designs().note('p2', { requirements: [{ text: 'From tab one', status: 'accepted' }] }), designs().note('p2', { requirements: [{ text: 'From tab two', status: 'accepted' }] })])
    expect(JSON.stringify((await designs().find({ id: d.id }))!.state)).toMatch(/From tab one.*From tab two|From tab two.*From tab one/)
  })
  it('a credential in the words is not kept', async () => {
    await designs().note('p2', { requirements: [{ text: `use the key sk_live_${'a1B2'.repeat(8)} for this`, status: 'accepted' }] })
    expect(JSON.stringify((await designs().find({ ref: 'p2' }))!.state)).not.toContain('sk_live_a1B2')
  })
})

describe('a plan whose approval is over', () => {
  let id = '', first = { threadId: 'gone_thread', planHash: '' }
  it('is still there when its checkpoint was cleaned up, and says that it needs a new approval', async () => {
    first.planHash = await planHashOf(OPS)
    await designs().keepPlan({ ...first, ops: OPS, request: 'track visits', expiresAt: new Date(Date.now() - 90 * DAY).toISOString() })
    id = (await designs().find({ ref: 'gone_thread' }))!.id
    const o = await call('studio.openDesign', { id })
    expect(o).toMatchObject({ approval: { phase: 'expired' }, needsApproval: true, check: { changes: [], problems: [], missingPermissions: [] } })
    await expect(call('studio.decide', { ...first, decision: 'approve' })).rejects.toMatchObject({ code: 'approval_not_found' })
  })
  it('shows what changed since: renamed, removed, added', async () => {
    const m = (await repo().snapshot(WS)).modules!.find((x) => x.id === 'companies')!
    await repo().upsertModule(WS, { id: 'companies', name: 'Accounts', fields: [field('name', 'Name'), field('owner', 'Owner')] } as never, m.version)
    expect((await call('studio.openDesign', { id })).check.changes).toEqual(['Companies is now called Accounts.', 'Accounts: the field City was removed.', 'Accounts: the field Owner was added.'])
  })
  it('renewing gives a new approval with a new thread and expiry, and applies nothing; approving that one does', async () => {
    const r = await call('studio.renewDesign', { id })
    expect(r).toMatchObject({ lifecycle: 'awaiting_approval', ops: OPS })
    expect(r.threadId).not.toBe('gone_thread')
    expect(Date.parse(r.approval.expiresAt)).toBeGreaterThan(Date.now())
    expect(await moduleIds()).toEqual(['companies'])
    await expect(call('studio.renewDesign', { id })).rejects.toMatchObject({ code: 'approval_open' })
    const done = await call('studio.decide', { threadId: r.threadId, planHash: r.planHash, decision: 'approve' })
    expect(done.lifecycle, done.response).toBe('applied')
    expect(await moduleIds()).toEqual(['companies', 'visits'])
    const o = await call('studio.openDesign', { id })
    expect(o.design.state.outcome).toMatchObject({ lifecycle: 'applied', verified: true })
    expect(o.design.state.executions.at(-1)).toMatchObject({ threadId: r.threadId, lifecycle: 'applied' })
    expect(o.approval.phase).toBe('applied')
    await expect(call('studio.renewDesign', { id })).rejects.toMatchObject({ code: 'already_applied' })
  })
  it('a plan that no longer fits is refused with the reason, and a role that lost the right cannot renew', async () => {
    const ops = [{ id: 'x', op: 'module.create', module: { id: 'visits', name: 'Visits', fields: [field('title')] } }] as unknown as SchemaOp[]
    await designs().keepPlan({ threadId: 'late', planHash: await planHashOf(ops), ops, request: 'visits again' })
    const late = (await designs().find({ ref: 'late' }))!.id
    await expect(call('studio.renewDesign', { id: late })).rejects.toMatchObject({ code: 'plan_invalid', message: expect.stringContaining('Visits already exists') })
    const mine = [{ id: 'y', op: 'module.create', module: { id: 'other', name: 'Other', fields: [field('title')] } }] as unknown as SchemaOp[]
    await designs(member).keepPlan({ threadId: 'mem', planHash: await planHashOf(mine), ops: mine, request: 'other' })
    const theirs = (await designs(member).find({ ref: 'mem' }))!.id
    expect((await call('studio.openDesign', { id: theirs }, { user: member })).check.missingPermissions).toEqual(['schema.manage'])
    await expect(call('studio.renewDesign', { id: theirs }, { user: member })).rejects.toMatchObject({ code: 'forbidden' })
    expect(await moduleIds()).toEqual(['companies', 'visits'])
  })
})

describe('whose it is, and how it goes', () => {
  it('nobody else sees, opens, renews or deletes it; the tables are closed', async () => {
    const id = (await designs().list())![0].id
    expect((await designs(member).list())!.some((d) => d.id === id)).toBe(false)
    await expect(call('studio.openDesign', { id }, { user: member })).rejects.toMatchObject({ code: 'design_not_found' })
    expect((await call('studio.deleteDesign', { id }, { user: member })).deleted).toBe(false)
    await expect(designs(outsider).list()).rejects.toMatchObject({ status: 404 })
    for (const t of ['genius_designs', 'genius_design_revisions']) for (const role of ['anon', 'authenticated']) expect((await db.q<{ ok: boolean }>(`select has_table_privilege('${role}', 'public.${t}', 'select') ok`))[0].ok).toBe(false)
  })
  it('goes with its conversation, and a late save does not bring it back', async () => {
    const r = repo()
    await r.call('genius_thread_sync', { p_workspace: WS, p_thread: 'thread_design_1', p_items: [{ item: { id: 'u1', kind: 'user', text: 'hi' }, base: 0 }] })
    await designs().keepBlueprint('pt', blueprint('Tied', 'name'), { threadId: 'thread_design_1' })
    expect(await designs().find({ ref: 'pt' })).not.toBeNull()
    await r.call('genius_thread_delete', { p_workspace: WS, p_thread: 'thread_design_1' })
    expect(await designs().find({ ref: 'pt' })).toBeNull()
    expect(await designs().keepBlueprint('pt', blueprint('Tied', 'name'), { threadId: 'thread_design_1' })).toBe(false)
    expect(await designs().find({ ref: 'pt' })).toBeNull()
  })
  it('a person deletes their own, with every revision', async () => {
    const d = (await designs().find({ ref: 'p2' }))!
    expect((await call('studio.deleteDesign', { id: d.id })).deleted).toBe(true)
    expect(await db.q(`select 1 from genius_design_revisions where design_id = '${d.id}'`)).toHaveLength(0)
  })
  it('rollback: drafts work as before and say so; applying again brings the designs back', async () => {
    const before = (await designs().list())!.length
    expect(before).toBeGreaterThan(0)
    await db.pg.exec(sql('rollback/1030_genius_designs.down.sql'))
    expect(await call('studio.saveDraft', { proposalId: 'p9', blueprint: blueprint('X', 'name'), state: 'draft' })).toMatchObject({ ok: true, version: 1 })
    expect(await call('studio.designs', {})).toMatchObject({ available: false, designs: [] })
    await expect(call('studio.openDesign', { id: 'x' })).rejects.toMatchObject({ code: 'database_not_ready' })
    await db.pg.exec(sql('migrations/1030_genius_designs.sql'))
    await db.pg.exec(sql('migrations/1030_genius_designs.sql'))
    expect((await designs().list())!.length).toBe(before)
  })
})
