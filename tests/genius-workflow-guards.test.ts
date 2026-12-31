import { describe, it, expect } from 'vitest'
import { prepareWorkflows, approveDefinition, verifiedWorkflow } from '#/server/genius/workflowApproval'
import { mayRun } from '#/genius/workflow/definition'
import { GeniusDataTools } from '#/server/genius/dataTools'
import { answerFromSets } from '#/server/genius/recordSets'
const demo = {
  id: 'test',
  name: 'Notify',
  moduleId: 'leads',
  trigger: { type: 'record_updated' },
  conditions: [],
  actions: [{ id: 'a', type: 'notify', message: 'Done' }],
}
describe('Approve once in chat', () => {
  it('chooses an enabled workflow unless a draft was requested', async () => {
    const plans = (message: string) =>
      prepareWorkflows({} as never, 'ws', [{ op: 'workflow.create', id: 'p1', workflow: demo }], message)
    expect(await plans('Set this up')).toMatchObject([{ activateOnApproval: true }])
    expect(await plans('Make a disabled draft')).toMatchObject([{ activateOnApproval: false }])
  })
  it('refuses unknown actions, missing actor or mismatched definition', () => {
    expect(() => approveDefinition({ ...demo, actions: [{ type: 'send_email' }] }, 'me', demo)).toThrow()
    expect(() => approveDefinition(demo, undefined, demo)).toThrow()
    expect(() =>
      approveDefinition({ ...demo, actions: [{ id: 'a', type: 'notify', message: 'later' }] }, 'me', demo),
    ).toThrow()
  })
  it('accepts reordered JSONB keys while rejecting changed triggers and unsigned copies', () => {
    const doc = approveDefinition({ ...demo, origin: 'ai' }, 'me', demo)
    expect(verifiedWorkflow({ ...doc, actions: [{ message: 'Done', id: 'a', type: 'notify' }] }, demo)).toBe(true)
    expect(mayRun({ ...doc, origin: 'ai', trigger: { type: 'record_deleted' } } as never)).toBe(false)
    expect(mayRun({ ...doc, origin: 'ai', approval: undefined } as never)).toBe(false)
  })
})
const m = {
  id: 'leads',
  name: 'Leads',
  fields: [
    {
      id: 'currency',
      label: 'Currency',
      name: 'currency',
      type: 'dropdown',
      options: [
        { id: 'g', label: 'GBP' },
        { id: 'u', label: 'USD' },
      ],
    },
    { id: 'email', label: 'Email', type: 'email' },
  ],
}
it('preserves the amount and overrides contradictory model currency filters', async () => {
  const a = {
    module: 'Leads',
    where: [
      { field: 'Value', op: 'greater', value: 50000 },
      { field: 'Currency', op: 'equals', value: 'GBP' },
    ],
  }
  await GeniusDataTools.prototype.withCurrency.call(
    { module: async () => m } as never,
    'find_records',
    a,
    '50K USD se upar leads',
  )
  expect(a.where).toEqual([
    { field: 'Value', op: 'greater', value: 50000 },
    { field: 'Currency', op: 'equals', value: 'USD' },
  ])
})
it('omits stale GBP leads in a USD email follow-up', async () => {
  const tools = {
    moduleNow: async () => m,
    displayField: () => undefined,
    rowsNow: async () => new Map([['r', { id: 'r', data: { email: 'wrong@example.com', currency: 'g' } }]]),
    titleOf: () => 'Example',
  }
  const set = {
    id: 's',
    kind: 'list',
    moduleId: 'leads',
    module: 'Leads',
    where: [{ field: 'currency', op: 'equals', value: 'u' }],
    ids: ['r'],
    labels: { r: 'Example' },
    excluded: [],
    at: new Date().toISOString(),
  }
  const result = await answerFromSets(tools as never, 'inki emails bhi do', [set as never])
  expect(result?.text).toContain('currency')
  expect(result?.text).not.toContain('wrong@example.com')
})
