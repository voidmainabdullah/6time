import { describe, expect, it } from 'vitest'
import { rowsFromOps, type Now } from '#/genius/present/changes'
import { planPreview } from '#/genius/preview/planPreview'
import { SchemaOp } from '#/server/genius/schemaOps'

const now: Now = {
  modules: [
    { id: 'deals', name: 'Deals', fields: [{ id: 'title', label: 'Title', type: 'shortText' }, { id: 'stage', label: 'Stage', type: 'dropdown', options: [{ id: 'o_won', label: 'Won' }, { id: 'o_lost', label: 'Lost' }] }, { id: 'amount', label: 'Amount', type: 'currency' }] },
    { id: 'tasks', name: 'Tasks', fields: [{ id: 'subject', label: 'Subject', type: 'shortText' }, { id: 'done', label: 'Done', type: 'checkbox' }] },
  ],
  forms: [{ id: 'fm', name: 'Deal form', moduleId: 'deals' }], views: [{ id: 'vw', name: 'Open deals', moduleId: 'deals', config: { filters: [] } }],
  dashboards: [{ id: 'db', name: 'Sales', widgets: [{ id: 'w1', type: 'metric', title: 'Total', moduleId: 'deals', agg: 'count' }, { id: 'w2', type: 'metric', title: 'Old', moduleId: 'deals' }] }],
  workflows: [{ id: 'wf', name: 'Follow up', moduleId: 'deals', enabled: false }],
}
/** one realistic step of every kind, with the words a person must be able to read before approving it */
const CASES: Record<string, [Record<string, unknown>, string[]]> = {
  'module.create': [{ module: { id: 'n', name: 'Invoices', description: 'Bills we send', fields: [{ id: 'no', label: 'Number', type: 'shortText', unique: true, defaultValue: 'INV-1' }] } }, ['Invoices', 'Bills we send', 'Number', 'INV-1', 'Unique']],
  'module.update': [{ moduleId: 'deals', patch: { name: 'Sales' } }, ['Deals', 'Sales']],
  'module.clone': [{ moduleId: 'deals', newId: 'd2', name: 'Deals 2' }, ['Deals 2', 'Deals']],
  'field.add': [{ moduleId: 'deals', field: { id: 'co', label: 'Task', type: 'relation', relation: { moduleId: 'tasks', cardinality: 'many-to-one' } } }, ['Task', 'Link to Tasks', 'Many to one']],
  'field.update': [{ moduleId: 'deals', fieldId: 'amount', patch: { required: true, currency: 'PKR' } }, ['Amount', 'Required', 'PKR']],
  'field.delete': [{ moduleId: 'deals', fieldId: 'amount' }, ['Amount']],
  'formula.create': [{ moduleId: 'deals', field: { id: 'tax', label: 'Tax', expression: 'amount * 0.1', resultType: 'currency' } }, ['Tax', 'amount * 0.1', 'Currency']],
  'form.create': [{ form: { id: 'f2', moduleId: 'deals', name: 'Quick add', fieldIds: ['title', 'stage'] } }, ['Quick add', 'Title, Stage']],
  'view.create': [{ view: { id: 'v2', moduleId: 'deals', name: 'Won deals', type: 'table', filters: [{ fieldId: 'stage', op: 'equals', value: 'o_won' }], sort: [{ fieldId: 'amount', dir: 'desc' }] } }, ['Won deals', 'Stage equals Won', 'Amount']],
  'pipeline.create': [{ pipeline: { id: 'p2', moduleId: 'deals', name: 'Pipeline', stageFieldId: 'stage', fieldIds: ['amount'] } }, ['Won → Lost', 'Amount']],
  'dashboard.create': [{ dashboard: { id: 'd9', name: 'Board', widgets: [{ id: 'x1', type: 'metric', title: 'Won value', moduleId: 'deals', fieldId: 'amount', agg: 'sum', filters: [{ fieldId: 'stage', op: 'equals', value: 'o_won' }] }] } }, ['Board', 'Won value', 'Sum of Amount', 'Stage equals Won']],
  'workflow.create': [{ workflow: { id: 'w9', moduleId: 'deals', name: 'On won', trigger: { type: 'field_changed', fieldId: 'stage', value: 'o_won' }, actions: [{ type: 'create_record', moduleId: 'tasks', values: { subject: 'Send invoice' } }, { type: 'send_email', to: 'boss@example.com', subject: 'Won', body: 'A deal was won' }] } }, ['Stage', 'Won', 'Send invoice', 'boss@example.com', 'A deal was won']],
  'workflow.enable': [{ workflowId: 'wf', enabled: true }, ['Follow up', 'Deals']],
  'object.update': [{ kind: 'dashboard', objectId: 'db', patch: { widgets: [{ id: 'w1', type: 'metric', title: 'Total', moduleId: 'deals', agg: 'sum', fieldId: 'amount' }, { id: 'w3', type: 'bar', title: 'By stage', moduleId: 'deals' }] } }, ['Total', 'Sum of Amount', 'By stage', 'Old']],
  'object.delete': [{ kind: 'view', objectId: 'vw' }, ['Open deals']],
  'object.clone': [{ kind: 'form', objectId: 'fm', newId: 'fm2', name: 'Copy' }, ['Copy', 'Deal form']],
  'dataflow.create': [{ flow: { id: 'fl', name: 'Close tasks', source: { objectId: 'deals', fieldId: 'stage' }, target: { objectId: 'tasks', fieldId: 'done' }, conditions: [{ fieldId: 'stage', op: 'equals', value: 'o_won' }], value: { kind: 'constant', value: true }, conflictPolicy: 'keep_existing' } }, ['Close tasks', 'Deals · Stage', 'Tasks · Done', 'Stage equals Won', 'Always Yes', 'Keep existing', 'switched off']],
  'dataflow.update': [{ flowId: 'fl', flow: { name: 'Close all tasks', source: { objectId: 'deals', fieldId: 'stage' }, value: { kind: 'expression', expr: 'amount > 5' } } }, ['Close all tasks', 'Deals · Stage', 'amount > 5']],
  'dataflow.delete': [{ flowId: 'close_tasks' }, ['Close tasks']],
  'dataflow.activate': [{ flowId: 'close_tasks' }, ['Close tasks', 'Yes']],
  'dataflow.restore': [{ flowId: 'close_tasks', version: 2 }, ['Version 2']],
  'records.bulk': [{ moduleId: 'deals', where: [{ field: 'stage', op: 'equals', value: 'o_lost' }], action: 'archive' }, ['Stage equals Lost', 'Archived']],
  'records.dedupe': [{ moduleId: 'deals', matchFieldId: 'title' }, ['Title', 'oldest']],
  'records.create': [{ moduleId: 'deals', records: [{ id: 'r1', values: { title: 'Big one', stage: 'o_won' } }] }, ['Big one', 'Won']],
}
const kinds = SchemaOp.options.map((o) => o.shape.op.value)

describe('Review changes says all of it, for every kind of step', () => {
  it('has a case for every kind of step there is', () => expect(Object.keys(CASES).sort()).toEqual([...kinds].sort()))
  it.each(kinds)('%s', (op) => {
    const [body, words] = CASES[op]
    const step = SchemaOp.parse({ id: 's1', op, ...body })
    const rows = rowsFromOps([step], now)
    const text = rows.flatMap((r) => [r.kind, r.module, r.target, r.property, r.before, r.after, r.warning ?? '']).join('\n')
    expect(rows.length).toBeGreaterThan(0)
    for (const w of words) expect(text).toContain(w)
    // plain words only: no JSON, no ids of options
    expect(text).not.toMatch(/[{}]|\[object|"|\bo_won\b|\bo_lost\b|undefined/)
  })
  it('a filter changed inside a view reads as words, before and after', () => {
    const rows = rowsFromOps([{ id: 's', op: 'object.update', kind: 'view', objectId: 'vw', patch: { config: { filters: [{ fieldId: 'stage', op: 'equals', value: 'o_won' }], groupBy: 'stage' } } }], now)
    expect(rows.map((r) => r.after).join(' ')).toContain('Stage equals Won')
    expect(rows.map((r) => r.after).join(' ')).not.toContain('{')
  })
})

describe('marks on an existing dashboard', () => {
  const cfg = { workspaceId: 'w', modules: [], forms: [], views: [], workflows: [], roles: [], dashboards: [{ id: 'other', name: 'Other', widgets: [] }, { ...now.dashboards![0], workspaceId: 'w' }] } as never
  it('says which widgets are new, changed and going away, and shows that dashboard', () => {
    const { config, marks } = planPreview(cfg, [{ id: 's1', op: 'object.update', kind: 'dashboard', objectId: 'db', ...CASES['object.update'][0] }], 'p')
    expect(marks.map((m) => [m.targetId, m.change])).toEqual([['w1', 'updated'], ['w3', 'new'], ['w2', 'removed']])
    expect(config.dashboards[0].id).toBe('db')
    // what goes away is still drawn until it is approved
    expect(config.dashboards[0].widgets.map((w) => w.id)).toEqual(['w1', 'w3', 'w2'])
  })
  it('a deleted dashboard marks all of its widgets as going away', () => {
    const { marks } = planPreview(cfg, [{ id: 's1', op: 'object.delete', kind: 'dashboard', objectId: 'db' }], 'p')
    expect(marks.map((m) => m.change)).toEqual(['removed', 'removed'])
  })
})
