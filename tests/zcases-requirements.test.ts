import { describe, expect, it } from 'vitest'
import { zPrompt } from './zcases-fixtures'
import { extractRequirements, requirementCoverage, delegatesNames, normalizeBuildText } from '#/genius/build/requirements'

const existing = [{ id: 'customers', name: 'Customers' }, { id: 'deals', name: 'Deals' }, { id: 'tasks', name: 'Tasks' }]
const R = (id: string) => extractRequirements(zPrompt(id), existing)
const names = (id: string) => R(id).modules.map((m) => m.name)
const adds = (id: string) => Object.fromEntries(R(id).fieldAdds.map((f) => [f.module, f.count ?? f.fields]))

describe('requirement list, derived before any operation (Z cases)', () => {
  it('normalises typos and Roman Urdu for matching only', () => {
    expect(normalizeBuildText('3 moduels bnao hr aik me 4 fileds')).toContain('3 modules')
    expect(normalizeBuildText('3 moduels bnao hr aik me 4 fileds')).toContain('each me 4 fields')
  })
  it('counts modules and fields per module', () => {
    for (const [id, m, f] of [['Z02', 5, 6], ['Z07', 4, 5], ['Z08', 3, 4], ['Z29', 3, 4], ['Z37', 3, 4]] as const) {
      const r = R(id)
      expect([id, r.moduleCount, r.fieldsPerModule, r.fieldMode]).toEqual([id, m, f, 'each'])
    }
    const r = extractRequirements('bhai property dealer k lie 5 moduels bna do, har aik me 6 useful fileds, names khud rakhna')
    expect([r.moduleCount, r.fieldsPerModule, r.fieldMode, r.delegatesNames]).toEqual([5, 6, 'each', true])
    expect(r.domain).toMatch(/property dealer/)
  })
  it('keeps every named module, in order', () => {
    expect(names('Z01')).toEqual(['Leads', 'Contacts', 'Deals'])
    expect(names('Z24')).toEqual(['Contacts', 'Companies', 'Deals'])
    expect(names('Z45')).toEqual(['Properties', 'Buyers', 'Owners'])
    expect(names('Z38')).toEqual(['Customers', 'Deals', 'Tasks'])
    expect(names('Z09')).toEqual(['Leads', 'Deals', 'Customers'])
    expect(names('Z27')).toEqual(['Monday'])
    expect(R('Z25').modules.map((m) => m.name)).toEqual(['Leads', 'Deals'])
    expect(R('Z25').extras).toContain('dashboard')
  })
  it('assigns named fields to the right module with no cross-wiring (Z03, Z13, Z14)', () => {
    const z3 = R('Z03').modules
    expect(z3.map((m) => [m.name, m.fields])).toEqual([['Customers', ['Name', 'Email']], ['Orders', ['Order Date', 'Total']]])
    expect(R('Z13').modules.map((m) => [m.name, m.fields])).toEqual([['Leads', ['Email', 'Phone']]])
    expect(R('Z14').modules.map((m) => [m.name, m.fields])).toEqual([['Customers', ['Email', 'Phone', 'Status']]])
  })
  it('adds fields to existing modules, with or without the word "fields" (Z04, Z05, Z06, Z26, Z35, Z36)', () => {
    const four = { Customers: ['Phone', 'City'], Deals: ['Amount', 'Close Date'] }
    expect(adds('Z05')).toEqual(four)
    expect(adds('Z36')).toEqual(four)
    expect(adds('Z04')).toEqual(four)
    expect(adds('Z06')).toEqual({ Customers: ['Status', 'Description', 'Date'] })
    expect(adds('Z26')).toEqual({ Customers: ['Google Sheets URL'] })
    expect(adds('Z35')).toEqual({ Customers: 3, Deals: 4 })
  })
  it('separates delegated names from material decisions', () => {
    for (const id of ['Z01', 'Z02', 'Z07', 'Z08', 'Z09', 'Z10', 'Z12', 'Z30', 'Z35', 'Z37', 'Z43', 'Z45']) expect([id, delegatesNames(zPrompt(id))]).toEqual([id, true])
    for (const id of ['Z03', 'Z05', 'Z14', 'Z16', 'Z22', 'Z26']) expect([id, delegatesNames(zPrompt(id))]).toEqual([id, false])
  })
  it('a negative clause excludes only what it names (Z24, Z43)', () => {
    expect(R('Z24').exclusions).toEqual(['send'])
    expect(R('Z43').exclusions).toEqual(['records'])
  })
  it('is not a design request for record or app actions', () => {
    for (const id of ['Z15', 'Z16', 'Z17', 'Z18', 'Z19', 'Z21', 'Z22', 'Z31', 'Z33', 'Z34', 'Z39', 'Z41', 'Z42', 'Z44']) {
      const r = R(id)
      expect([id, r.moduleCount ?? 0, r.modules.length, r.fieldAdds.length]).toEqual([id, 0, 0, 0])
    }
    expect(extractRequirements('Add Ali to Leads', existing).fieldAdds).toEqual([])
    expect(extractRequirements("Set Ali's phone to 123", existing).fieldAdds).toEqual([])
  })
  it('surfaces contradictory counts as one question', () => {
    expect(extractRequirements('Create 2 modules: Leads, Deals and Contacts').conflicts.length).toBe(1)
  })
})

const field = (label: string, type = 'shortText') => ({ id: label.toLowerCase().replace(/\W+/g, '_'), label, type })
const mod = (name: string, labels: string[]) => ({ id: `m_${name.toLowerCase()}`, op: 'module.create', module: { id: name.toLowerCase(), name, fields: labels.map((l) => field(l)) } })

describe('deterministic requirement coverage before approval', () => {
  it('a one-module answer to Z01 is incomplete, naming the two missing modules', () => {
    const c = requirementCoverage(R('Z01'), [mod('Leads', ['Name', 'Email'])], { modules: [] })
    expect(c.complete).toBe(false)
    expect(c.items.filter((i) => i.status === 'missing').map((i) => i.text)).toEqual(['Module Contacts', 'Module Deals'])
  })
  it('5 × 6 property plan: exact manifest passes; one short module or a sample record fails', () => {
    const r = extractRequirements('bhai property dealer k lie 5 moduels bna do, har aik me 6 useful fileds, names khud rakhna')
    const plan = [
      mod('Owners', ['Owner Name', 'Email', 'Phone', 'City', 'Preferred Contact Method', 'Notes']),
      mod('Properties', ['Property Name', 'Owner', 'Address', 'Property Type', 'Monthly Rent', 'Availability']),
      mod('Tenants', ['Tenant Name', 'Email', 'Phone', 'Monthly Budget', 'Preferred Area', 'Move-in Date']),
      mod('Viewings', ['Viewing Title', 'Property', 'Tenant', 'Viewing Time', 'Status', 'Notes']),
      mod('Leases', ['Lease Reference', 'Property', 'Tenant', 'Start Date', 'End Date', 'Monthly Rent']),
    ]
    expect(requirementCoverage(r, plan, { modules: [] })).toMatchObject({ complete: true, counts: { covered: 6, missing: 0 } })
    const short = plan.map((o, i) => (i === 4 ? { ...o, module: { ...o.module, fields: o.module.fields.slice(0, 5) } } : o))
    expect(requirementCoverage(r, short, { modules: [] }).items.find((i) => i.status !== 'covered')).toMatchObject({ text: 'Leases: 6 fields', evidence: '5 of 6' })
    expect(requirementCoverage(r, plan.slice(0, 4), { modules: [] }).complete).toBe(false)
    expect(requirementCoverage(r, [...plan, { id: 'r', op: 'records.create', moduleId: 'owners', records: [{}] }], { modules: [] }).complete).toBe(false)
  })
  it('Z05 fields must land on the right existing module', () => {
    const shape = { modules: [{ id: 'customers', name: 'Customers', fields: [field('Name')] }, { id: 'deals', name: 'Deals', fields: [field('Title')] }] }
    const fa = (moduleId: string, label: string) => ({ id: `${moduleId}_${label}`, op: 'field.add', moduleId, field: field(label) })
    const good = [fa('customers', 'Phone'), fa('customers', 'City'), fa('deals', 'Amount'), fa('deals', 'Close Date')]
    expect(requirementCoverage(R('Z05'), good, shape).complete).toBe(true)
    const crossed = [fa('customers', 'Phone'), fa('deals', 'City'), fa('deals', 'Amount'), fa('deals', 'Close Date')]
    expect(requirementCoverage(R('Z05'), crossed, shape).items.filter((i) => i.status === 'missing').map((i) => i.text)).toEqual(['Customers › City'])
  })
})
