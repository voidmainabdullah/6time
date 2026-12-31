import { describe, expect, it } from 'vitest'
import { planCore, type CoreDeps } from '#/genius/core/core'
import { checkOps, type WorkspaceShape } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { verifyBuild } from '#/server/genius/buildReport'
import { zPrompt } from './zcases-fixtures'

/** Scripted model, real planner: deterministic coverage must catch what the model leaves out, before approval. */
type F = { id: string; label: string; type: string; relation?: { moduleId: string; cardinality: string } }
const f = (label: string, type = 'shortText'): F => ({ id: label.toLowerCase().replace(/\W+/g, '_'), label, type })
const link = (label: string, moduleId: string): F => ({ ...f(label, 'relationship'), relation: { moduleId, cardinality: 'many-to-one' } })
const mod = (id: string, name: string, fields: F[]): SchemaOp => ({ id: `create_${id}`, op: 'module.create', module: { id, name, fields } } as SchemaOp)
const fieldAdd = (moduleId: string, field: F): SchemaOp => ({ id: `${moduleId}_${field.id}`, op: 'field.add', moduleId, field } as SchemaOp)

const PROPERTY = 'bhai property dealer k lie 5 moduels bna do, har aik me 6 useful fileds, names khud rakhna'
const property5x6 = (): SchemaOp[] => [
  mod('owners', 'Owners', [f('Owner Name'), f('Email', 'email'), f('Phone', 'phone'), f('City'), f('Preferred Contact Method', 'dropdown'), f('Notes', 'longText')]),
  mod('properties', 'Properties', [f('Property Name'), link('Owner', 'owners'), f('Address'), f('Property Type', 'dropdown'), f('Monthly Rent', 'currency'), f('Availability', 'dropdown')]),
  mod('tenants', 'Tenants', [f('Tenant Name'), f('Email', 'email'), f('Phone', 'phone'), f('Monthly Budget', 'currency'), f('Preferred Area'), f('Move-in Date', 'date')]),
  mod('viewings', 'Viewings', [f('Viewing Title'), link('Property', 'properties'), link('Tenant', 'tenants'), f('Viewing Time', 'datetime'), f('Status', 'dropdown'), f('Notes', 'longText')]),
  mod('leases', 'Leases', [f('Lease Reference'), link('Property', 'properties'), link('Tenant', 'tenants'), f('Start Date', 'date'), f('End Date', 'date'), f('Monthly Rent', 'currency')]),
]
const strip = (ops: SchemaOp[]) => ops.map((o) => (o.op === 'module.create' ? { ...o, module: { ...o.module, fields: o.module.fields.map((x) => { const { options: _o, ...rest } = x as F & { options?: unknown }; return rest }) } } : o)) as SchemaOp[]

function deps(shape: WorkspaceShape, script: (fix: string[] | undefined, n: number) => SchemaOp[]) {
  const asked: (string[] | undefined)[] = []
  const d: CoreDeps = { permissions: ['schema.manage', 'workflows.manage', 'records.create'], shape, propose: (async (a: { scope?: { fix?: string[]; allow: readonly string[] } }) => { asked.push(a.scope?.fix); return script(a.scope?.fix, asked.length).filter((o) => !a.scope || a.scope.allow.includes(o.op)) }) as CoreDeps['propose'] }
  return { d, asked }
}
const empty: WorkspaceShape = { modules: [] }
const sales: WorkspaceShape = { modules: [{ id: 'customers', name: 'Customers', fields: [f('Name')] }, { id: 'deals', name: 'Deals', fields: [f('Title')] }] }

describe('Z01: a one-module answer is repaired or marked incomplete before approval', () => {
  const three = [mod('leads', 'Leads', [f('Name'), f('Email')]), mod('contacts', 'Contacts', [f('Name'), f('Phone')]), mod('deals', 'Deals', [f('Title'), f('Amount', 'currency')])]
  it('repaired: the uncovered modules are asked for by name, once, and the full plan comes back', async () => {
    const { d, asked } = deps(empty, (fix) => (fix ? three : [three[0]]))
    const p = await planCore(zPrompt('Z01'), d, checkOps)
    expect(p.issues).toEqual([])
    expect(p.ops.filter((o) => o.op === 'module.create').map((o) => (o as { module: { name: string } }).module.name)).toEqual(['Leads', 'Contacts', 'Deals'])
    expect(asked[1]?.join(' ')).toMatch(/Module Contacts.*Module Deals/)
  })
  it('a model that keeps returning one module (or []) cannot prove completion: plan_incomplete', async () => {
    for (const answer of [[three[0]], []]) {
      const { d } = deps(empty, () => answer)
      const p = await planCore(zPrompt('Z01'), d, checkOps)
      expect(p.issues.map((i) => i.code)).toEqual(['plan_incomplete'])
      expect(p.issues[0].message).toMatch(/Module Contacts/)
    }
  })
})

describe('Z02 / property dealer 5 × 6', () => {
  it('an exact 5 × 6 manifest passes with no clarification and nothing unsolicited', async () => {
    const { d, asked } = deps(empty, () => property5x6())
    const p = await planCore(PROPERTY, d, checkOps)
    expect(p.issues).toEqual([])
    expect(asked.length).toBe(1)
    expect(p.clarify).toBeUndefined()
    expect(p.ops.every((o) => o.op === 'module.create')).toBe(true)
    expect(p.evaluation?.coverage).toMatchObject({ complete: true })
    const mods = p.ops.map((o) => (o as { module: { fields: F[] } }).module)
    expect(mods.map((m) => m.fields.length)).toEqual([6, 6, 6, 6, 6])
  })
  it('a 5 × 5 answer is repaired to 6 each, or blocked with the exact shortfall', async () => {
    const short = () => property5x6().map((o) => ({ ...o, module: { ...(o as { module: object }).module, fields: (o as { module: { fields: F[] } }).module.fields.slice(0, 5) } })) as SchemaOp[]
    const fixed = deps(empty, (fix) => (fix ? property5x6() : short()))
    expect((await planCore(PROPERTY, fixed.d, checkOps)).issues).toEqual([])
    const stuck = deps(empty, () => short())
    const p = await planCore(PROPERTY, stuck.d, checkOps)
    expect(p.issues[0]).toMatchObject({ code: 'plan_incomplete' })
    expect(p.issues[0].message).toMatch(/Owners: 6 fields \(5 of 6\)/)
  })
  it('read-back after approval: 35/35, and a changed module name or field label is a detected mismatch', async () => {
    const ops = strip(property5x6())
    const store = new Map(ops.map((o) => { const m = (o as { module: { id: string; name: string; fields: F[] } }).module; return [m.id, JSON.parse(JSON.stringify(m))] }))
    const repo = { getModule: async (_ws: string, id: string) => { const m = store.get(id); if (!m) throw Object.assign(new Error('nf'), { status: 404 }); return m } } as never
    const done = ops.map((o) => ({ id: o.id, status: 'done' as const }))
    expect((await verifyBuild(repo, 'ws', ops, done as never)).counts).toMatchObject({ planned: 35, built: 35, missing: 0 })
    store.get('properties').name = 'Listings'
    store.get('tenants').fields[3].label = 'Max Budget'
    const r = await verifyBuild(repo, 'ws', ops, done as never)
    expect(r.counts).toMatchObject({ planned: 35, built: 33, missing: 2 })
    expect(r.items.filter((i) => i.status === 'missing').map((i) => i.reason)).toEqual(['it is named "Listings", not "Properties"', 'it is labelled "Max Budget", not "Monthly Budget"'])
    store.get('tenants').fields.splice(5, 1)
    expect((await verifyBuild(repo, 'ws', ops, done as never)).counts.missing).toBe(3)
  })
})

describe('Z05 / Z36 / Z04: fields on two existing modules, no records', () => {
  const four = [fieldAdd('customers', f('Phone', 'phone')), fieldAdd('customers', f('City')), fieldAdd('deals', f('Amount', 'currency')), fieldAdd('deals', f('Close Date', 'date'))]
  for (const id of ['Z04', 'Z05', 'Z36']) it(`${id} is covered by exactly the four field additions`, async () => {
    const { d } = deps(sales, () => four)
    const p = await planCore(zPrompt(id), d, checkOps)
    expect(p.issues).toEqual([])
    expect(p.ops.some((o) => o.op === 'records.create')).toBe(false)
  })
  it('a cross-wired answer (City on Deals) is caught', async () => {
    const crossed = [four[0], fieldAdd('deals', f('City')), four[2], four[3]]
    const { d } = deps(sales, () => crossed)
    const p = await planCore(zPrompt('Z05'), d, checkOps)
    expect(p.issues[0].message).toMatch(/Customers › City/)
  })
  it('Z35: three on Customers and four on Deals, names chosen by Genius', async () => {
    const ops = [...['A', 'B', 'C'].map((x) => fieldAdd('customers', f(`Customer ${x}`))), ...['A', 'B', 'C', 'D'].map((x) => fieldAdd('deals', f(`Deal ${x}`)))]
    const { d } = deps(sales, () => ops)
    expect((await planCore(zPrompt('Z35'), d, checkOps)).issues).toEqual([])
    const { d: d2 } = deps(sales, () => ops.slice(0, 5))
    expect((await planCore(zPrompt('Z35'), d2, checkOps)).issues[0].message).toMatch(/4 new fields on Deals \(2 of 4\)/)
  })
})

describe('Z43 / Z24: exclusions are enforced, other work is kept', () => {
  it('sample records in a "no records" plan are a conflict', async () => {
    const plan = [mod('students', 'Students', [f('Name')]), mod('teachers', 'Teachers', [f('Name')]), mod('classes', 'Classes', [f('Name')]), { id: 'r', op: 'records.create', moduleId: 'students', records: [{ id: 'x', values: { name: 'Ali' } }] } as SchemaOp]
    const { d } = deps(empty, () => plan)
    expect((await planCore(zPrompt('Z43'), d, checkOps)).issues[0].message).toMatch(/No sample records/)
  })
  it('"do not send emails" still proposes all three named modules', async () => {
    const plan = [mod('contacts', 'Contacts', [f('Name')]), mod('companies', 'Companies', [f('Name')]), mod('deals', 'Deals', [f('Title')])]
    const { d } = deps(empty, () => plan)
    expect((await planCore(zPrompt('Z24'), d, checkOps)).issues).toEqual([])
  })
})
