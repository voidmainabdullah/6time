import { describe, expect, it } from 'vitest'
import { catalogFor, findPath, normalizeFlowOps, type ShapeModule } from '#/server/genius/flowPlan'
import { proposeOps, checkOps } from '#/server/genius/propose'
import { withOps } from '#/genius/core/core'
import type { SchemaOp } from '#/server/genius/schemaOps'

const f = (id: string, label: string, type = 'shortText', extra: Record<string, unknown> = {}) => ({ id, label, type, ...extra })
const opt = (...ids: string[]) => ids.map((id) => ({ id, label: id.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) }))
const MODULES: ShapeModule[] = [
  { id: 'leads', name: 'Leads', fields: [f('name', 'Name'), f('status', 'Lead Status', 'dropdown', { options: opt('new', 'qualified', 'lost') }), f('contact', 'Contact', 'relationship', { relation: { moduleId: 'contacts', cardinality: 'many-to-one' } })] },
  { id: 'contacts', name: 'Contacts', fields: [f('name', 'Name'), f('lifecycle', 'Lifecycle Stage', 'dropdown', { options: opt('subscriber', 'sales_qualified', 'customer') }), f('note', 'Note')] },
  { id: 'deals', name: 'Deals', fields: [f('title', 'Title'), f('stage', 'Stage', 'dropdown', { options: opt('open', 'won') })] },
]
const flow = (over: Record<string, unknown> = {}): SchemaOp => ({ id: 'op_flow', op: 'dataflow.create', flow: { id: 'lead_to_contact', name: 'Lead status to contact lifecycle', source: { objectId: 'leads', fieldId: 'status' }, target: { objectId: 'contacts', fieldId: 'lifecycle' }, ...over } } as never)

describe('data flows between modules are made right before they are offered', () => {
  it('finds the relationship path itself (the model only names the two fields)', () => {
    const { ops, reports } = normalizeFlowOps([flow({ value: { kind: 'constant', value: 'sales_qualified' }, conditions: [{ fieldId: 'status', op: 'equals', value: 'Qualified' }] })], MODULES)
    expect(reports[0].errors).toEqual([])
    const fl = (ops[0] as Extract<SchemaOp, { op: 'dataflow.create' }>).flow
    expect(fl.path).toEqual([{ fieldId: 'contact', objectId: 'contacts', direction: 'forward' }])
    // the label the user said ("Qualified") became the option id the engine stores
    expect(fl.conditions).toEqual([{ fieldId: 'status', op: 'equals', value: 'qualified' }])
  })
  it('works without a condition (the target simply follows the source) and with a value map', () => {
    // no condition, same field type on both sides: a plain copy is valid and needs no map
    const same: ShapeModule[] = MODULES.map((m) => (m.id === 'contacts' ? { ...m, fields: [...m.fields, f('lead_status', 'Latest Lead Status', 'dropdown', { options: opt('new', 'qualified', 'lost') })] } : m))
    const copy = normalizeFlowOps([flow({ target: { objectId: 'contacts', fieldId: 'lead_status' }, value: { kind: 'copy' } })], same)
    expect(copy.reports[0].errors).toEqual([])
    expect((copy.ops[0] as Extract<SchemaOp, { op: 'dataflow.create' }>).flow.conditions).toEqual([])
    const mapped = normalizeFlowOps([flow({ value: { kind: 'map', map: [{ from: 'New', to: 'Subscriber' }, { from: 'Qualified', to: 'Sales Qualified' }] } })], MODULES)
    expect(mapped.reports[0].errors).toEqual([])
    expect((mapped.ops[0] as Extract<SchemaOp, { op: 'dataflow.create' }>).flow.value).toEqual({ kind: 'map', map: [{ from: 'new', to: 'subscriber' }, { from: 'qualified', to: 'sales_qualified' }] })
  })
  it('replaces a wrong path and a wrong field id with the real ones', () => {
    const r = normalizeFlowOps([flow({ source: { objectId: 'leads', fieldId: 'lead_status' }, value: { kind: 'constant', value: 'customer' }, path: [{ fieldId: 'bogus', objectId: 'contacts', direction: 'forward' }] })], MODULES)
    expect(r.reports[0].errors).toEqual([])
    expect(r.reports[0].notes.join(' ')).toMatch(/lead_status.*status/)
    expect((r.ops[0] as Extract<SchemaOp, { op: 'dataflow.create' }>).flow.source.fieldId).toBe('status')
  })
  it('follows a reverse link, and says so plainly when modules are not linked or linked two ways', () => {
    const rev = normalizeFlowOps([flow({ source: { objectId: 'contacts', fieldId: 'lifecycle' }, target: { objectId: 'leads', fieldId: 'status' }, value: { kind: 'constant', value: 'qualified' } })], MODULES)
    expect((rev.ops[0] as Extract<SchemaOp, { op: 'dataflow.create' }>).flow.path).toEqual([{ fieldId: 'contact', objectId: 'leads', direction: 'reverse' }])
    expect(normalizeFlowOps([flow({ target: { objectId: 'deals', fieldId: 'stage' }, value: { kind: 'constant', value: 'won' } })], MODULES).reports[0].errors[0]).toMatch(/not linked by any relationship/)
    const two: ShapeModule[] = [MODULES[0], { ...MODULES[1], fields: [...MODULES[1].fields, f('lead', 'Lead', 'relationship', { relation: { moduleId: 'leads', cardinality: 'many-to-one' } })] }]
    expect(findPath(catalogFor(two, []), 'leads', 'contacts')).toHaveProperty('ambiguous')
  })
  it('reports what the engine rejects (types, unknown options) instead of saving a broken flow', () => {
    expect(normalizeFlowOps([flow({ value: { kind: 'copy' } })], MODULES).reports[0].errors.join(' ')).toMatch(/Type incompatibility|option/i)
    expect(normalizeFlowOps([flow({ value: { kind: 'constant', value: 'not_an_option' } })], MODULES).reports[0].errors.join(' ')).toBeTruthy()
  })
  it('flows into modules the same plan creates work too, and later agents see the links earlier agents made', () => {
    const create: SchemaOp[] = [
      { id: 'm_a', op: 'module.create', module: { id: 'orders', name: 'Orders', fields: [f('status', 'Status', 'dropdown', { options: opt('paid', 'unpaid') }), f('customer', 'Customer', 'relationship', { relation: { moduleId: 'customers', cardinality: 'many-to-one' } })] } } as never,
      { id: 'm_b', op: 'module.create', module: { id: 'customers', name: 'Customers', fields: [f('tier', 'Tier', 'shortText')] } } as never,
      { id: 'fl', op: 'dataflow.create', flow: { id: 'paid_gold', name: 'Paid makes gold', source: { objectId: 'orders', fieldId: 'status' }, target: { objectId: 'customers', fieldId: 'tier' }, value: { kind: 'constant', value: 'gold' }, conditions: [{ fieldId: 'status', op: 'equals', value: 'Paid' }] } } as never,
    ]
    const r = normalizeFlowOps(create, [])
    expect(r.reports[0].errors).toEqual([])
    const seen = withOps({ modules: [] }, create)
    expect(seen.modules.find((m) => m.id === 'orders')!.fields.find((x) => x.id === 'customer')).toMatchObject({ relation: { moduleId: 'customers' } })
    expect(seen.modules.find((m) => m.id === 'orders')!.fields.find((x) => x.id === 'status')).toMatchObject({ options: [{ id: 'paid' }, { id: 'unpaid' }] })
  })
  it('proposeOps refuses a flow that cannot work and tells the agent exactly why; a good one passes', async () => {
    const reply = (ops: unknown[]) => async () => ({ content: JSON.stringify(ops) })
    const good = [{ id: 'f1', op: 'dataflow.create', flow: { id: 'lead_to_contact', name: 'x', source: { objectId: 'leads', fieldId: 'status' }, target: { objectId: 'contacts', fieldId: 'lifecycle' }, value: { kind: 'constant', value: 'sales_qualified' }, conditions: [{ fieldId: 'status', op: 'equals', value: 'qualified' }] } }]
    const ok = await proposeOps({ request: 'x', shape: { modules: MODULES as never }, model: reply(good) })
    expect((ok[0] as Extract<SchemaOp, { op: 'dataflow.create' }>).flow.path).toHaveLength(1)
    const bad = [{ id: 'f2', op: 'dataflow.create', flow: { id: 'x', name: 'x', source: { objectId: 'leads', fieldId: 'status' }, target: { objectId: 'deals', fieldId: 'stage' }, value: { kind: 'copy' } } }]
    await expect(proposeOps({ request: 'x', shape: { modules: MODULES as never }, model: reply(bad) })).rejects.toThrow(/not linked by any relationship/)
    expect(checkOps([], { modules: [] })).toEqual([])
  })
})
