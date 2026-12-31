import { describe, expect, it } from 'vitest'
import { autoAnswer } from '#/genius/ai/auto-answer'
import { decidesForMe, discover, isCrmBuild, plannedRequest, typedAnswers, understood } from '#/genius/build/discovery'
import { restate } from '#/genius/build/restate'
import { describePlan } from '#/genius/build/planView'
import { foldOps, isPlanEdit } from '#/genius/build/revise'
import { CAPABILITIES, REGISTERED_OPS, capabilityDigest } from '#/genius/capabilities'
import { SKILLS, skillBlock, skillsFor } from '#/genius/skills'
import { proposeOps } from '#/server/genius/propose'
import { SchemaOp } from '#/server/genius/schemaOps'

const ids = (r: ReturnType<typeof discover>) => r.questions.map((q) => q.id)
const f = (id: string, label: string, type = 'shortText', x: object = {}) => ({ id, label, type, ...x })
const stage = { options: [{ id: 'o_new', label: 'New' }, { id: 'o_won', label: 'Won' }] }
const PLAN = [
  { id: 'm_leads', op: 'module.create', module: { id: 'leads', name: 'Leads', fields: [f('name', 'Name'), f('city', 'City'), f('stage', 'Stage', 'dropdown', stage), f('company', 'Company', 'relationship', { relation: { moduleId: 'companies', cardinality: 'many-to-one' } })] } },
  { id: 'm_companies', op: 'module.create', module: { id: 'companies', name: 'Companies', fields: [f('name', 'Name'), f('worth', 'Worth', 'currency', { currency: 'USD' })] } },
  { id: 'p_sales', op: 'pipeline.create', pipeline: { id: 'sales', moduleId: 'leads', name: 'Sales pipeline', stageFieldId: 'stage' } },
  { id: 'fm_lead', op: 'form.create', form: { id: 'lead_form', moduleId: 'leads', name: 'New lead', fieldIds: ['name', 'city'] } },
  { id: 'd_main', op: 'dashboard.create', dashboard: { id: 'main', name: 'Overview', widgets: [{ id: 'w1', type: 'kpi', title: 'Total leads', moduleId: 'leads' }, { id: 'w2', type: 'bar', title: 'By city', moduleId: 'leads', fieldId: 'city' }] } },
  { id: 'wf_new', op: 'workflow.create', workflow: { id: 'follow', moduleId: 'leads', name: 'Follow up new leads', trigger: { type: 'record_created' }, conditions: [{ fieldId: 'stage', op: 'equals', value: 'o_new' }], actions: [{ type: 'create_followup', title: 'Call the lead', days: 2 }] } },
] as unknown as SchemaOp[]

describe('requirements discovery', () => {
  it.each(['Build a CRM for my gym', 'make me a crm', 'I need a CRM for my agency', 'mere gym ke liye CRM banao', 'mujhe apne school ke liye CRM chahiye', 'build a system to manage my clinic patients', 'Can you build me a CRM for my gym?'])('is a CRM build: %s', (m) => expect(isCrmBuild(m)).toBe(true))
  it.each(['add a phone field to my CRM', 'create a dashboard in the CRM', 'Create a Fees module.', 'what is a CRM?', "don't build a CRM", 'should I build a CRM?', 'how do I build a CRM?', 'rename Leads to Prospects', 'make my CRM faster', 'I want to rename the CRM', 'hello', 'create a report about my CRM'])('is not: %s', (m) => expect(isCrmBuild(m)).toBe(false))

  it('asks a few questions at a time and only about what is not known yet', () => {
    const first = discover({ request: 'make me a crm' })
    expect(ids(first)).toContain('business')
    expect(first.questions.length).toBeLessThanOrEqual(3)
    expect(first.assumptions).toEqual([])
    const gym = discover({ request: 'Build a CRM for my gym' })
    expect(ids(gym)).not.toContain('business')
    expect(ids(gym)).toContain('tracks')
    expect(gym.confirmed.some((c) => /gym/i.test(c.answer))).toBe(true)
  })
  it('every question says why it matters and offers choices, and is never pre-answered', () => {
    for (const q of discover({ request: 'make me a crm' }).questions) { expect(q.why.length).toBeGreaterThan(5); expect(q.options.length).toBeGreaterThan(1); expect(q.safeDefault).toBeUndefined() }
  })
  it('answers move it forward until nothing is left to ask', () => {
    let reqs: { id: string; answer: string }[] = []
    let rounds = 0
    for (; rounds < 5; rounds++) {
      const d = discover({ request: 'make me a crm', requirements: reqs })
      if (!d.questions.length) break
      reqs = [...reqs, ...d.questions.map((q) => ({ id: q.id, answer: q.options[0] }))]
    }
    expect(rounds).toBeLessThanOrEqual(2)
    expect(new Set(reqs.map((r) => r.id)).size).toBe(reqs.length)
  })
  it('a request that says it all is not questioned', () => {
    const d = discover({ request: 'Create a CRM for my agency with Leads, Clients and Projects modules, stages New, Qualified, Won, Lost, all money in USD, just me using it, and remind me to follow up new leads' })
    expect(d.questions).toEqual([])
  })
  it('skips the currency when no money is involved, and what the workspace already says', () => {
    const all = (d: ReturnType<typeof discover>) => [...ids(d), ...d.confirmed.map((c) => c.id)]
    const noMoney = discover({ request: 'Build a CRM for my chess club to track members and matches', requirements: [{ id: 'team', answer: 'Just me' }, { id: 'automations', answer: 'None' }, { id: 'stages', answer: 'No stages' }] })
    expect(ids(noMoney)).not.toContain('currency')
    const known = discover({ request: 'build a CRM for my sales team', modules: [{ id: 'deals', name: 'Deals', fields: [f('worth', 'Worth', 'currency', { currency: 'PKR' }), f('stage', 'Stage', 'dropdown', stage)] }] })
    expect(ids(known)).not.toContain('currency'); expect(ids(known)).not.toContain('stages')
    expect(known.confirmed.find((c) => c.id === 'currency')?.answer).toContain('PKR')
    expect(all(known)).toContain('currency')
  })
  it('"you decide" turns what is left into assumptions that are listed, never hidden', () => {
    for (const m of ['you decide', 'your call', 'aap decide karo', 'khud dekh lo', 'use your best judgement']) expect(decidesForMe(m), m).toBe(true)
    expect(decidesForMe('I decided to add leads')).toBe(false)
    const d = discover({ request: 'make me a crm', decideForMe: true })
    expect(d.questions).toEqual([])
    expect(d.assumptions.length).toBeGreaterThanOrEqual(5)
    expect(discover({ request: 'set up a CRM for real estate, you decide the rest' }).questions).toEqual([])
    // for one question only
    const one = discover({ request: 'make me a crm', requirements: [{ id: 'team', answer: 'you decide' }] })
    expect(one.assumptions).toHaveLength(1); expect(ids(one)).not.toContain('team'); expect(one.questions.length).toBeGreaterThan(0)
  })
  it('a typed reply answers the questions it mentions; the rest are asked again', () => {
    const d = discover({ request: 'Build a CRM for my gym' })
    const got = typedAnswers(d.questions, 'members, classes and payments')
    expect(got).toHaveLength(1)
    const next = discover({ request: 'Build a CRM for my gym', requirements: got })
    expect(ids(next)).not.toContain(got[0].id)
    expect(typedAnswers([d.questions[0]], 'anything at all')).toEqual([{ id: d.questions[0].id, question: d.questions[0].question, answer: 'anything at all' }])
  })
  it('a reply that answers nothing is never recorded as an answer', () => {
    const q = (id: string, options: string[] = ['A', 'B']) => ({ id, question: `${id}?`, why: '', options })
    const several = [q('business'), q('team', ['Just me', 'A team']), q('automations')]
    for (const m of ['yes', 'thanks', 'hello', 'ok, thanks!', 'haan ji', 'theek hai', 'sounds good', 'hmm, not sure', "I don't know", 'let me think', '👍', 'I am ready', '7']) {
      expect(typedAnswers(several, m), `several: ${m}`).toEqual([])
      expect(typedAnswers([q('stages')], m), `one: ${m}`).toEqual([])
      expect(typedAnswers([q('currency', ['USD', 'PKR'])], m), `currency: ${m}`).toEqual([])
    }
    // each line is judged on its own
    expect(typedAnswers([q('business'), q('currency')], 'hello\nPKR').map((a) => [a.id, a.answer])).toEqual([['currency', 'PKR']])
    // real answers still count, also ones no list knows
    expect(typedAnswers([q('business')], 'horse breeding')[0].answer).toBe('horse breeding')
    expect(typedAnswers([q('currency')], 'CHF')[0].answer).toBe('CHF')
    expect(typedAnswers([q('team', ['Just me', 'A team'])], '2')[0].answer).toBe('A team')
    expect(typedAnswers([q('automations')], 'no')[0].answer).toBe('no')
    expect(typedAnswers(several, 'we run a bakery, just me').map((a) => a.id)).toEqual(['business', 'team'])
    // the server does not take one for an answer either
    expect(ids(discover({ request: 'make me a crm', requirements: [{ id: 'business', answer: 'yes' }] }))).toContain('business')
  })
  it('says where each understood choice came from', () => {
    const d = discover({ request: 'Build a CRM for my gym, just me, prices in PKR', requirements: [{ id: 'tracks', answer: 'Members and visits' }], decideForMe: true })
    const lines = understood(d)
    expect(lines.find((l) => l.startsWith('Currency:'))).toBe('Currency: PKR (from your message)')
    expect(lines.find((l) => l.startsWith('Tracks:'))).toBe('Tracks: Members and visits (your answer)')
    expect(lines.some((l) => /^People using it: just me/i.test(l))).toBe(true); expect(lines.some((l) => /^Business: .*gym/i.test(l))).toBe(true)
  })
  it('the planner gets the confirmed requirements and the assumptions', () => {
    const t = plannedRequest('make me a crm', discover({ request: 'make me a crm', requirements: [{ id: 'business', answer: 'Dentist' }], decideForMe: true }))
    expect(t).toMatch(/^make me a crm/); expect(t).toContain('Dentist'); expect(t).toMatch(/USD/)
  })
})

describe('consequential questions are never answered silently', () => {
  const q = (id: string, question: string, x: object = {}) => ({ id, question, why: 'x', options: ['One', 'Two'], ...x })
  it('currency, stages, roles and questions without a default are asked; overflow waits instead of being answered', () => {
    const qs = [q('currency', 'Which currency?'), q('stages', 'Which sales stages?'), q('roles', 'Who uses it?', { safeDefault: 'Everyone' }), q('e', 'Something else?')]
    const r = autoAnswer(qs, 'a CRM for my school')
    expect(r.auto).toEqual([])
    expect(r.ask).toHaveLength(3); expect(r.later.map((x) => x.id)).toEqual(['e'])
  })
  it('what the request says is not asked, and a small question may use its own default', () => {
    const r = autoAnswer([q('currency', 'Which currency?', { options: ['GBP', 'USD'] }), q('date_format', 'Date format?', { safeDefault: 'DD/MM/YYYY' })], 'a CRM, prices in USD')
    expect(r.auto.map((a) => a.answer)).toEqual(['USD', 'DD/MM/YYYY']); expect(r.ask).toEqual([])
  })
})

describe('the plan shown before building', () => {
  const v = describePlan(PLAN, { modules: [], assumptions: ['All money is in USD.'], limitations: ['Blocking a save'], request: 'CRM with roles for my team and WhatsApp messages' })
  it('lists modules with typed fields, stages, forms, dashboards and workflows in plain words', () => {
    const leads = v.modules.find((m) => m.name === 'Leads')!
    expect(leads.fields.map((x) => `${x.label}:${x.type}`)).toEqual(['Name:Text', 'City:Text', 'Stage:Dropdown', 'Company:Link'])
    expect(leads.fields[2].detail).toContain('New, Won'); expect(leads.fields[3].detail).toContain('Companies')
    expect(v.pipelines).toEqual([{ name: 'Sales pipeline', module: 'Leads', stages: ['New', 'Won'] }])
    expect(v.forms[0]).toEqual({ name: 'New lead', module: 'Leads', fields: ['Name', 'City'] })
    expect(v.dashboards[0]).toEqual({ name: 'Overview', widgets: ['Total leads', 'By city'] })
    const w = v.workflows[0]
    expect(w.trigger).toMatch(/created/i); expect(w.conditions[0]).toBe('Stage is New'); expect(w.actions[0]).toMatch(/follow-up.*Call the lead.*2 days/i)
  })
  it('says what it assumed, what is not possible and which edge cases to know', () => {
    expect(v.assumptions).toContain('All money is in USD.')
    expect(v.limitations.join(' ')).toMatch(/Blocking a save/); expect(v.limitations.join(' ')).toMatch(/roles/i); expect(v.limitations.join(' ')).toMatch(/WhatsApp/)
    expect(v.edgeCases.join(' ')).toMatch(/switched off/i); expect(v.edgeCases.length).toBeGreaterThan(1)
  })
})

describe('editing a plan by message', () => {
  const d = (...ops: object[]) => foldOps(PLAN, ops as SchemaOp[])
  it('adds, renames and removes inside the planned module instead of stacking operations', () => {
    const r = d({ id: 'a', op: 'field.add', moduleId: 'leads', field: f('phone', 'Phone', 'phone') }, { id: 'b', op: 'module.update', moduleId: 'leads', patch: { name: 'Prospects' } }, { id: 'c', op: 'field.delete', moduleId: 'leads', fieldId: 'city' })
    const m = r.ops.find((o) => o.id === 'm_leads') as Extract<SchemaOp, { op: 'module.create' }>
    expect(m.module.name).toBe('Prospects'); expect(m.module.fields.map((x) => x.id)).toEqual(['name', 'stage', 'company', 'phone'])
    expect(r.ops).toHaveLength(PLAN.length)
    expect((r.ops.find((o) => o.op === 'form.create') as any).form.fieldIds).toEqual(['name'])
    expect((r.ops.find((o) => o.op === 'dashboard.create') as any).dashboard.widgets.map((x: any) => x.id)).toEqual(['w1'])
  })
  it('dropping a planned module drops what was built on it and says so', () => {
    const r = d({ id: 'x', op: 'module.update', moduleId: 'leads', patch: { archived: true } })
    expect(r.ops.map((o) => o.id)).toEqual(['m_companies'])
    expect(r.notes.join(' ')).toMatch(/Sales pipeline|Follow up new leads/)
  })
  it('edits and removes planned forms, dashboards and workflows, and leaves the base plan untouched', () => {
    const r = d({ id: 'x', op: 'object.delete', kind: 'workflow', objectId: 'follow' }, { id: 'y', op: 'object.update', kind: 'form', objectId: 'lead_form', patch: { name: 'Lead intake' } }, { id: 'm_leads', op: 'module.create', module: { id: 'invoices', name: 'Invoices', fields: [f('no', 'No')] } })
    expect(r.ops.some((o) => o.op === 'workflow.create')).toBe(false)
    expect((r.ops.find((o) => o.op === 'form.create') as any).form.name).toBe('Lead intake')
    expect(new Set(r.ops.map((o) => o.id)).size).toBe(r.ops.length)
    expect(PLAN).toHaveLength(6)
  })
  it('knows which messages are about the plan', () => {
    const v = describePlan(PLAN, { modules: [] })
    for (const m of ['add a phone field to Leads', 'remove the follow up workflow', 'also add an Invoices module', 'rename Leads to Prospects', 'Leads mein phone field add karo']) expect(isPlanEdit(m, v), m).toBe(true)
    for (const m of ['how many leads do I have?', 'email Ali a follow up', 'build a CRM for my school', 'hello', 'what does the pipeline do?']) expect(isPlanEdit(m, v), m).toBe(false)
  })
})

describe('what a changed plan says about itself', () => {
  const inCurrency = (c: string) => PLAN.map((o) => (o.op === 'module.create' ? { ...o, module: { ...o.module, fields: o.module.fields.map((x) => (x.type === 'currency' ? { ...x, currency: c } : x)) } } : o)) as SchemaOp[]
  const said = { assumptions: ['Currency: all money is in US dollars (USD).', 'Stages: New > Won.', 'People using it: a small team, so the main records get an owner field.'], confirmed: ['Business: Gym (from your message)', 'Tracks: leads and companies (your answer)'], limitations: ['Blocking a save'] }
  it('a currency change replaces the currency line and leaves the others', () => {
    const r = restate(said, PLAN, inCurrency('PKR'), 'use PKR instead')
    expect(r.assumptions).toEqual(said.assumptions.slice(1))
    expect(r.confirmed).toEqual([...said.confirmed, 'Currency: PKR (changed)'])
    expect(r.limitations).toEqual(['Blocking a save'])
    // only some of the amounts changed: both are named
    const two = [...inCurrency('PKR'), { id: 'x', op: 'field.add', moduleId: 'leads', field: f('budget', 'Budget', 'currency', { currency: 'USD' }) }] as unknown as SchemaOp[]
    expect(restate(said, PLAN, two, 'use PKR for worth').confirmed.join()).toMatch(/Currency: .*PKR.*USD|Currency: .*USD.*PKR/)
  })
  it('stages, modules and workflows are restated from the operations; an unrelated change restates nothing', () => {
    const next = PLAN.filter((o) => o.op !== 'workflow.create').map((o) => (o.id === 'm_leads' && o.op === 'module.create' ? { ...o, module: { ...o.module, name: 'Prospects', fields: o.module.fields.map((x) => (x.id === 'stage' ? { ...x, options: [{ id: 'a', label: 'Open' }, { id: 'b', label: 'Closed' }] } : x)) } } : o)) as SchemaOp[]
    const r = restate({ ...said, assumptions: [...said.assumptions, 'Workflows: one follow-up task for a new lead.'] }, PLAN, next, 'other stages, call them prospects, no workflow')
    expect(r.confirmed).toEqual(expect.arrayContaining(['Stages: Open > Closed (changed)', 'Tracks: Prospects, Companies (changed)', 'Workflows: none (changed)']))
    expect(r.assumptions).toEqual([said.assumptions[0], said.assumptions[2]])
    const same = restate(said, PLAN, [...PLAN, { id: 'z', op: 'field.add', moduleId: 'leads', field: f('phone', 'Phone', 'phone') }] as unknown as SchemaOp[], 'add a phone')
    expect(same).toEqual(said)
  })
  it('something the edit asks for that is not possible is said, once per channel, and taken back when it is withdrawn', () => {
    const r = restate(said, PLAN, PLAN, 'also send a WhatsApp and an SMS to new leads')
    expect(r.limitations).toHaveLength(3); expect(r.limitations[0]).toBe('Blocking a save')
    expect(r.limitations.join()).toMatch(/WhatsApp/); expect(r.limitations.join()).toMatch(/SMS/)
    expect(restate({ ...said, limitations: r.limitations }, PLAN, PLAN, 'forget the WhatsApp message').limitations.join()).not.toMatch(/WhatsApp/)
    expect(restate(said, PLAN, PLAN, 'add an email field to Leads').limitations).toEqual(['Blocking a save'])
  })
  it('the plan shows what was understood', () => {
    expect(describePlan(PLAN, { modules: [], confirmed: said.confirmed }).confirmed).toEqual(said.confirmed)
  })
})

describe('runtime skills load only when relevant', () => {
  const names = (text: string, stage: 'plan' | 'ask' | 'judge' = 'plan') => skillsFor({ text, stage }).map((s) => s.id)
  it('unrelated requests load none', () => {
    for (const t of ['rename Leads to Prospects', 'hello', 'what time is it?']) for (const s of ['plan', 'ask'] as const) expect(names(t, s), `${s}: ${t}`).toEqual([])
    expect(skillBlock({ text: 'hello', stage: 'plan' })).toBe('')
  })
  it('a build loads design, a workflow loads pipeline/automation, an import loads import, a fault loads diagnosis', () => {
    expect(names('Build a CRM for my gym')).toContain('crm-design'); expect(names('Build a CRM for my gym')).not.toContain('data-import')
    expect(names('when a lead is created create a task')).toEqual(['pipeline-automation'])
    expect(names('import these contacts from my csv', 'ask')).toEqual(['data-import'])
    expect(names('why is my workflow not running?', 'ask')).toEqual(['diagnosis'])
    expect(names('anything', 'judge')).toEqual(['verification'])
    expect(names('make me a crm')).toContain('discovery')
  })
  it('skills are small, and only the relevant ones reach the planner prompt', async () => {
    for (const s of SKILLS) expect(s.body.length, s.id).toBeLessThan(1600)
    const sys: string[] = []
    const model = async (m: { content: string }[]) => { sys.push(m[0].content); return { content: '[]' } }
    await proposeOps({ request: 'rename Leads to Prospects', shape: { modules: [] }, model: model as never })
    await proposeOps({ request: 'Build a CRM for my gym', shape: { modules: [] }, model: model as never })
    expect(sys[0]).not.toContain('SKILL'); expect(sys[1]).toContain('SKILL crm-design'); expect(sys[1]).not.toContain('SKILL data-import')
  })
})

describe('capability digest', () => {
  it('does not promise a new workspace for a build made in the chat', () => {
    const c = CAPABILITIES.find((x) => x.id === 'workspace.create')!
    expect(`${c.title} ${c.description}`).toMatch(/workspace that is open/)
    expect(`${c.title} ${c.description}`).not.toMatch(/always|own empty workspace/i)
  })
  it('registers every operation the server can really perform', () => {
    const ops = SchemaOp.options.map((o) => o.shape.op.value)
    expect(ops.length).toBeGreaterThan(20)
    for (const o of ops) expect(REGISTERED_OPS.has(o), o).toBe(true)
    for (const t of ['update_record', 'delete_record', 'move_stage', 'link_records', 'send_email', 'schedule_meeting']) expect(REGISTERED_OPS.has(t), t).toBe(true)
  })
  it('no longer says that updating records or data flow rules are unavailable', () => {
    const no = capabilityDigest().split('NOT AVAILABLE YET')[1]
    expect(no).not.toMatch(/Data Flow/i); expect(no).not.toMatch(/record/i)
    expect(JSON.stringify(CAPABILITIES)).not.toMatch(/not available yet\. *"?|deleting records by prompt is not/i)
  })
})
