// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { recalculateModule } from '#/engine/runtime'
import { removeFieldCascade } from '#/services/moduleService'
import { runFlowNow } from '#/services/dataFlowEngine'
import { findByEmailOrPhone } from '#/services/integrations/crmMatch'
import { runDateTriggers, runScheduled } from '#/services/workflowEngine'
import { useDataFlowStore, useRunStore, useViewStore, useWorkflowStore } from '#/stores/collections'
import { useModuleStore } from '#/stores/moduleStore'
import { useRecordStore } from '#/stores/recordStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'

/**
 * Two workspaces with a module of the same id. What runs by itself (schedules, date triggers, data flows, calculations) belongs to one of them,
 * which need not be the open one: it may never read or write the other.
 */
const AT = '2026-01-01T00:00:00Z'
const f = (id: string, type = 'shortText', more = {}) => ({ id, name: id, label: id, type, order: 0, ...more })
const mod = (ws: string) => ({ id: 'customers', workspaceId: ws, name: `Customers ${ws}`, fields: [f('name', 'shortText', { unique: true }), f('email', 'email'), f('stage'), f('due', 'date'), f('no', 'autoId')], createdAt: AT, updatedAt: AT })
const orders = (ws: string) => ({ id: 'orders', workspaceId: ws, name: `Orders ${ws}`, fields: [f('title'), f('customer', 'relationship', { relation: { moduleId: 'customers', cardinality: 'many-to-one' } })], createdAt: AT, updatedAt: AT })
const rec = (ws: string, id: string, data: Record<string, unknown>) => ({ id, workspaceId: ws, moduleId: 'customers', data, createdAt: AT, updatedAt: AT })
const wf = (ws: string, trigger: object) => ({ id: 'wf', workspaceId: ws, moduleId: 'customers', name: 'Mark', enabled: true, trigger, conditions: [], actions: [{ id: 'a1', type: 'update_record', fieldId: 'stage', value: `by ${ws}` }], createdAt: AT, updatedAt: AT })
const stage = (ws: string, id = 'r1') => useRecordStore.getState().records.find((r) => r.workspaceId === ws && r.id === id)?.data.stage
const count = (ws: string, m: string) => useRecordStore.getState().records.filter((r) => r.workspaceId === ws && r.moduleId === m).length

beforeEach(() => {
  useWorkspaceStore.setState({ currentId: 'a' })
  useModuleStore.setState({ modules: ['a', 'b'].flatMap((w) => [mod(w), orders(w)]) as never })
  useRecordStore.setState({ records: ['a', 'b'].flatMap((w) => [rec(w, 'r1', { name: 'One', email: 'one@example.com', stage: 'new', due: '2026-12-24' }), rec(w, `only_${w}`, { name: `Only ${w}`, stage: 'new' })]) as never })
  useWorkflowStore.setState({ items: [] })
  useDataFlowStore.setState({ items: [] })
  useViewStore.setState({ items: [] })
  useRunStore.setState({ runs: [] })
})

describe.each([['b', 'a'], ['a', 'b']])('work that belongs to workspace %s while a is open', (mine, other) => {
  it('a schedule changes its own records only, and remembers its own time', () => {
    useWorkflowStore.setState({ items: [{ ...wf(other, { type: 'scheduled', everyMinutes: 60 }), enabled: false }, wf(mine, { type: 'scheduled', everyMinutes: 60 })] as never })
    runScheduled(new Date('2026-12-24T10:00:00Z'))
    expect([stage(mine), stage(mine, `only_${mine}`)]).toEqual([`by ${mine}`, `by ${mine}`])
    expect([stage(other), stage(other, `only_${other}`)]).toEqual(['new', 'new'])
    const last = Object.fromEntries(useWorkflowStore.getState().items.map((w) => [w.workspaceId, !!w.lastScheduledAt]))
    expect(last).toEqual({ [mine]: true, [other]: false })
  })
  it('a date trigger changes its own records only', () => {
    useWorkflowStore.setState({ items: [wf(mine, { type: 'date_reached', fieldId: 'due' })] as never })
    runDateTriggers(new Date('2026-12-24T10:00:00Z'))
    expect([stage(mine), stage(other)]).toEqual([`by ${mine}`, 'new'])
  })
  it('a data flow reads and creates in its own workspace only', async () => {
    const link = { id: 'fl', workspaceId: mine, name: 'Order', enabled: true, sourceModuleId: 'customers', targetModuleId: 'orders', trigger: { type: 'record_created' }, conditions: [], action: { type: 'create_linked', mappings: [{ sourceFieldId: 'name', targetFieldId: 'title' }], defaults: {}, sets: [], linkField: { side: 'target', fieldId: 'customer' } }, createdAt: AT, updatedAt: AT }
    useDataFlowStore.setState({ items: [link] as never })
    expect(await runFlowNow(link as never)).toEqual({ ran: 2, total: 2 })
    expect([count(mine, 'orders'), count(other, 'orders')]).toEqual([2, 0])
  })
  it('a write that names its workspace never lands in the other, even when the record is gone there', () => {
    const rs = useRecordStore.getState()
    rs.update('r1', { stage: 'x' }, { ws: mine })
    expect([stage(mine), stage(other)]).toEqual(['x', 'new'])
    expect(rs.update(`only_${other}`, { stage: 'x' }, { ws: mine })).toBeNull()
    expect(stage(other, `only_${other}`)).toBe('new')
    expect(rs.create('customers', { name: 'New' }, { ws: mine }).record?.workspaceId).toBe(mine)
    expect(useModuleStore.getState().modules.filter((m) => m.id === 'customers').map((m) => [m.workspaceId, !!m.counters])).toEqual([['a', mine === 'a'], ['b', mine === 'b']])
  })
})

it('a value that must be unique is compared inside the workspace only', () => {
  const create = (name: string) => useRecordStore.getState().create('customers', { name }).errors
  expect(create('Only b')).toBeUndefined()
  expect(create('Only a')).toBeTruthy()
})

it('a form entry is matched with a record of its own workspace, never with one of another', () => {
  const [a, b] = ['a', 'b'].map((w) => useModuleStore.getState().modules.find((m) => m.id === 'customers' && m.workspaceId === w)!)
  const records = useRecordStore.getState().records
  expect(findByEmailOrPhone(b, records, { email: 'one@example.com' })?.workspaceId).toBe('b')
  expect(findByEmailOrPhone(b, records.filter((r) => r.workspaceId === 'a'), { email: 'one@example.com' })).toBeUndefined()
  expect(findByEmailOrPhone(a, records, { email: 'one@example.com' })?.workspaceId).toBe('a')
})

it('removing a field leaves the views of the other workspace alone', () => {
  const view = (ws: string) => ({ id: `v_${ws}`, workspaceId: ws, moduleId: 'customers', name: 'V', type: 'table', order: 0, config: { filters: [], sorts: [], hiddenFieldIds: ['stage'], fieldOrder: ['stage'] }, createdAt: AT, updatedAt: AT })
  useViewStore.setState({ items: [view('a'), view('b')] as never })
  removeFieldCascade('customers', 'stage')
  expect(useViewStore.getState().items.map((v) => v.config.fieldOrder)).toEqual([[], ['stage']])
  expect(useModuleStore.getState().modules.filter((m) => m.id === 'customers').map((m) => m.fields.some((x) => x.id === 'stage'))).toEqual([false, true])
})

it('a recalculation counts the records of one workspace', async () => {
  expect((await recalculateModule('customers', { yieldFn: async () => {} })).processed).toBe(2)
})
