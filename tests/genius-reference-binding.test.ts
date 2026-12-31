import { describe, expect, it } from 'vitest'
import { resolveField, salvageBlueprint } from '#/genius/service/salvage'

const F = (id: string, label: string) => ({ id, label, type: 'shortText' })
const deals = { id: 'deals', name: 'Deals', fields: [F('title', 'Title'), F('stage', 'Stage'), F('amount', 'Deal Value'), F('close_date', 'Close Date')] }
const leads = { id: 'leads', name: 'Leads', fields: [F('name', 'Name'), F('status', 'Lead Status'), F('source', 'Source')] }

describe('resolveField: a wrong id is bound only when exactly one real field is meant', () => {
  it('binds the examples from the screenshot', () => {
    expect(resolveField('pipeline_stage', deals.fields)?.id).toBe('stage')
    expect(resolveField('deal_stage', deals.fields, 'Deals')?.id).toBe('stage')
    expect(resolveField('pipeline_stage', [F('stage', 'Stage'), F('status', 'Status')])?.id).toBe('stage')
    expect(resolveField('deal_value', deals.fields)?.id).toBe('amount')
    expect(resolveField('closeDate', deals.fields)?.id).toBe('close_date')
    expect(resolveField('lead_status', leads.fields, 'Leads')?.id).toBe('status')
  })
  it('refuses ambiguity and unrelated names instead of guessing', () => {
    expect(resolveField('stage_name', [F('stage_a', 'Stage A'), F('stage_b', 'Stage B')])).toBeNull()
    expect(resolveField('owner', deals.fields)).toBeNull()
    expect(resolveField('', deals.fields)).toBeNull()
    expect(resolveField('deal', [F('deal_stage', 'Deal Stage'), F('deal_value', 'Deal Value')])).toBeNull()
  })
})

/** a stand-in validator with the same contract as the real one: it reports unknown field references and nothing else */
const validator = (raw: any) => {
  const errors: { code: string; path: string; message: string; severity: 'error'; repair: string; stage: 'references' }[] = []
  const has = (modId: string, f: string) => raw.modules.find((m: any) => m.id === modId)?.fields.some((x: any) => x.id === f)
  raw.dashboards?.forEach((d: any) => d.components.forEach((c: any) => { if (c.fieldId && !has(d.moduleId, c.fieldId)) errors.push({ code: 'DASH_FIELD', path: `dashboards.${d.id}.${c.id}`, message: `Dashboard component "${c.title}" uses unknown field "${c.fieldId}" of "${raw.modules.find((m: any) => m.id === d.moduleId).name}"`, severity: 'error', repair: '', stage: 'references' }) }))
  raw.workflows?.forEach((w: any) => { if (w.trigger?.fieldId && !has(w.moduleId, w.trigger.fieldId)) errors.push({ code: 'WF', path: `workflows.${w.id}`, message: `Workflow "${w.name}" trigger uses unknown field "${w.trigger.fieldId}" of "${raw.modules.find((m: any) => m.id === w.moduleId).name}"`, severity: 'error', repair: '', stage: 'references' }) })
  return { report: { ok: errors.length === 0, errors, warnings: [] }, issues: errors, ops: [] } as never
}

describe('salvage binds references to real fields before dropping anything', () => {
  const design = () => ({
    modules: [structuredClone(deals), structuredClone(leads)],
    dashboards: [{ id: 'sales', moduleId: 'deals', name: 'Sales', components: [{ id: 'w1', title: 'Deals by Stage', fieldId: 'deal_stage' }, { id: 'w2', title: 'Mystery', fieldId: 'nonsense' }] }],
    workflows: [{ id: 'wf1', moduleId: 'deals', name: 'Deal Won', trigger: { type: 'status_changed', fieldId: 'pipeline_stage', value: 'won' } }],
  })
  it('rebinds what is unambiguous, drops only what cannot be matched, and reports both', () => {
    const r = salvageBlueprint(design(), validator)!
    const out = r.raw as ReturnType<typeof design>
    expect(out.dashboards[0].components.map((c) => c.fieldId)).toEqual(['stage'])
    expect(out.workflows[0].trigger.fieldId).toBe('stage')
    expect(r.rebound!.map((b) => `${b.from}->${b.to}`).sort()).toEqual(['deal_stage->stage', 'pipeline_stage->stage'])
    expect(r.omitted.map((o) => o.id)).toEqual(['w2'])
    expect(r.outcome.report.ok).toBe(true)
  })
  it('the result is validated by the same rules afterwards (nothing unchecked is kept)', () => {
    const r = salvageBlueprint(design(), validator)!
    expect((validator(r.raw) as { report: { ok: boolean } }).report.ok).toBe(true)
  })
  it('a design with no problems is returned untouched', () => {
    const ok = { modules: [structuredClone(deals)], dashboards: [{ id: 'd', moduleId: 'deals', name: 'D', components: [{ id: 'w', title: 'T', fieldId: 'stage' }] }] }
    const r = salvageBlueprint(ok, validator)!
    expect(r.rebound).toBeUndefined(); expect(r.omitted).toEqual(r.omitted.length ? r.omitted : [])
    expect(r.omitted).toHaveLength(0)
  })
})

describe('resolveField only ignores words that are the module name or generic', () => {
  it('a different extra word means a different field', () => {
    expect(resolveField('stage_typo', deals.fields, 'Deals')).toBeNull()
    expect(resolveField('status_old', leads.fields, 'Leads')).toBeNull()
    expect(resolveField('deal_stage', deals.fields, 'Deals')?.id).toBe('stage')
    expect(resolveField('pipeline_stage', deals.fields, 'Deals')?.id).toBe('stage')
  })
})
