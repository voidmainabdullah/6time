import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RpcCheckpointSaver } from '#/genius/plan/checkpointer'
import { CrmRepository } from '#/server/crm/repository'
import { RunStore, type GrantDeps } from '#/server/execution/grants'
import { capabilityAgents } from '#/server/genius/capabilityAgents'
import { handleGeniusExecute, type ExecuteDeps, type ExecuteResponse } from '#/server/genius/execute'
import { geminiIntentModel } from '#/server/genius/intent'
import { geminiProposeModel, geminiRouteModel, proposeOps } from '#/server/genius/propose'
import { geminiSemanticEvaluate } from '#/server/genius/semanticEval'
import { DataFlowService } from '#/server/dataflow/service'
import { createTestDb, rpcClient, type TestDb } from '../sql/harness'
import { ai, calls, installTracer, LIVE, record, setLabel, usageSince } from './harness'

/**
 * LIVE: the real Gemini model builds a CRM in an isolated, throw-away workspace (an in-process Postgres with real migrations, real
 * permissions, the real approval graph and the real execution layer). Every change waits at Review & Apply; the test then plays the
 * person pressing Approve through the same endpoint the UI uses, and reads the result back from the database independently.
 */
type Json = Record<string, any>
const ws = 'ws_live_crm'
const SECRET = 'test-signing-secret-0123456789abcdef-xyz'

describe.skipIf(!LIVE)('LIVE Gemini: building a Sales CRM end to end (isolated workspace)', () => {
  let db: TestDb
  let owner = ''
  let repo: CrmRepository
  let grants: GrantDeps
  const steps: Json[] = []
  beforeAll(async () => {
    installTracer()
    db = await createTestDb()
    owner = await db.addUser('owner@example.com')
    repo = new CrmRepository(rpcClient(db, { user: owner }))
    await repo.ensurePersonalWorkspace(ws, 'Live CRM')
    grants = { store: new RunStore(rpcClient(db, 'service_role')), repoFor: (u) => new CrmRepository(rpcClient(db, { user: u })) }
  }, 120_000)
  afterAll(async () => { record('crm', steps); await db?.close() })

  const inspect = async () => {
    const snap = await repo.snapshot(ws)
    const mods = (snap.modules ?? []).filter((m) => !m.deletedAt).map((m) => ({ id: m.id, name: m.name, fields: (m.fields as Json[]).map((f) => ({ id: f.id, label: f.label, type: f.type, options: (f.options as Json[] | undefined)?.map((o) => `${o.id}=${o.label}`), links: f.relation?.moduleId })) }))
    const objects = (snap.objects ?? []).filter((o) => !o.deletedAt).map((o) => ({ kind: o.kind, id: o.id, name: (o as Json).name, doc: (o as Json).doc as Json }))
    const flows = await new DataFlowService(repo, ws).list().catch(() => [])
    return { mods, objects, flows }
  }
  type State = Awaited<ReturnType<typeof inspect>>
  const deps = async (): Promise<ExecuteDeps> => {
    const snap = await repo.snapshot(ws)
    const shape = { modules: (snap.modules ?? []).filter((m) => !m.deletedAt).map((m) => ({ id: m.id, name: m.name, fields: m.fields as never })) }
    const model = geminiProposeModel(ai())
    return {
      repo, userId: owner, grants, secret: SECRET, hasModules: shape.modules.length > 0, knownNames: shape.modules.map((m) => m.name), answer: async () => 'read',
      propose: (request, history) => proposeOps({ request, history, shape, model }),
      proposeScoped: (a) => proposeOps({ ...a, model }),
      capabilities: capabilityAgents({ repo, workspaceId: ws, answer: async () => ({ text: 'ok', steps: [] }) }),
      route: geminiRouteModel(ai()), intent: geminiIntentModel(ai()), semanticEvaluate: geminiSemanticEvaluate(ai()),
      runtime: { wanted: 'inline' }, checkpointer: new RpcCheckpointSaver(rpcClient(db, 'service_role')),
    }
  }

  async function step(id: string, request: string, check: (s: State, plan: ExecuteResponse) => Record<string, boolean>) {
    setLabel(`crm ${id}`)
    const n = calls.length
    const row: Json = { id, request }
    try {
      const before = await inspect()
      const plan = await handleGeniusExecute(await deps(), { workspaceId: ws, request, history: [] })
      row.detected = { route: plan.route, lifecycle: plan.lifecycle, strategy: plan.strategy ?? null, kind: plan.kind ?? null }
      row.agents = plan.agents?.map((a) => `${a.label}:${a.status}`)
      row.ops = plan.ops?.map((o) => `${o.op}:${o.id}`)
      row.approval = plan.approval && { risk: plan.approval.risk, planVersion: plan.approval.planVersion, modules: plan.approval.modules, fields: plan.approval.fields.slice(0, 30), relationships: plan.approval.relationships, workflows: plan.approval.workflows, dataFlows: plan.approval.dataFlows, outcome: plan.approval.expectedOutcome }
      row.response = plan.response.slice(0, 700)
      if (plan.lifecycle !== 'awaiting_approval' || !plan.threadId) { row.note = 'no approval was raised (nothing to change, or not understood as a change)'; row.checks = {} }
      else {
        const mid = await inspect()
        row.noMutationBeforeApproval = JSON.stringify(before.mods) === JSON.stringify(mid.mods) && before.objects.length === mid.objects.length
        const done = await handleGeniusExecute(await deps(), { workspaceId: ws, request, threadId: plan.threadId, planHash: plan.planHash, approved: true })
        row.outcome = { lifecycle: done.lifecycle, ok: done.ok, actions: done.actions.map((a) => `${a.id}:${a.status}${a.error ? `(${a.error.slice(0, 80)})` : ''}`), response: done.response.slice(0, 500), repair: done.repair ? { ops: (done.repair.ops as Json[]).map((o) => o.op + ':' + o.id), approvalThread: done.repair.threadId } : undefined }
        const after = await inspect()
        row.checks = check(after, plan)
        row.created = after.objects.filter((o) => !before.objects.some((b) => b.kind === o.kind && b.id === o.id)).map((o) => `${o.kind}:${o.id} ${JSON.stringify(o.doc).slice(0, 900)}`).concat(after.flows.filter((f: Json) => !before.flows.some((b: Json) => b.id === f.id)).map((f: Json) => `dataflow:${f.id} ${JSON.stringify({ source: f.source, target: f.target, path: f.path, trigger: f.trigger, conditions: f.conditions, value: f.value }).slice(0, 900)}`))
        row.state = { modules: after.mods.map((m) => `${m.name}(${m.fields.length})`), objects: after.objects.map((o) => `${o.kind}:${o.id}`), flows: after.flows.map((f: Json) => `${f.id}:${f.enabled ? 'on' : 'off'}`) }
      }
    } catch (e) { row.error = `${(e as { code?: string }).code ?? ''} ${(e as Error).message}`.trim().slice(0, 400) }
    row.usage = usageSince(n)
    steps.push(row)
    record('crm', steps)
    return row
  }
  const mod = (s: State, name: RegExp) => s.mods.find((m) => name.test(m.name))
  const fld = (m: ReturnType<typeof mod>, re: RegExp) => m?.fields.find((f) => re.test(f.label) || re.test(f.id))

  it('A–H', async () => {
    await step('A modules and fields', 'Create a Sales CRM with four modules. Leads: name, email, phone, source (dropdown: Web, Referral, Event), status (dropdown: New, Contacted, Qualified, Lost). Contacts: name, email, lifecycle stage (dropdown: Subscriber, Sales Qualified, Customer). Companies: name, industry, website. Deals: title, amount (currency), stage (dropdown: Open, Won, Lost), close date.', (s) => {
      const leads = mod(s, /lead/i), contacts = mod(s, /contact/i), companies = mod(s, /compan/i), deals = mod(s, /deal/i)
      return { fourModules: !!(leads && contacts && companies && deals), leadStatusDropdown: fld(leads, /status/i)?.type === 'dropdown' && (fld(leads, /status/i)?.options?.length ?? 0) === 4, leadSourceOptions: (fld(leads, /source/i)?.options?.length ?? 0) === 3, lifecycleDropdown3: fld(contacts, /lifecycle/i)?.type === 'dropdown' && (fld(contacts, /lifecycle/i)?.options?.length ?? 0) === 3, dealAmountCurrency: fld(deals, /amount/i)?.type === 'currency', dealStageOptions: (fld(deals, /stage/i)?.options?.length ?? 0) === 3, dealCloseDate: /date/.test(fld(deals, /close/i)?.type ?? '') }
    })
    await step('B relationships', 'Link each Contact to one Company, each Deal to one Company and one Contact, and each Lead to one Contact.', (s) => {
      const links = (m: ReturnType<typeof mod>) => m?.fields.filter((f) => f.links).map((f) => f.links) ?? []
      const id = (re: RegExp) => mod(s, re)?.id
      return { contactToCompany: links(mod(s, /contact/i)).includes(id(/compan/i)), dealToCompany: links(mod(s, /deal/i)).includes(id(/compan/i)), dealToContact: links(mod(s, /deal/i)).includes(id(/contact/i)), leadToContact: links(mod(s, /lead/i)).includes(id(/contact/i)) }
    })
    await step('C field-to-field data flow with a condition', "When a Lead's status changes to Qualified, set the linked Contact's lifecycle stage to Sales Qualified.", (s) => {
      const f = s.flows.find((x: Json) => /lead/i.test(x.source?.objectId ?? '') && /contact/i.test(x.target?.objectId ?? '')) as Json | undefined
      return { flowExists: !!f, createdDisabled: f ? f.enabled === false : false, hasCondition: !!f?.conditions?.length, sourceIsLeadStatus: /status/i.test(f?.source?.fieldId ?? ''), targetIsLifecycle: /lifecycle/i.test(f?.target?.fieldId ?? ''), pathThroughLeadToContactLink: (f?.path?.length ?? 0) >= 1, writesSalesQualified: JSON.stringify(f?.value ?? {}).toLowerCase().includes('sales_qualified') }
    })
    await step('D dropdown value mapping', "Keep the contact's lifecycle stage in sync with the stage of their deal: Open should give Sales Qualified, Won should give Customer, Lost should give Subscriber.", (s) => {
      const f = s.flows.find((x: Json) => /deal/i.test(x.source?.objectId ?? '') && /contact/i.test(x.target?.objectId ?? '') && x.value?.kind === 'map') as Json | undefined
      const map = (f?.value?.map ?? []) as Json[]
      return { mapFlowExists: !!f, threeMappings: map.length === 3, wonToCustomer: map.some((m) => /won/i.test(String(m.from)) && /customer/i.test(String(m.to))), openToSalesQualified: map.some((m) => /open/i.test(String(m.from)) && /sales_qualified/i.test(String(m.to))), lostToSubscriber: map.some((m) => /lost/i.test(String(m.from)) && /subscriber/i.test(String(m.to))) }
    })
    await step('E calculation and validation rule', 'On Deals add a calculated field "Weighted Amount" that is Amount times 0.5, and a validation rule that a Deal cannot be Won when its Amount is empty.', (s) => {
      const deals = mod(s, /deal/i)
      return { formulaFieldExists: deals?.fields.some((f) => f.type === 'formula' && /weighted/i.test(f.label)) ?? false, validationClosestEquivalentOnly: s.objects.some((o) => o.kind === 'workflow' && /won|amount/i.test(JSON.stringify(o.doc)) && o.doc.enabled === false) }
    })
    await step('F form with conditional fields', 'Create a form for new Leads asking for name, email, phone and source, and show the phone question only when source is Referral.', (s) => {
      const form = s.objects.find((o) => o.kind === 'form' && /lead/i.test(JSON.stringify(o.doc)))
      return { formExists: !!form, hasFourFields: (form?.doc.fieldIds?.length ?? 0) === 4 }
    })
    await step('G workflow with real trigger and actions', 'On Deals, when the stage changes to Won, create a follow-up task due in 3 days titled "Send onboarding" and notify "Deal won".', (s) => {
      const w = s.objects.find((o) => o.kind === 'workflow' && /deal/i.test(String(o.doc.moduleId)) && JSON.stringify(o.doc).toLowerCase().includes('onboarding'))
      const d = (w?.doc ?? {}) as Json
      return { workflowExists: !!w, disabled: d.enabled === false, triggerWatchesStage: /stage/i.test(String(d.trigger?.fieldId ?? '')), firesOnWon: /won/i.test(String(d.trigger?.value ?? '')) || (d.conditions ?? []).some((c: Json) => /stage/i.test(String(c.fieldId)) && c.op === 'equals' && /won/i.test(String(c.value))), followupIn3Days: (d.actions ?? []).some((a: Json) => (a.type === 'create_followup' || a.type === 'create_task') && Number(a.days) === 3), notifies: (d.actions ?? []).some((a: Json) => a.type === 'notify') }
    })
    await step('H dashboard', 'Create a Sales dashboard with deals by stage, the total amount of Won deals, and leads by source.', (s) => {
      const d = s.objects.find((o) => o.kind === 'dashboard')
      const text = JSON.stringify(d?.doc ?? {})
      return { dashboardExists: !!d, threeWidgets: ((d?.doc.widgets as unknown[]) ?? []).length >= 3, referencesStageField: /stage/i.test(text), referencesSource: /source/i.test(text) }
    })
    expect(steps.length).toBe(8)
  }, 3_000_000)
})
