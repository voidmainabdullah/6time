import { describe, expect, it } from 'vitest'
import { executePlan, layers } from '#/genius/plan/dag'
import { checkOps, type WorkspaceShape } from '#/server/genius/propose'
import { compileSchemaOps, type SchemaOp } from '#/server/genius/schemaOps'

// Steps run side by side unless one waits for another. These are the pairs where the order changes what is left in the workspace.

const shape = { modules: [{ id: 'leads', name: 'Leads', fields: [{ id: 'old_phone', label: 'Old phone', type: 'text' }, { id: 'phone', label: 'Phone', type: 'text' }, { id: 'stage', label: 'Stage', type: 'status' }] }] } as unknown as WorkspaceShape
const ops = (list: unknown[]) => list as SchemaOp[]
const bulk = (id: string, more: Record<string, unknown> = {}) => ({ id, op: 'records.bulk', moduleId: 'leads', where: [], action: 'update', set: { stage: 'open' }, ...more })
const del = { id: 'drop', op: 'field.delete', moduleId: 'leads', fieldId: 'old_phone' }
const deps = (list: unknown[], id: string) => compileSchemaOps(ops(list), 'w1').find((a) => a.id === id)!.dependsOn

describe('the order of steps that touch the same data', () => {
  it('a field is deleted only after every step that still uses it, wherever the plan lists it', () => {
    const uses = bulk('use', { where: [{ field: 'old_phone', op: 'not_empty' }] })
    expect(deps([uses, del], 'drop')).toEqual(['use'])
    expect(deps([del, uses], 'drop')).toEqual(['use'])
    expect(deps([bulk('other'), del], 'drop')).toEqual([])
  })

  it('if the step that uses the field fails, the field is not deleted', async () => {
    const plan = compileSchemaOps(ops([del, bulk('use', { where: [{ field: 'old_phone', op: 'not_empty' }] })]), 'w1')
    const ran: string[] = []
    const res = await executePlan(plan, { run: async (a) => { ran.push(a.id); if (a.id === 'use') throw new Error('database said no'); return {} } })
    expect(ran).toEqual(['use'])
    expect(Object.fromEntries(res.map((r) => [r.id, r.status]))).toEqual({ use: 'failed', drop: 'blocked' })
  })

  it('replacing a field with one of the same id deletes first and adds after, and is not a cycle', () => {
    const add = { id: 'again', op: 'field.add', moduleId: 'leads', field: { id: 'old_phone', label: 'Old phone', type: 'number' } }
    for (const list of [[del, add], [del, { ...add, dependsOn: ['drop'] }], [add, del]]) expect(layers(compileSchemaOps(ops(list), 'w1')).map((l) => l.map((a) => a.id))).toEqual([['drop'], ['again']])
  })

  it('changes to many records of one module run in the order the plan lists them; new records alone stay side by side', () => {
    const create = (id: string) => ({ id, op: 'records.create', moduleId: 'leads', records: [{ id: `r_${id}`, values: { phone: '1' } }] })
    expect(deps([create('a'), bulk('b'), { id: 'c', op: 'records.dedupe', moduleId: 'leads', matchFieldId: 'phone' }], 'b')).toEqual(['a'])
    expect(deps([create('a'), bulk('b'), { id: 'c', op: 'records.dedupe', moduleId: 'leads', matchFieldId: 'phone' }], 'c')).toEqual(['a', 'b'])
    expect(deps([create('a'), create('b')], 'b')).toEqual([])
    // two steps about two different records have nothing to do with each other
    expect(deps([bulk('x', { recordId: 'r1' }), bulk('y', { recordId: 'r2' })], 'y')).toEqual([])
    expect(deps([bulk('x', { recordId: 'r1' }), bulk('y', { recordId: 'r1' })], 'y')).toEqual(['x'])
  })

  it('a field that is changed and written in one plan follows the listed order', () => {
    const edit = { id: 'edit', op: 'field.update', moduleId: 'leads', fieldId: 'stage', patch: { label: 'Status' } }
    expect(deps([edit, bulk('set')], 'set')).toEqual(['edit'])
    expect(deps([bulk('set'), edit], 'edit')).toEqual(['set'])
  })

  it('an order the plan states itself is kept and never turned into a cycle', () => {
    const list = [{ ...bulk('first'), dependsOn: ['second'] }, bulk('second')]
    expect(layers(compileSchemaOps(ops(list), 'w1')).map((l) => l.map((a) => a.id))).toEqual([['second'], ['first']])
  })
})

describe('a plan that cannot work is refused before approval', () => {
  it('a new link field to a module that is neither there nor planned', () => {
    const link = { id: 'link', op: 'field.add', moduleId: 'leads', field: { id: 'company', label: 'Company', type: 'relation', relation: { moduleId: 'companies' } } }
    expect(checkOps(ops([link]), shape).map((i) => i.code)).toEqual(['proposal_unknown_module'])
    expect(checkOps(ops([link, { id: 'm', op: 'module.create', module: { id: 'companies', name: 'Companies', fields: [{ id: 'name', label: 'Name', type: 'text' }] } }]), shape)).toEqual([])
  })
})
