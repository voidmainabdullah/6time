import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { resetLimits } from '#/genius/limits'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore, type GrantDeps } from '#/server/execution/grants'
import { handleGeniusExecute, type ExecuteDeps, type GeniusExecuteBody } from '#/server/genius/execute'
import { proposeOps, type ProposeModel } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { createTestDb, rpcClient, type TestDb } from './harness'

/** ASK -> PLAN -> APPROVE -> BUILD -> VERIFY on a real Postgres (PGlite). The model is scripted: this proves the flow, not a live model's designs. */
const f = (id: string, label: string, type = 'shortText', x: object = {}) => ({ id, label, type, ...x })
const members = { id: 'm_members', op: 'module.create', module: { id: 'members', name: 'Members', fields: [f('name', 'Name'), f('phone', 'Phone', 'phone'), f('status', 'Status', 'dropdown', { options: [{ id: 'trial', label: 'Trial' }, { id: 'active', label: 'Active' }] })] } } as unknown as SchemaOp
const form = { id: 'f_member', op: 'form.create', form: { id: 'member_form', moduleId: 'members', name: 'New member', fieldIds: ['name', 'phone'] } } as unknown as SchemaOp
const GYM = 'Build a CRM for my gym'

describe('the builder asks, plans, waits, builds and verifies (Postgres)', () => {
  let db: TestDb, repo: CrmRepository, grants: GrantDeps, owner = ''
  let calls: string[] = []
  let script: (prompt: string) => SchemaOp[] = () => []
  const model: ProposeModel = async (m) => { const p = m.map((x) => x.content).join('\n'); calls.push(p); return { content: JSON.stringify(script(p)) } }
  const run = async (ws: string, body: Partial<GeniusExecuteBody> & { request: string }, over: Partial<ExecuteDeps> = {}) => {
    const snap = (await repo.snapshot(ws)) as unknown as { modules?: { id: string; name: string; fields: never[] }[] }
    const shape = { modules: (snap.modules ?? []).map((m) => ({ id: m.id, name: m.name, fields: m.fields })) }
    return handleGeniusExecute({
      repo, userId: owner, grants, secret: 'test-signing-secret-0123456789abcdef-xyz', hasModules: shape.modules.length > 0, knownNames: shape.modules.map((m) => m.name), answer: async () => 'read',
      propose: (request, history) => proposeOps({ request, history, shape, model }), proposeScoped: (a) => proposeOps({ ...a, model }),
      runtime: { wanted: 'inline' }, checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')), ...over,
    }, { workspaceId: ws, ...body })
  }
  const mods = async (ws: string) => ((await repo.snapshot(ws)).modules ?? []).filter((m) => !m.deletedAt)
  const approve = (ws: string, p: { threadId?: string; planHash?: string }) => run(ws, { request: GYM, threadId: p.threadId, planHash: p.planHash, approved: true })

  beforeAll(async () => {
    db = await createTestDb()
    grants = { store: new RunStore(rpcClient(db, 'service_role')), repoFor: (u) => new CrmRepository(rpcClient(db, { user: u })) }
  }, 120_000)
  afterAll(async () => db?.close())
  let n = 0
  // every test has its own person and workspace (ws_b1, ws_b2...)
  beforeEach(async () => { calls = []; resetLimits(); n++; owner = await db.addUser(`owner${n}@example.com`); repo = new CrmRepository(rpcClient(db, { user: owner })); await repo.ensurePersonalWorkspace(`ws_b${n}`, `B${n}`) })

  it('asks first (no model call, nothing planned), then plans with the answers, and builds only after approval', async () => {
    script = () => [members, form]
    const asked = await run('ws_b1', { request: GYM })
    expect(asked.lifecycle).toBe('needs_input')
    expect(asked.discovery!.questions.length).toBeGreaterThan(0)
    expect(asked.planHash).toBeUndefined(); expect(calls).toHaveLength(0)

    const plan = await run('ws_b1', { request: GYM, requirements: [{ id: 'tracks', answer: 'Members and visits' }], decideForMe: true })
    expect(plan.lifecycle).toBe('awaiting_approval')
    expect(calls[0]).toContain('Members and visits'); expect(calls[0]).toContain('SKILL crm-design')
    expect(plan.plan!.modules[0]).toMatchObject({ name: 'Members', isNew: true })
    expect(plan.plan!.assumptions.length).toBeGreaterThan(2)
    expect(await mods('ws_b1')).toHaveLength(0)

    const done = await approve('ws_b1', plan)
    expect(done.lifecycle).toBe('applied')
    expect(done.report!.counts).toEqual({ planned: 5, built: 5, missing: 0, failed: 0 })
    expect(done.report!.byKind).toMatchObject({ module: { built: 1 }, field: { built: 3 }, form: { built: 1 } })
    expect(done.response).toMatch(/5 of 5/)
  })

  it('a follow-up message makes a new version of the same plan with its own hash; only that version can be built', async () => {
    script = () => [members, form]
    const v1 = await run('ws_b2', { request: GYM, decideForMe: true })
    script = (p) => (/Leave out the phone/.test(p) ? [{ id: 'x', op: 'field.delete', moduleId: 'members', fieldId: 'phone' }, { id: 'y', op: 'field.add', moduleId: 'members', field: f('email', 'Email', 'email') }] as unknown as SchemaOp[] : [])
    const v2 = await run('ws_b2', { request: 'Leave out the phone and add an email', revise: { request: GYM, ops: v1.ops!, assumptions: v1.plan!.assumptions } })
    expect(v2.lifecycle).toBe('awaiting_approval'); expect(v2.planHash).not.toBe(v1.planHash)
    expect(v2.plan!.modules[0].fields.map((x) => x.label)).toEqual(['Name', 'Status', 'Email'])
    expect(v2.plan!.forms[0].fields).toEqual(['Name'])
    expect(v2.plan!.assumptions).toEqual(expect.arrayContaining(v1.plan!.assumptions))
    expect(await mods('ws_b2')).toHaveLength(0)
    await expect(run('ws_b2', { request: GYM, threadId: v2.threadId, planHash: v1.planHash, approved: true })).rejects.toMatchObject({ code: 'plan_changed' })
    expect((await approve('ws_b2', v2)).lifecycle).toBe('applied')
    expect((await mods('ws_b2'))[0].fields.map((x) => (x as { id: string }).id)).toEqual(['name', 'status', 'email'])
    // a message that changes nothing keeps the old plan
    script = () => []
    await expect(run('ws_b2', { request: 'hmm', revise: { request: GYM, ops: v1.ops! } })).rejects.toMatchObject({ code: 'no_plan' })
  })

  it('reports exactly what is missing or failed, with counts, and offers the repair as a new plan that needs its own approval', async () => {
    // a Members module without Phone already exists, so creating it again cannot add the planned field
    script = () => [members, form]
    await repo.upsertModule('ws_b3', { id: 'members', name: 'Members', fields: [{ ...f('name', 'Name'), name: 'name', width: 'full', order: 0 }] } as never, null)
    const plan = await run('ws_b3', { request: GYM, decideForMe: true })
    const failed = await approve('ws_b3', plan)
    expect(failed.lifecycle).toBe('failed')
    expect(failed.ok).toBe(false)
    const st = Object.fromEntries(failed.report!.items.map((i) => [`${i.kind}:${i.name}`, i.status]))
    expect(st['field:Members › Name']).toBe('built'); expect(st['field:Members › Phone']).toBe('missing'); expect(st['form:New member']).toBe('missing')
    expect(failed.response).toMatch(/missing/i)
    expect(failed.repair).toBeTruthy()
    expect(failed.repair!.plan).toBeTruthy()
    expect(JSON.stringify(failed.repair!.ops)).toContain('"field.add"')
    expect((await mods('ws_b3'))[0].fields).toHaveLength(1) // the repair has not run
    const fixed = await approve('ws_b3', failed.repair!)
    expect(fixed.lifecycle, fixed.response).toBe('applied'); expect(fixed.report!.counts.missing).toBe(0)
    expect((await mods('ws_b3'))[0].fields).toHaveLength(3)
  })

  it('a finished run is read back independently: something that vanished is reported missing, not applied', async () => {
    script = () => [members, form]
    const plan = await run('ws_b4', { request: GYM, decideForMe: true })
    const lying = new Proxy(repo, { get: (t, k) => (k === 'getObject' ? async () => { throw Object.assign(new Error('gone'), { status: 404 }) } : typeof (t as any)[k] === 'function' ? (t as any)[k].bind(t) : (t as any)[k]) })
    const r = await run('ws_b4', { request: GYM, threadId: plan.threadId, planHash: plan.planHash, approved: true }, { repo: lying })
    expect(r.ok).toBe(false); expect(r.lifecycle).not.toBe('applied')
    expect(r.report!.items.find((i) => i.kind === 'form')!.status).toBe('missing')
  })

  it('when the read-back itself cannot run, that is what it says: nothing is called confirmed, and nothing is called missing', async () => {
    script = () => [members, form]
    const plan = await run('ws_b5', { request: GYM, decideForMe: true })
    const down = new Proxy(repo, { get: (t, k) => (k === 'getObject' || k === 'getModule' ? async () => { throw Object.assign(new Error('timeout'), { status: 503 }) } : typeof (t as any)[k] === 'function' ? (t as any)[k].bind(t) : (t as any)[k]) })
    const r = await run('ws_b5', { request: GYM, threadId: plan.threadId, planHash: plan.planHash, approved: true }, { repo: down })
    expect(r.unverified).toBe(true); expect(r.report).toBeUndefined()
    expect(r.response).toMatch(/could not (be )?(check|read)/i); expect(r.response).not.toMatch(/confirmed each/i)
    expect(r.presentation).toMatchObject({ verified: false })
  })

  it('a changed plan restates its choices and limits, and says what the change asked for that is not possible', async () => {
    const fee = (currency: string) => f('fee', 'Fee', 'currency', { currency })
    const paid = { ...members, module: { ...(members as any).module, fields: [...(members as any).module.fields, fee('USD')] } } as unknown as SchemaOp
    script = () => [paid, form]
    const v1 = await run('ws_b6', { request: GYM, decideForMe: true })
    expect(v1.plan!.confirmed.join()).toMatch(/Business: .*gym/i); expect(v1.plan!.assumptions.join()).toMatch(/USD/)
    const base = { request: GYM, ops: v1.ops!, assumptions: v1.plan!.assumptions, confirmed: v1.plan!.confirmed, limitations: ['A planner limit'] }
    script = () => [{ id: 'c', op: 'field.update', moduleId: 'members', fieldId: 'fee', patch: { currency: 'PKR' } }] as unknown as SchemaOp[]
    const v2 = await run('ws_b6', { request: 'Use PKR, and send a WhatsApp when someone joins', revise: base })
    expect(v2.plan!.assumptions.join()).not.toMatch(/USD/); expect(v2.plan!.confirmed).toContain('Currency: PKR (changed)')
    expect(v2.plan!.limitations).toContain('A planner limit'); expect(v2.plan!.limitations.join()).toMatch(/WhatsApp/)
    // only the impossible part was asked: the reason is given instead of "I could not tell what to change"
    script = () => []
    await expect(run('ws_b6', { request: 'also send a WhatsApp to every member', revise: base })).rejects.toThrow(/WhatsApp/)
  })
})
