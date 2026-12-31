import { beforeAll, describe, expect, it } from 'vitest'
import { planCore, type CoreDeps } from '#/genius/core/core'
import { ai, calls, installTracer, LIVE, record, setLabel, usageSince } from './harness'
import { checkOps, geminiProposeModel, geminiRouteModel, proposeOps, type WorkspaceShape } from '#/server/genius/propose'
import { geminiSemanticEvaluate } from '#/server/genius/semanticEval'

const f = (id: string, label: string, type = 'shortText', extra: Record<string, unknown> = {}) => ({ id, label, type, ...extra })
const opt = (...xs: string[]) => xs.map((x) => ({ id: x.toLowerCase().replace(/\W+/g, '_'), label: x }))
const SHAPE: WorkspaceShape = { modules: [
  { id: 'leads', name: 'Leads', fields: [f('name', 'Name'), f('email', 'Email', 'email'), f('status', 'Lead Status', 'dropdown', { options: opt('New', 'Contacted', 'Qualified', 'Lost') }), f('contact', 'Contact', 'relationship', { relation: { moduleId: 'contacts', cardinality: 'many-to-one' } })] },
  { id: 'contacts', name: 'Contacts', fields: [f('name', 'Name'), f('email', 'Email', 'email'), f('lifecycle', 'Lifecycle Stage', 'dropdown', { options: opt('Subscriber', 'Sales Qualified', 'Customer') }), f('company', 'Company', 'relationship', { relation: { moduleId: 'companies', cardinality: 'many-to-one' } })] },
  { id: 'companies', name: 'Companies', fields: [f('name', 'Name'), f('industry', 'Industry'), f('website', 'Website', 'website')] },
  { id: 'deals', name: 'Deals', fields: [f('title', 'Title'), f('amount', 'Amount', 'currency'), f('stage', 'Stage', 'dropdown', { options: opt('Open', 'Won', 'Lost') }), f('company', 'Company', 'relationship', { relation: { moduleId: 'companies', cardinality: 'many-to-one' } })] },
] } as never
const PERMS = ['schema.manage', 'workflows.manage', 'records.create', 'records.read']
const live = () => {
  const model = geminiProposeModel(ai())
  const deps = (over: Partial<CoreDeps> = {}): CoreDeps => ({ permissions: PERMS, shape: SHAPE, propose: (a) => proposeOps({ ...a, model }), route: geminiRouteModel(ai()), semanticEvaluate: geminiSemanticEvaluate(ai()), ...over })
  return deps
}

const STRATEGY_CASES: [string, string[], string][] = [
  ['How can I create an automation?', ['conversation'], 'question'],
  ['automation kaise banate hain?', ['conversation'], 'Roman Urdu question'],
  ['Add a Phone field to Leads', ['single_agent'], 'one specialist job'],
  ['Create a Sales Notes module. Add an automation that creates a task when a note is created.', ['sequential'], 'dependent jobs'],
  ['Create Leads and Deals modules linked together. Keep the lead status in sync with the deal stage with a data flow. Add an automation that notifies when a deal is won.', ['sequential', 'hierarchical', 'orchestrator_workers'], 'multi-domain'],
  ['Leads mein Source naam ka dropdown field add karo, phir Contacts ke liye ek form bana do', ['sequential', 'parallel', 'single_agent'], 'Hinglish compound'],
  ['Create a Renewals module with a Renewal Date field and a Renewal Status dropdown (Due, Renewed, Churned), then add a dashboard of renewals by status, a data flow that sets the Company Industry to "Customer" when a renewal is Renewed, and an automation that creates a follow-up task 30 days before the renewal date. Then verify everything and give me a report.', ['hierarchical', 'sequential', 'orchestrator_workers'], 'many domains'],
  ['Make it better', ['single_agent', 'conversation'], 'ambiguous request'],
  ['Create a CRM and add its forms and workflows.', ['sequential', 'single_agent', 'hierarchical'], 'multi-objective, no punctuation'],
  ['Leads analyze karo aur companies ke duplicate records find karo.', ['single_agent', 'parallel', 'conversation'], 'two read objectives (Roman Urdu)'],
]

describe.skipIf(!LIVE)('LIVE Gemini: strategy, decomposition, planning and semantic evaluation (no database)', () => {
  beforeAll(() => installTracer())
  it.each(STRATEGY_CASES)('%s', async (request, expected, note) => {
    setLabel(`core: ${request.slice(0, 40)}`)
    const n = calls.length
    const p = await planCore(request, live()(), checkOps).catch((e: Error) => ({ error: `${(e as { code?: string }).code ?? ''} ${e.message}`.trim() }) as never)
    const out = 'error' in (p as object) ? { error: (p as unknown as { error: string }).error } : {
      strategy: p.strategy, mode: p.decision?.mode, reason: p.decision?.reason, chain: p.decision?.chain.map((c) => `${c.stage}:${c.ok}`),
      tasks: p.tasks.map((t) => ({ agent: t.agent, instruction: t.instruction.slice(0, 80), dependsOn: t.dependsOn })), ops: p.ops.map((o) => `${o.op}:${o.id}`),
      evaluation: p.evaluation && { ok: p.evaluation.ok, failed: p.evaluation.failed.map((x) => x.text.slice(0, 100)), semantic: p.evaluation.semantic }, revisions: p.revisions, stats: p.stats,
    }
    record(`core/${request}`, { note, expected, ...out, usage: usageSince(n) })
    expect(expected).toContain((out as { strategy?: string }).strategy ?? 'error')
  }, 240_000)

  it('semantic evaluation: a Deal validation automation is judged by what it actually does', async () => {
    setLabel('core: deal validation workflow')
    const n = calls.length
    const request = 'Create an automation on Deals: when a deal is moved to Won and its Amount is empty, notify "Won deal needs an amount".'
    const p = await planCore(request, live()(), checkOps)
    const wf = p.ops.find((o) => o.op === 'workflow.create') as { workflow: Record<string, unknown> } | undefined
    record('core/deal-validation-workflow', { request, strategy: p.strategy, workflow: wf?.workflow, revisions: p.revisions, evaluation: p.evaluation, issues: p.issues, usage: usageSince(n) })
    expect(wf).toBeTruthy()
    expect(p.issues).toEqual([])
  }, 240_000)
})
