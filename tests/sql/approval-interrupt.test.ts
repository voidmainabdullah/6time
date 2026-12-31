import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { resetLimits } from '#/genius/limits'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore, type GrantDeps } from '#/server/execution/grants'
import { capabilityAgents } from '#/server/genius/capabilityAgents'
import { handleGeniusExecute, type ExecuteDeps, type GeniusExecuteBody } from '#/server/genius/execute'
import { proposeOps, type ProposeModel } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

/**
 * LangGraph interrupt() approval on a real Postgres (PGlite): the graph pauses at the approval node, the checkpoint is in the database,
 * and a NEW handler instance with a NEW checkpoint saver (a restarted process) resumes the same thread with the decision.
 * The model is a scripted stand-in: these tests prove pause/resume, authority and idempotency, not what a live model proposes.
 */
const f = (id: string, label: string, type: string) => ({ id, label, type })
const mod = (id: string, extra: Record<string, unknown> = {}): SchemaOp => ({ id, op: 'module.create', module: { id, name: id[0]!.toUpperCase() + id.slice(1), fields: [f('name', 'Name', 'shortText')], ...extra } }) as SchemaOp
const addField = (moduleId: string, fid: string): SchemaOp => ({ id: `add_${fid}`, op: 'field.add', moduleId, field: f(fid, fid, 'shortText') }) as SchemaOp

describe('Human-in-the-loop with LangGraph interrupt (Postgres, persistent checkpoints)', () => {
  let db: TestDb
  let owner = '', other = ''
  let repo: CrmRepository, otherRepo: CrmRepository
  let grants: GrantDeps
  let proposals = 0
  let script: (fix: boolean) => SchemaOp[] = () => []
  const ws = 'ws_hitl'
  const SECRET = 'test-signing-secret-0123456789abcdef-xyz'
  const model: ProposeModel = async (messages) => { proposals++; return { content: JSON.stringify(script(messages[messages.length - 1]!.content.includes('A previous attempt of your part had these problems'))) } }
  const saver = () => new RpcCheckpointSaver(rpcClient(db, 'service_role')) // new instance = restarted process
  const deps = async (r = repo, userId = owner, over: Partial<ExecuteDeps> = {}): Promise<ExecuteDeps> => {
    const snap = (await r.snapshot(ws).catch(() => ({ modules: [] }))) as { modules?: { id: string; name: string; fields: unknown[] }[] | null }
    const shape = { modules: (snap.modules ?? []).map((m) => ({ id: m.id, name: m.name, fields: m.fields as never })) }
    return {
      repo: r, userId, grants, secret: SECRET, hasModules: shape.modules.length > 0, knownNames: shape.modules.map((m) => m.name), answer: async () => 'read',
      propose: (req, history) => proposeOps({ request: req, history, shape, model }),
      proposeScoped: (a) => proposeOps({ ...a, model }),
      capabilities: capabilityAgents({ repo: r, workspaceId: ws, answer: async () => ({ text: 'ok', steps: [] }) }),
      runtime: { wanted: 'inline' }, checkpointer: saver(), ...over,
    }
  }
  const run = async (body: Partial<GeniusExecuteBody> & { request: string }, r = repo, userId = owner, over: Partial<ExecuteDeps> = {}, workspaceId = ws) => handleGeniusExecute(await deps(r, userId, over), { workspaceId, ...body })
  const moduleIds = async () => ((await repo.snapshot(ws)).modules ?? []).filter((m) => !m.deletedAt).map((m) => m.id).sort()
  const propose = async (request: string, ops: SchemaOp[], over: Partial<ExecuteDeps> = {}, discussOnly = false) => { script = () => ops; return run({ request, ...(discussOnly ? { discussOnly } : {}) }, repo, owner, over) }

  beforeAll(async () => {
    db = await createTestDb()
    owner = await db.addUser('owner@example.com')
    other = await db.addUser('other@example.com')
    repo = new CrmRepository(rpcClient(db, { user: owner }))
    otherRepo = new CrmRepository(rpcClient(db, { user: other }))
    await repo.ensurePersonalWorkspace(ws, 'HITL')
    await otherRepo.ensurePersonalWorkspace('ws_other', 'Other')
    grants = { store: new RunStore(rpcClient(db, 'service_role')), repoFor: (u) => new CrmRepository(rpcClient(db, { user: u })) }
  }, 120_000)
  afterAll(async () => db?.close())
  beforeEach(() => { proposals = 0; resetLimits() })

  it('pauses at approval: nothing is changed, and the checkpoint and payload are in the database', async () => {
    const r = await propose('Create a Notes module', [mod('notes')])
    expect(r.lifecycle).toBe('awaiting_approval')
    expect(r.threadId).toBeTruthy()
    expect(r.approval).toMatchObject({ planVersion: 1, planHash: r.planHash, risk: expect.any(String), modules: { created: ['notes'], touched: [] }, fields: ['notes.name'], permissions: ['schema.manage'] })
    expect(r.approval!.operations).toEqual([expect.objectContaining({ id: 'notes', op: 'module.create' })])
    expect(JSON.stringify(r.approval)).not.toMatch(/secret|token/i)
    expect(await moduleIds()).not.toContain('notes')
    const rows = await db.q<{ n: number }>(`select count(*)::int as n from public.genius_checkpoints where thread_id = '${ws}:${r.threadId}'`)
    expect(rows[0].n).toBeGreaterThan(2)
  })

  it('approve in a restarted process resumes the same thread, applies exactly the approved plan, and does not plan again', async () => {
    const p = await propose('Create a Tasks module', [mod('tasks')])
    expect(proposals).toBe(1)
    expect(await moduleIds()).not.toContain('tasks')
    const done = await run({ request: 'Create a Tasks module', threadId: p.threadId, planHash: p.planHash, approved: true })
    expect(done.lifecycle).toBe('applied')
    expect(done.ok).toBe(true)
    expect(await moduleIds()).toContain('tasks')
    expect(proposals).toBe(1) // the graph resumed; the model was not asked again
  })

  it('a second approval of the same thread is refused and changes nothing again; two at once do not both run', async () => {
    const p = await propose('Create a Leads module', [mod('leads')])
    const body = { request: 'Create a Leads module', threadId: p.threadId, planHash: p.planHash, approved: true }
    const results = await Promise.allSettled([run(body), run(body)])
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((x) => x.status === 'rejected') as PromiseRejectedResult
    expect(['approval_in_progress', 'approval_already_used']).toContain((rejected.reason as { code: string }).code)
    await expect(run(body)).rejects.toMatchObject({ code: 'approval_already_used', status: 409 })
    expect((await moduleIds()).filter((m) => m === 'leads')).toHaveLength(1)
    const runs = await db.q<{ n: number }>("select count(*)::int as n from public.execution_runs where workspace_id = 'ws_hitl'")
    expect(runs[0].n).toBeGreaterThan(0)
  })

  it('reject ends the run safely, and the plan cannot be approved afterwards', async () => {
    const p = await propose('Create a Drafts module', [mod('drafts')])
    const r = await run({ request: 'x', threadId: p.threadId, planHash: p.planHash, decision: 'reject' })
    expect(r.lifecycle).toBe('cancelled')
    expect(r.response).toMatch(/Rejected/)
    await expect(run({ request: 'x', threadId: p.threadId, planHash: p.planHash, approved: true })).rejects.toMatchObject({ code: 'approval_already_used' })
    expect(await moduleIds()).not.toContain('drafts')
    const c = await propose('Create a Cancelme module', [mod('cancelme')])
    expect((await run({ request: 'x', threadId: c.threadId, planHash: c.planHash, decision: 'cancel' })).response).toMatch(/Cancelled/)
  })

  it('edit and resubmit makes a NEW plan version that needs its own approval; the old approval does not carry over', async () => {
    const v1 = await propose('Create a Orders module', [mod('orders')])
    const v2 = await run({ request: 'x', threadId: v1.threadId, planHash: v1.planHash, decision: 'edit', ops: [mod('orders'), addField('orders', 'total')] })
    expect(v2.lifecycle).toBe('awaiting_approval')
    expect(v2.approval!.planVersion).toBe(2)
    expect(v2.planHash).not.toBe(v1.planHash)
    expect(await moduleIds()).not.toContain('orders') // an edit is not an approval
    await expect(run({ request: 'x', threadId: v1.threadId, planHash: v1.planHash, approved: true })).rejects.toMatchObject({ code: 'plan_changed' })
    const done = await run({ request: 'x', threadId: v1.threadId, planHash: v2.planHash, approved: true })
    expect(done.lifecycle).toBe('applied')
    const orders = ((await repo.snapshot(ws)).modules ?? []).find((m) => m.id === 'orders')!
    expect(orders.fields.map((x) => (x as { id: string }).id)).toContain('total')
    // an edit that refers to a module that does not exist is refused before it becomes a plan
    const bad = await propose('Create a Edited module', [mod('edited')])
    await expect(run({ request: 'x', threadId: bad.threadId, planHash: bad.planHash, decision: 'edit', ops: [addField('nowhere', 'x')] })).rejects.toMatchObject({ code: expect.stringMatching(/plan_invalid|proposal/) })
  })

  it('a changed plan hash is refused', async () => {
    const p = await propose('Create a Hashed module', [mod('hashed')])
    await expect(run({ request: 'x', threadId: p.threadId, planHash: 'a'.repeat(64), approved: true })).rejects.toMatchObject({ code: 'plan_changed', status: 409 })
    await expect(run({ request: 'x', threadId: p.threadId, approved: true })).rejects.toMatchObject({ code: 'plan_changed' })
    expect(await moduleIds()).not.toContain('hashed')
  })

  it('only the person who asked can decide, and another workspace cannot reach the thread', async () => {
    const p = await propose('Create a Private module', [mod('private')])
    await run({ request: 'x', threadId: p.threadId, planHash: p.planHash, approved: true }, otherRepo, other).then(() => { throw new Error('should not be accepted') }, (e) => expect(['forbidden', 'workspace_not_found', 'approval_not_found']).toContain(e.code))
    await expect(run({ request: 'x', threadId: p.threadId, planHash: p.planHash, approved: true }, otherRepo, other, {}, 'ws_other')).rejects.toMatchObject({ code: 'approval_not_found' })
    expect(await moduleIds()).not.toContain('private')
    expect((await run({ request: 'x', threadId: p.threadId, planHash: p.planHash, approved: true })).lifecycle).toBe('applied')
  })

  it('an approval expires', async () => {
    const p = await propose('Create an Expiring module', [mod('expiring')], { approvalTtlMs: 600 })
    await new Promise((r) => setTimeout(r, 900))
    await expect(run({ request: 'x', threadId: p.threadId, planHash: p.planHash, approved: true })).rejects.toMatchObject({ code: 'approval_expired', status: 410 })
    expect(await moduleIds()).not.toContain('expiring')
  })

  it('fails closed when durable storage is unavailable: no approval is faked in memory', async () => {
    const down = new RpcCheckpointSaver({ rpc: async () => ({ data: null, error: { message: 'down' } }) } as never)
    script = () => [mod('ghost')]
    await expect(run({ request: 'Create a Ghost module' }, repo, owner, { checkpointer: down })).rejects.toMatchObject({ code: 'approval_store_unavailable', status: 503 })
    expect(await moduleIds()).not.toContain('ghost')
  })

  it('Discuss Only never reaches approval or execution', async () => {
    const r = await propose('Create a Quiet module', [mod('quiet')], {}, true)
    expect(r.lifecycle).not.toBe('awaiting_approval')
    expect(r.approval).toBeUndefined()
    expect(await moduleIds()).not.toContain('quiet')
  })

  it('questions and read-only requests do not raise an approval', async () => {
    const r = await run({ request: 'What can you do?' })
    expect(r.approval).toBeUndefined()
    expect(r.lifecycle).not.toBe('awaiting_approval')
  })

  it('several pending approvals stay separate', async () => {
    const a = await propose('Create a Alpha module', [mod('alpha')])
    const b = await propose('Create a Beta module', [mod('beta')])
    expect(a.threadId).not.toBe(b.threadId)
    await expect(run({ request: 'x', threadId: a.threadId, planHash: b.planHash, approved: true })).rejects.toMatchObject({ code: 'plan_changed' })
    expect((await run({ request: 'x', threadId: a.threadId, planHash: a.planHash, approved: true })).lifecycle).toBe('applied')
    expect(await moduleIds()).toEqual(expect.arrayContaining(['alpha']))
    expect(await moduleIds()).not.toContain('beta') // B is still waiting
    expect((await run({ request: 'x', threadId: b.threadId, planHash: b.planHash, approved: true })).lifecycle).toBe('applied')
  })

  it('a plan whose modules changed after it was made is not run', async () => {
    const base = await propose('Create a Base module', [mod('base')])
    await run({ request: 'x', threadId: base.threadId, planHash: base.planHash, approved: true })
    const first = await propose('Add a Phone field to Base', [addField('base', 'phone')])
    const second = await propose('Add a City field to Base', [addField('base', 'city')])
    expect((await run({ request: 'x', threadId: second.threadId, planHash: second.planHash, approved: true })).lifecycle).toBe('applied')
    const stale = await run({ request: 'x', threadId: first.threadId, planHash: first.planHash, approved: true })
    expect(stale.lifecycle).toBe('blocked')
    expect(stale.response).toMatch(/changed after this plan was made/)
    const fields = ((await repo.snapshot(ws)).modules ?? []).find((m) => m.id === 'base')!.fields.map((x) => (x as { id: string }).id)
    expect(fields).toContain('city')
    expect(fields).not.toContain('phone')
  })

  describe('a correction proposed after a failed run goes through the same approval', () => {
    const rec = (email: string): SchemaOp => ({ id: 'seed_people', op: 'records.create', moduleId: 'people', records: [{ id: 'p1', values: { name: 'Ada', email } }] }) as SchemaOp
    const people = (): SchemaOp => ({ id: 'people', op: 'module.create', module: { id: 'people', name: 'People', fields: [f('name', 'Name', 'shortText'), f('email', 'Email', 'email')] } }) as SchemaOp
    const rows = async () => (await db.q<{ n: number }>("select count(*)::int as n from public.crm_records where id = 'p1' and deleted_at is null"))[0].n

    it('the failed run offers a correction as a pending approval; it cannot be applied by hash alone, and nothing runs before it is approved', async () => {
      const base = await propose('Create a People module', [people()])
      await run({ request: 'x', threadId: base.threadId, planHash: base.planHash, approved: true })
      script = (fix) => [rec(fix ? 'ada@example.com' : 'not-an-email')]
      const plan = await run({ request: 'Add the following records to people: Ada' })
      expect(plan.lifecycle).toBe('awaiting_approval')
      const failed = await run({ request: 'x', threadId: plan.threadId, planHash: plan.planHash, approved: true })
      expect(failed.lifecycle).toBe('failed')
      expect(failed.repair).toBeTruthy()
      expect(failed.repair!.threadId).toBeTruthy()
      expect(failed.repair!.approval).toMatchObject({ planVersion: 1, planHash: failed.repair!.planHash })
      expect(await rows()).toBe(0) // the correction has not run

      // the older route (operations + hash + approved, no thread) is closed
      await expect(run({ request: 'x', ops: failed.repair!.ops as SchemaOp[], planHash: failed.repair!.planHash, approved: true })).rejects.toMatchObject({ code: 'approval_required', status: 409 })
      expect(await rows()).toBe(0)
      // another person, another hash and the wrong thread cannot approve it either
      await expect(run({ request: 'x', threadId: failed.repair!.threadId, planHash: failed.repair!.planHash, approved: true }, otherRepo, other)).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|approval_not_found|workspace_not_found/) })
      await expect(run({ request: 'x', threadId: failed.repair!.threadId, planHash: 'b'.repeat(64), approved: true })).rejects.toMatchObject({ code: 'plan_changed' })
      expect(await rows()).toBe(0)

      const fixed = await run({ request: 'x', threadId: failed.repair!.threadId, planHash: failed.repair!.planHash, approved: true })
      expect(fixed.lifecycle).toBe('applied')
      expect(await rows()).toBe(1)
      // once decided it cannot be applied again
      await expect(run({ request: 'x', threadId: failed.repair!.threadId, planHash: failed.repair!.planHash, approved: true })).rejects.toMatchObject({ code: 'approval_already_used' })
      expect(await rows()).toBe(1)
    })

    it('a correction can be rejected, and then never runs', async () => {
      script = (fix) => [{ ...rec(fix ? 'grace@example.com' : 'bad'), id: 'seed_people2', records: [{ id: 'p2', values: { name: 'Grace', email: fix ? 'grace@example.com' : 'bad' } }] } as SchemaOp]
      const plan = await run({ request: 'Add the following records to people: Grace' })
      const failed = await run({ request: 'x', threadId: plan.threadId, planHash: plan.planHash, approved: true })
      expect(failed.repair?.threadId).toBeTruthy()
      const r = await run({ request: 'x', threadId: failed.repair!.threadId, planHash: failed.repair!.planHash, decision: 'reject' })
      expect(r.lifecycle).toBe('cancelled')
      expect((await db.q<{ n: number }>("select count(*)::int as n from public.crm_records where id = 'p2' and deleted_at is null"))[0].n).toBe(0)
    })

    it('approving by hash alone is closed for ordinary plans too', async () => {
      await expect(run({ request: 'Create a Sneaky module', ops: [mod('sneaky')], planHash: 'c'.repeat(64), approved: true })).rejects.toMatchObject({ code: 'approval_required' })
      expect(await moduleIds()).not.toContain('sneaky')
    })
  })
})
