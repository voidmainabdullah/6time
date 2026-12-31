import { describe, expect, it } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { isExactly } from '#/genius/build/simpleFields'
import { CrmRepository } from '#/server/crm/repository'
import { workLane } from '#/server/genius/chatLane'
import { Behind, journalBehind, readOnce } from '#/server/genius/turnCost'

const db = () => {
  const calls: string[] = []
  let fail = 0
  return { calls, failNext: () => { fail = 1 }, rpc: async (fn: string, args: Record<string, unknown> = {}) => { calls.push(`${fn}${args.p_limit ? `:${args.p_limit}` : ''}`); if (fail) { fail = 0; return { data: null, error: { message: 'down' } } } return { data: { modules: [] }, error: null } } }
}

describe('one reading of the workspace per text turn', () => {
  it('structure is asked for once, without the records', async () => {
    const d = db(); const repo = readOnce(new CrmRepository(d as never))
    await Promise.all([repo.snapshot('w'), repo.snapshot('w', null, 1), repo.snapshot('w')])
    await repo.queryRecords('w', 'm', {})
    await repo.snapshot('w')
    expect(d.calls.filter((c) => c.startsWith('crm_snapshot'))).toEqual(['crm_snapshot:1'])
  })
  it('another workspace is never answered from the first, and a write makes the next read fresh', async () => {
    const d = db(); const repo = readOnce(new CrmRepository(d as never))
    await repo.snapshot('a'); await repo.snapshot('b')
    await repo.call('crm_object_upsert', {}); await repo.snapshot('a')
    expect(d.calls.filter((c) => c.startsWith('crm_snapshot'))).toHaveLength(3)
  })
  it('a read that failed is asked again', async () => {
    const d = db(); const repo = readOnce(new CrmRepository(d as never))
    d.failNext()
    await expect(repo.snapshot('w')).rejects.toThrow()
    await expect(repo.snapshot('w')).resolves.toBeTruthy()
  })
})

describe('the journal behind the answer', () => {
  it('the answer does not wait for it, the entries keep their order, and a repeated request is still recognised', async () => {
    const store = new MemoryExecs(); const slow = new Proxy(store, { get: (t, k) => { const v = Reflect.get(t, k); return k === 'event' || k === 'checkpoint' ? async (...a: unknown[]) => { await new Promise((r) => setTimeout(r, 40)); return (v as (...x: unknown[]) => unknown).apply(t, a) } : typeof v === 'function' ? v.bind(t) : v } })
    const behind = new Behind()
    const m = new ExecutionManager({ store: journalBehind(slow, behind) })
    const t = Date.now()
    const out = await m.run({ workspaceId: 'w', kind: 'turn', ref: 'r1' }, async (c) => { await c.checkpoint({ a: 1 }); return 'answer' })
    expect(Date.now() - t).toBeLessThan(35)
    expect(out).toMatchObject({ state: 'succeeded', value: 'answer' })
    expect((await new ExecutionManager({ store }).run({ workspaceId: 'w', kind: 'turn', ref: 'r1' }, async () => 'twice')).value).toBeUndefined()
    await behind.flush()
    expect((await store.get(out.id))?.state).toBe('succeeded')
    const said = (await store.events(out.id)).map((e) => e.type)
    expect(said.indexOf('start')).toBeLessThan(said.indexOf('checkpoint'))
    expect(said.indexOf('checkpoint')).toBeLessThan(said.indexOf('succeeded'))
  })
  it('a journal that cannot be written does not stop the ones after it', async () => {
    const b = new Behind(); const did: number[] = []
    b.add(async () => { throw new Error('down') }); b.add(async () => did.push(2))
    await b.flush(); expect(did).toEqual([2])
  })
})

describe('no model call where a rule is certain', () => {
  it('plain commands and record questions are routed by rule; the rest is still asked', () => {
    expect(workLane({ text: 'Add a priority field to deals' })).toBe('MUTATE')
    expect(workLane({ text: 'How many deals are won?' })).toBe('READ')
    for (const text of ['hello, how are you?', 'what do you think about dashboards?', 'thanks']) expect(workLane({ text })).toBeNull()
    expect(workLane({ text: 'Add a priority field to deals', discussOnly: true })).toBeNull()
  })
  it('a plan is only left unjudged when it is exactly what was written', () => {
    const want = [{ moduleId: 'deals', label: 'Phone', type: 'phone' }]
    const op = { op: 'field.add', id: 'a', moduleId: 'deals', field: { id: 'phone', label: 'Phone', type: 'phone' } }
    expect(isExactly([op], want)).toBe(true)
    expect(isExactly([op, { op: 'object.delete' } as unknown as typeof op], want)).toBe(false)
    expect(isExactly([{ ...op, moduleId: 'tasks' } as typeof op], want)).toBe(false)
    expect(isExactly([], want)).toBe(false)
  })
})
