import { describe, expect, it } from 'vitest'
import { runChain } from '#/genius/agent/patterns'
import { planCore, type CoreDeps } from '#/genius/core/core'
import { decompose } from '#/genius/core/decompose'
import { evaluatePlan, profileRequest, selectStrategy, verifyRoute } from '#/genius/core/strategy'
import { checkOps, type WorkspaceShape } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'

const pick = (r: string, o: { hasModules?: boolean; discussOnly?: boolean } = {}) => { const p = profileRequest(r, decompose(r), { hasModules: true, ...o }); return { ...selectStrategy(p), p } }
const f = (id: string, label: string, type = 'shortText') => ({ id, label, type })
const mod = (id: string): SchemaOp => ({ id, op: 'module.create', module: { id, name: id, fields: [f('name', 'Name'), f('status', 'Status'), f('stage', 'Stage')] } }) as SchemaOp
const wf = (id: string, moduleId: string, name = id): SchemaOp => ({ id, op: 'workflow.create', workflow: { id, moduleId, name, trigger: { type: 'record_created' }, actions: [] } }) as SchemaOp
const flow = (id: string): SchemaOp => ({ id, op: 'dataflow.create', flow: { id, name: id, source: { objectId: 'accounts', fieldId: 'status' }, target: { objectId: 'deals', fieldId: 'stage' }, value: { kind: 'copy' } } }) as SchemaOp
const shape = (): WorkspaceShape => ({ modules: [] })

describe('strategy selection: the simplest thing that works, in any language', () => {
  const conversation = [
    'How can I create an automation?', "Let's discuss an automation for emails", 'مجھے بتاؤ کہ آٹومیشن کیسے بناتے ہیں',
    'automation kaise banate hain?', 'kya hum email automation ke baare mein baat kar sakte hain?', 'what do you think about my sales process?',
  ]
  it.each(conversation)('a question or discussion is one reply with no agents: %s', (r) => {
    const c = pick(r)
    expect(c.strategy).toBe('conversation')
    expect(c.p.conversational).toBe(true)
  })
  it.each(['Add a Phone field to Students', 'Create an Accounts module'])('one specialist job is one agent on a fixed workflow: %s', (r) => {
    expect(pick(r)).toMatchObject({ strategy: 'single_agent', mode: 'workflow' })
  })
  it('a request the plain reading cannot place goes to the dynamic path (Roman Urdu, Hinglish, vague)', () => {
    for (const r of ['Students mein Phone field add kar do', 'Students ke liye Phone field add karo', 'Make it better', 'Set up something for my gym']) {
      const c = pick(r)
      expect(c.p.confidence, r).toBe('low')
      expect(c.mode, r).toBe('agent')
    }
  })
  it('jobs that build on each other run in order, in English and Roman Urdu', () => {
    for (const r of ['Create Accounts and Deals modules linked together. Keep the account status in sync with its deal stage with a data flow. Add an automation that reminds owners of stale deals.', 'Accounts aur Deals modules banao, phir data flow se status sync rakho, phir automation bana do']) {
      const c = pick(r)
      expect(c.strategy, r).toBe('sequential')
      expect(c.p.dependencies, r).toBeGreaterThan(0)
    }
  })
  it('independent read-only jobs run in parallel; one read-only job is one agent', () => {
    expect(pick('Show me analytics on deals by stage and also give me a report of open accounts')).toMatchObject({ strategy: 'parallel' })
    expect(pick('deals ki analytics dikhao, phir accounts ki report bhi do')).toMatchObject({ strategy: 'parallel' })
    expect(pick('Show me analytics on deals by stage')).toMatchObject({ strategy: 'single_agent' })
  })
  it('a large, risky, many-domain build is organised as a hierarchy', () => {
    const c = pick('Create Leads, Contacts, Companies and Deals modules with a pipeline, a dashboard, two automations, a data flow, a form, and then verify everything and give me a report')
    expect(c.strategy).toBe('hierarchical')
    expect(c.mode).toBe('hybrid')
  })
})

describe('prompt chaining: each stage is validated before the next one runs', () => {
  it('passes validated output along and records every stage', async () => {
    const r = await runChain(2, [{ name: 'double', run: (x: number) => x * 2, validate: (o: number) => (o > 0 ? [] : ['not positive']) }, { name: 'inc', run: (x: number) => x + 1 }])
    expect(r).toMatchObject({ ok: true, output: 5 })
    expect(r.trail.map((t) => [t.stage, t.ok])).toEqual([['double', true], ['inc', true]])
  })
  it('stops at the first stage whose output is invalid, after its bounded retries, and never runs the later ones', async () => {
    let tries = 0, later = 0
    const r = await runChain(1, [{ name: 'bad', retries: 2, run: () => { tries++; return -1 }, validate: (o: number) => (o > 0 ? [] : ['not positive']) }, { name: 'later', run: () => { later++ } }])
    expect(r).toMatchObject({ ok: false, failedAt: 'bad' })
    expect(tries).toBe(3); expect(later).toBe(0)
    expect(r.trail[0]).toMatchObject({ attempts: 3, problems: ['not positive'] })
  })
})

describe('Genius Core uses the decision', () => {
  const base = (over: Partial<CoreDeps> = {}): CoreDeps => ({ permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape: shape(), propose: async () => [], ...over })

  it('repairs an empty proposal once for an exact change; never fabricates an operation when the repair stays empty',async()=>{
    let calls=0
    const propose=async()=>{calls++;return calls===1?[]:[mod('accounts')]}
    const p=await planCore('Create an Accounts module',base({changeRequested:true,propose}),checkOps)
    expect(p.ops.map(o=>o.id)).toContain('accounts')
    expect(calls).toBe(2)
    calls=0
    const n=await planCore('Create an Accounts module',base({changeRequested:true,propose:async()=>{calls++;return []}}),checkOps)
    expect(n.ops).toEqual([])
    // The coverage-specific repair may also run, but it is bounded.
    expect(calls).toBeLessThanOrEqual(3)
  })
  it('a conversation costs no model call and plans nothing', async () => {
    let calls = 0
    const p = await planCore('How can I create an automation?', base({ propose: async () => { calls++; return [mod('x')] } }), checkOps)
    expect(p.strategy).toBe('conversation')
    expect(p.ops).toEqual([]); expect(calls).toBe(0)
    expect(p.stats).toMatchObject({ proposals: 0, routerCalls: 0 })
  })
  it('the router model is asked only when the plain reading is unsure, and its answer is verified by code', async () => {
    let routed = 0
    const route = async () => { routed++; return [{ agent: 'struct', instruction: 'add a Phone field to Students' }, { agent: 'not_a_real_agent' }] as never }
    // confident request: the router is never asked
    await planCore('Create an Accounts module', base({ route, propose: async () => [mod('accounts')] }), checkOps)
    expect(routed).toBe(0)
    // unsure request: asked once; the invented specialist is dropped
    const deps = base({ route, permissions: ['schema.manage'], propose: async (a) => (a.scope ? [] : [mod('students')]) })
    const p = await planCore('Students mein Phone field add kar do', deps, checkOps)
    expect(routed).toBe(1)
    expect(p.stats!.routerCalls).toBe(1)
    expect(p.decision!.chain.map((c) => c.stage)).toEqual(['profile', 'route', 'select'])
    expect(p.tasks.map((t) => t.agent)).toEqual(['struct'])
    expect(verifyRoute('x', [{ agent: 'struct' }], [])).toBeUndefined() // no permission: nothing usable
  })
  it('a failing router never blocks planning', async () => {
    const p = await planCore('Make it better', base({ route: async () => { throw new Error('down') }, propose: async () => [mod('x')] }), checkOps)
    expect(p.ops.map((o) => o.id)).toEqual(['x'])
  })
  it('Discuss Only refuses to plan and never asks the router', async () => {
    let routed = 0
    await expect(planCore('Create an Accounts module. Add an automation that reminds owners.', base({ discussOnly: true, route: async () => { routed++; return [] } }), checkOps)).rejects.toMatchObject({ code: 'discuss_only' })
    expect(routed).toBe(0)
  })
})

describe('independent jobs are planned at the same time; dependent ones wait', () => {
  it('one dependency layer is asked in parallel and merged in order; layers stay sequential', async () => {
    const log: string[] = []
    let active = 0, peak = 0
    const d: CoreDeps = {
      permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape: shape(),
      propose: async (a) => {
        const agent = a.scope?.agent ?? 'whole'
        log.push(`start ${agent} sees:${a.shape.modules.map((m) => m.id).join(',')}`)
        active++; peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 15))
        active--
        return agent === 'Schema agent' ? [mod('accounts'), mod('deals')] : agent === 'Automation agent' ? [wf('w1', 'accounts')] : agent === 'Data Flow agent' ? [flow('f1')] : []
      },
    }
    const p = await planCore('Create Accounts and Deals modules. Keep the account status in sync with its deal stage with a data flow. Add an automation that reminds owners of stale deals.', d, checkOps)
    expect(peak).toBe(2) // data flow and automation overlapped
    expect(p.stats!.parallelLayers).toBe(1)
    expect(log[0]).toBe('start Schema agent sees:') // the first layer ran alone
    expect(log.slice(1).every((l) => l.includes('sees:accounts,deals'))).toBe(true) // the second layer saw the first layer's modules
    expect(p.ops.map((o) => o.id)).toEqual(['accounts', 'deals', 'f1', 'w1'])
    expect(p.issues).toEqual([])
  })
  it('two specialists proposing the same thing are detected: one is kept, the conflict is reported', async () => {
    const d: CoreDeps = {
      permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape: shape(),
      propose: async (a) => (a.scope?.agent === 'Schema agent' ? [mod('accounts')] : a.scope?.agent === 'Automation agent' ? [wf('w_a', 'accounts', 'Reminder')] : a.scope?.agent === 'Data agent' ? [wf('w_b', 'accounts', 'reminder')] : []),
    }
    const p = await planCore('Create an Accounts module. Add an automation that reminds owners. Add the following records to accounts: Acme and Globex.', d, checkOps)
    // the data agent returned a workflow named like the automation agent's (a specialist reaching into another's job): one copy is kept
    expect(p.stats!.conflicts).toEqual([expect.stringContaining('Data agent proposed w_b, which Automation agent already proposed')])
    expect(p.ops.filter((o) => o.op === 'workflow.create').map((o) => o.id)).toEqual(['w_a'])
    expect(p.issues).toEqual([])
  })
})

describe('the evaluator checks the plan against the request', () => {
  const tasks = decompose('Create an Accounts module. Add an automation that reminds owners.')
  it('returns passed and failed criteria, what is missing and who must correct it', () => {
    const e = evaluatePlan(tasks, [], [], { schema: [{ id: 'accounts', op: 'module.create' }] })
    expect(e.ok).toBe(false)
    expect(e.passed.map((c) => c.id)).toEqual(expect.arrayContaining(['covers_schema', 'plan_is_consistent']))
    expect(e.failed).toEqual([expect.objectContaining({ id: 'covers_automation', severity: 'high', agent: 'automation', correction: expect.stringContaining('returned no operations') })])
    expect(e.missing).toEqual(['workflow.create / workflow.enable'])
  })
  it('does not ask again for a specialist that was refused or failed (that gap is already reported)', () => {
    expect(evaluatePlan(tasks, [], [], { schema: [{ id: 'a', op: 'module.create' }] }, false, new Set(['automation'])).ok).toBe(true)
  })
  it('an agent that returns nothing for a requested part is asked once more, boundedly, and a second miss is reported not looped', async () => {
    let automationAsks = 0
    const d: CoreDeps = {
      permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape: shape(),
      propose: async (a) => { if (a.scope?.agent === 'Automation agent') { automationAsks++; return a.scope.fix ? [wf('w', 'accounts')] : [] } return a.scope?.agent === 'Schema agent' ? [mod('accounts')] : [] },
    }
    const fixed = await planCore('Create an Accounts module. Add an automation that reminds owners.', d, checkOps)
    expect(automationAsks).toBe(2)
    expect(fixed.revisions).toBe(1)
    expect(fixed.ops.map((o) => o.id)).toEqual(['accounts', 'w'])
    expect(fixed.evaluation!.ok).toBe(true)
    automationAsks = 0
    const stubborn = await planCore('Create an Accounts module. Add an automation that reminds owners.', { ...d, propose: async (a) => (a.scope?.agent === 'Automation agent' ? (automationAsks++, []) : a.scope?.agent === 'Schema agent' ? [mod('accounts')] : []) }, checkOps, { repairRounds: 2 })
    expect(automationAsks).toBe(3) // first answer + two bounded corrections
    expect(stubborn.evaluation!.ok).toBe(false)
    expect(stubborn.evaluation!.missing).toEqual(['workflow.create / workflow.enable'])
    expect(stubborn.revisions).toBe(2)
  })
})

describe('hierarchical work goes core -> manager -> specialist', () => {
  it('records the manager each specialist reported to, and the depth limit still holds', async () => {
    const { MemorySaver } = await import('@langchain/langgraph')
    const saver = new MemorySaver()
    const d: CoreDeps = { permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape: shape(), propose: async (a) => (a.scope?.agent === 'Schema agent' ? [mod('accounts'), mod('deals')] : a.scope?.agent === 'Automation agent' ? [wf('w1', 'accounts')] : a.scope?.agent === 'Data Flow agent' ? [flow('f1')] : []) }
    const p = await planCore('Create Leads, Contacts, Companies and Deals modules with a pipeline, a dashboard, two automations, a data flow, a form, and then verify everything and give me a report', d, checkOps, { checkpointer: saver, threadId: 'h1' })
    expect(p.strategy).toBe('hierarchical')
    const st = (await saver.getTuple({ configurable: { thread_id: 'h1' } }))!.checkpoint.channel_values as { trail: string[] }
    expect(st.trail.some((x) => x.startsWith('builder_manager>schema:'))).toBe(true)
    expect(st.trail.some((x) => x.startsWith('automation_manager>'))).toBe(true)
  })
})

describe('a change the model recognised must reach planning', () => {
  it('"When a lead is qualified, set the linked contact\'s stage" is read as a question by the rule-based gate; once the graph routed it to planning, the planner plans it', async () => {
    const r = "When a Lead's status changes to Qualified, set the linked Contact's lifecycle stage to Sales Qualified."
    const d: CoreDeps = { permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape: shape(), propose: async () => [mod('x')] }
    expect((await planCore(r, d, checkOps)).strategy).toBe('conversation') // the words alone
    const p = await planCore(r, { ...d, changeRequested: true }, checkOps)
    expect(p.strategy).not.toBe('conversation')
    expect(p.ops.map((o) => o.id)).toEqual(['x'])
  })
})

describe('a vague request is a question, not a plan', () => {
  it('when the model finds no objective ("make it better"), nothing is proposed and the person is asked what they mean', async () => {
    let proposed = 0
    const d: CoreDeps = { permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape: shape(), changeRequested: true, route: async () => [], propose: async () => { proposed++; return [mod('invented')] } }
    const p = await planCore('Make it better', d, checkOps)
    expect(p.ops).toEqual([])
    expect(p.clarify).toMatch(/Which module, field or automation/)
    expect(proposed).toBe(0)
    expect(p.stats!.routerCalls).toBe(1)
  })
})
