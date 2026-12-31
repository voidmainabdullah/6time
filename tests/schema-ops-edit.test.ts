import { describe, expect, it } from 'vitest'
import { SchemaOp, compileSchemaOps, riskOf } from '#/server/genius/schemaOps'

describe('the AI can change and remove what already exists', () => {
  const ok = (o: unknown) => SchemaOp.safeParse(o).success
  it('accepts edit, remove and switch operations', () => {
    expect(ok({ id: 'a', op: 'module.update', moduleId: 'deals', patch: { name: 'Opportunities' } })).toBe(true)
    expect(ok({ id: 'b', op: 'field.update', moduleId: 'deals', fieldId: 'value', patch: { label: 'Deal value', required: true } })).toBe(true)
    expect(ok({ id: 'c', op: 'object.update', kind: 'form', objectId: 'f1', patch: { name: 'Intake' } })).toBe(true)
    expect(ok({ id: 'd', op: 'object.delete', kind: 'dashboard', objectId: 'd1' })).toBe(true)
    expect(ok({ id: 'e', op: 'workflow.enable', workflowId: 'w1', enabled: true })).toBe(true)
  })
  it('rejects unknown kinds (a module is never deleted by the AI)', () => {
    expect(ok({ id: 'y', op: 'object.delete', kind: 'module', objectId: 'm' })).toBe(false)
  })
  it('marks removals, archiving and switching on as high risk and needs the matching permission', () => {
    const ops = [
      SchemaOp.parse({ id: 'd', op: 'object.delete', kind: 'workflow', objectId: 'w1' }),
      SchemaOp.parse({ id: 'e', op: 'workflow.enable', workflowId: 'w1', enabled: true }),
      SchemaOp.parse({ id: 'a', op: 'module.update', moduleId: 'deals', patch: { archived: true } }),
    ]
    expect(ops.map(riskOf)).toEqual(['high', 'high', 'high'])
    expect(compileSchemaOps(ops, 'ws')[0].permissions).toEqual(['workflows.manage'])
  })
})

import { typeChangeAllowed } from '#/server/genius/schemaOps'
describe('data flows and field types', () => {
  it('edits and removes a data flow, with the whole new definition', () => {
    const flow = { id: 'f1', name: 'Sync stage', source: { objectId: 'deals', fieldId: 'stage' }, target: { objectId: 'companies', fieldId: 'status' }, path: [], trigger: { type: 'field.changed' }, value: { kind: 'copy' } }
    expect(SchemaOp.safeParse({ id: 'u', op: 'dataflow.update', flowId: 'f1', flow }).success).toBe(true)
    expect(SchemaOp.safeParse({ id: 'r', op: 'dataflow.delete', flowId: 'f1' }).success).toBe(true)
    const [del] = compileSchemaOps([SchemaOp.parse({ id: 'r', op: 'dataflow.delete', flowId: 'f1' })], 'ws')
    expect(del.risk).toBe('high')
    expect(del.permissions).toEqual(['workflows.manage'])
  })
  it('lets a type change only inside a family whose stored values stay valid', () => {
    expect(typeChangeAllowed('shortText', 'longText')).toBe(true)
    expect(typeChangeAllowed('number', 'currency')).toBe(true)
    expect(typeChangeAllowed('dropdown', 'radio')).toBe(true)
    expect(typeChangeAllowed('shortText', 'number')).toBe(false)
    expect(typeChangeAllowed('relationship', 'shortText')).toBe(false)
    expect(typeChangeAllowed('date', 'yesNo')).toBe(false)
  })
  it('a type change is a high-risk operation', () => {
    expect(riskOf(SchemaOp.parse({ id: 't', op: 'field.update', moduleId: 'deals', fieldId: 'value', patch: { type: 'currency' } }))).toBe('high')
  })
})

import { needsFullAccess } from '#/server/genius/schemaOps'
describe('what needs the Full access switch', () => {
  const p = (o: unknown) => needsFullAccess(SchemaOp.parse(o))
  it('removing, archiving, type changes and switching on or off need it', () => {
    expect(p({ id: 'a', op: 'object.delete', kind: 'form', objectId: 'f' })).toBeTruthy()
    expect(p({ id: 'b', op: 'dataflow.delete', flowId: 'f' })).toBeTruthy()
    expect(p({ id: 'c', op: 'module.update', moduleId: 'm', patch: { archived: true } })).toBeTruthy()
    expect(p({ id: 'd', op: 'field.update', moduleId: 'm', fieldId: 'f', patch: { type: 'currency' } })).toBeTruthy()
    expect(p({ id: 'e', op: 'workflow.enable', workflowId: 'w', enabled: true })).toBeTruthy()
    expect(p({ id: 'f', op: 'dataflow.activate', flowId: 'x' })).toBeTruthy()
  })
  it('creating and editing never need it', () => {
    expect(p({ id: 'a', op: 'module.update', moduleId: 'm', patch: { name: 'Accounts' } })).toBeNull()
    expect(p({ id: 'b', op: 'field.update', moduleId: 'm', fieldId: 'f', patch: { label: 'Value' } })).toBeNull()
    expect(p({ id: 'c', op: 'object.update', kind: 'view', objectId: 'v', patch: { name: 'All' } })).toBeNull()
    expect(p({ id: 'd', op: 'module.create', module: { id: 'x', name: 'X', fields: [] } })).toBeNull()
  })
})

describe('copy, reorder, calculations, links, bulk records', () => {
  const ok = (o: unknown) => SchemaOp.safeParse(o).success
  const gate = (o: unknown) => needsFullAccess(SchemaOp.parse(o))
  it('accepts the new operations', () => {
    expect(ok({ id: 'a', op: 'object.clone', kind: 'dashboard', objectId: 'd1', newId: 'd2', name: 'Copy' })).toBe(true)
    expect(ok({ id: 'b', op: 'module.clone', moduleId: 'deals', newId: 'deals_2', name: 'Deals 2' })).toBe(true)
    expect(ok({ id: 'c', op: 'module.update', moduleId: 'deals', patch: { order: 0 } })).toBe(true)
    expect(ok({ id: 'd', op: 'field.update', moduleId: 'deals', fieldId: 'total', patch: { expression: '{value} * 2', resultType: 'currency' } })).toBe(true)
    expect(ok({ id: 'e', op: 'field.update', moduleId: 'contacts', fieldId: 'company', patch: { relation: { moduleId: 'accounts' } } })).toBe(true)
    expect(ok({ id: 'f', op: 'records.bulk', moduleId: 'tasks', where: [{ field: 'status', op: 'equals', value: 'open' }], action: 'update', set: { status: 'done' } })).toBe(true)
    expect(ok({ id: 'g', op: 'records.bulk', moduleId: 'contacts', action: 'update', replace: { fieldId: 'name', find: 'Mr.', with: '' } })).toBe(true)
    expect(ok({ id: 'h', op: 'records.bulk', moduleId: 'contacts', action: 'purge' })).toBe(false) // no permanent delete for the AI
  })
  it('bulk record changes, re-pointing a link and publishing a form need Full access; copying and reordering do not', () => {
    expect(gate({ id: 'a', op: 'records.bulk', moduleId: 'm', action: 'archive' })).toBeTruthy()
    expect(gate({ id: 'b', op: 'field.update', moduleId: 'm', fieldId: 'f', patch: { relation: { moduleId: 'x' } } })).toBeTruthy()
    expect(gate({ id: 'c', op: 'object.update', kind: 'form', objectId: 'f', patch: { published: true } })).toBeTruthy()
    expect(gate({ id: 'd', op: 'object.update', kind: 'form', objectId: 'f', patch: { published: false } })).toBeNull()
    expect(gate({ id: 'e', op: 'object.clone', kind: 'view', objectId: 'v', newId: 'v2', name: 'V2' })).toBeNull()
    expect(gate({ id: 'f', op: 'module.update', moduleId: 'm', patch: { order: 2 } })).toBeNull()
  })
  it('a bulk change is high risk and needs the records permission', () => {
    const [a] = compileSchemaOps([SchemaOp.parse({ id: 'a', op: 'records.bulk', moduleId: 'm', action: 'update', set: { s: 1 } })], 'ws')
    expect(a.risk).toBe('high'); expect(a.permissions).toEqual(['records.update'])
  })
})

describe('roll back a data flow and merge duplicates', () => {
  it('accepts both, and merging needs Full access', () => {
    expect(SchemaOp.safeParse({ id: 'a', op: 'dataflow.restore', flowId: 'f1' }).success).toBe(true)
    expect(SchemaOp.safeParse({ id: 'b', op: 'dataflow.restore', flowId: 'f1', version: 2 }).success).toBe(true)
    const d = SchemaOp.parse({ id: 'c', op: 'records.dedupe', moduleId: 'contacts', matchFieldId: 'email' })
    expect(needsFullAccess(d)).toBeTruthy()
    expect(riskOf(d)).toBe('high')
    expect(needsFullAccess(SchemaOp.parse({ id: 'd', op: 'dataflow.restore', flowId: 'f1' }))).toBeNull()
  })
})

describe('editing a data flow keeps what is not mentioned', () => {
  it('accepts a partial edit', () => {
    expect(SchemaOp.safeParse({ id: 'u', op: 'dataflow.update', flowId: 'f1', flow: { value: { kind: 'constant', value: 'churned' } } }).success).toBe(true)
  })
})

describe('an activation comes after the edit of the same flow', () => {
  it('orders dataflow.activate after dataflow.update', () => {
    const acts = compileSchemaOps([SchemaOp.parse({ id: 'on', op: 'dataflow.activate', flowId: 'f1' }), SchemaOp.parse({ id: 'edit', op: 'dataflow.update', flowId: 'f1', flow: { name: 'x' } })], 'ws')
    expect(acts.find((a) => a.id === 'on')!.dependsOn).toContain('edit')
  })
})
