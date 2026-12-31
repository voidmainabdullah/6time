import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { InMemoryLedger, type Fact, type LedgerPort } from '#/genius/memory/memstrata'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { memoryLabel, retrieveTurnMemory, subjectsFor } from '#/genius/turn/memory'
import type { TurnEnvelope } from '#/genius/turn/contracts'

/** the planner is stubbed: these tests are about the context a turn is given, not about planning */
const planned = vi.hoisted(() => ({ calls: [] as { request: string }[] }))
vi.mock('#/server/genius/execute', async (orig) => ({
  ...(await orig<typeof import('#/server/genius/execute')>()),
  handleGeniusExecute: vi.fn(async (_deps: unknown, body: { request: string }) => { planned.calls.push(body); return { ok: true, route: 'read', lifecycle: 'answered', response: 'ok' } }),
}))
vi.mock('#/server/execution/wiring', () => ({ grantDeps: () => ({ grants: {}, secret: 'x' }), runtimeDeps: () => ({}), checkpointerFor: () => undefined }))
const { contextForPropose } = await import('#/server/genius/contextual')
const { handleTurn, memorySourceFor } = await import('#/server/genius/turn')

const SCHEMA = { modules: [{ id: 'deals', name: 'Deals', fields: [] }, { id: 'contacts', name: 'Contacts', fields: [] }] }
async function seeded() {
  const l = new InMemoryLedger()
  await l.assert('ws1', { subject: 'module:deals', predicate: 'requirement:currency', value: 'EUR', kind: 'requirement', source: 'user' })
  await l.assert('ws1', { subject: 'workspace', predicate: 'preference:tone', value: 'formal', kind: 'preference', source: 'user' })
  await l.assert('ws1', { subject: 'module:contacts', predicate: 'decision:dedupe', value: 'by email', kind: 'decision' })
  await l.assert('ws2', { subject: 'module:deals', predicate: 'requirement:currency', value: 'GBP-OTHER-TENANT', kind: 'requirement' })
  return l
}

describe('retrieveTurnMemory: optional, tenant-scoped, bounded, never throws', () => {
  it('returns the facts about the workspace and the modules the request names, as a memory (data, not instructions) source', async () => {
    const m = await retrieveTurnMemory({ ledger: await seeded(), workspaceId: 'ws1', request: 'what currency do my deals use?', schema: SCHEMA })
    expect(m.status).toBe('ok')
    expect(m.facts.join('\n')).toContain('EUR')
    expect(m.facts.join('\n')).toContain('formal')
    expect(m.facts.join('\n')).not.toContain('by email') // contacts were not named
    expect(m.sources).toEqual([expect.objectContaining({ source: 'ledger', trust: 'memory' })])
    expect(memoryLabel(m)).toBe('memory: 2 facts')
  })
  it('names no module: every module is in play (still only this workspace)', async () => {
    expect(subjectsFor('summarise everything', SCHEMA)).toEqual(['workspace', 'module:deals', 'module:contacts'])
    const m = await retrieveTurnMemory({ ledger: await seeded(), workspaceId: 'ws1', request: 'summarise everything', schema: SCHEMA })
    expect(m.facts).toHaveLength(3)
  })
  it('another tenant\'s facts never come back, even from a ledger that leaks them', async () => {
    const real = await seeded()
    const leaky: LedgerPort = { ...real, query: async () => [...(await real.query('ws1')), ...(await real.query('ws2'))] as Fact[], assert: real.assert.bind(real), retract: real.retract.bind(real), history: real.history.bind(real) }
    const m = await retrieveTurnMemory({ ledger: leaky, workspaceId: 'ws1', request: 'deals', schema: SCHEMA })
    expect(m.facts.join('\n')).not.toContain('OTHER-TENANT')
  })
  it('no ledger (missing server key) is "off", with the reason, and no facts', async () => {
    const src = memorySourceFor({ config: { serviceRoleKey: '' } } as never)
    expect(src.ledger).toBeUndefined()
    expect(src.disabledReason).toMatch(/SUPABASE_SERVICE_ROLE_KEY/)
    const m = await retrieveTurnMemory({ ...src, workspaceId: 'ws1', request: 'x' })
    expect(m).toMatchObject({ status: 'disabled', facts: [], sources: [] })
    expect(memoryLabel(m)).toMatch(/^memory off \(SUPABASE_SERVICE_ROLE_KEY/)
  })
  it('a slow ledger times out instead of holding the turn; a failing one degrades without leaking its error', async () => {
    const slow: LedgerPort = { ...new InMemoryLedger(), query: () => new Promise(() => {}) } as never
    const t0 = Date.now()
    const a = await retrieveTurnMemory({ ledger: slow, workspaceId: 'ws1', request: 'x', timeoutMs: 30 })
    expect(a.status).toBe('timeout')
    expect(Date.now() - t0).toBeLessThan(1000)
    const broken: LedgerPort = { ...new InMemoryLedger(), query: async () => { throw new Error('connection refused password=hunter2') } } as never
    const b = await retrieveTurnMemory({ ledger: broken, workspaceId: 'ws1', request: 'x' })
    expect(b.status).toBe('unavailable')
    expect(JSON.stringify(b)).not.toContain('hunter2')
  })
})

describe('the canonical path: handleTurn retrieves memory once and every READ / MUTATE / FULL turn gets it', () => {
  const ctx = (permissions: string[] = []) => ({ userId: 'u1', config: { ai: { apiKey: '', model: '' } }, repo: { listWorkspaces: async () => [{ id: 'ws1', permissions }], snapshot: async () => SCHEMA } }) as never
  const text = (t: string): TurnEnvelope => ({ surface: 'studio', workspaceId: 'ws1', input: { type: 'text', text: t } })
  const opts = (ledger?: LedgerPort, extra: object = {}) => ({ execs: new ExecutionManager({ store: new MemoryExecs() }), idempotency: new MemoryIdempotency(), memory: ledger ? { ledger } : { disabledReason: 'test: off' }, ...extra })
  beforeEach(() => { planned.calls.length = 0 })

  it('the retrieved facts enter the ContextAssembler as one memory source, and the context stage says so', async () => {
    const stages: string[] = []
    const r = await handleTurn(ctx(), text('show my deals by stage'), opts(await seeded(), { onStage: (s: { detail?: string }) => s.detail && stages.push(s.detail) }))
    expect(r.capability).toBe('studio.propose')
    expect(r.context.sources).toContain('memory:ledger')
    expect(stages.at(-1)).toBe('2 modules · memory: 2 facts')
    expect(planned.calls).toHaveLength(1)
  })
  it('memory off or failing: the turn still runs, and the context records why memory is missing', async () => {
    const off = await handleTurn(ctx(), text('show my deals by stage'), opts(undefined))
    expect(off.context.dropped).toContain('memory:disabled')
    const broken: LedgerPort = { ...new InMemoryLedger(), query: async () => { throw new Error('down') } } as never
    const failed = await handleTurn(ctx(), text('show my deals by stage'), opts(broken))
    expect(failed.context.dropped).toContain('memory:unavailable')
    expect(planned.calls).toHaveLength(2)
  })
  it('nothing is read from memory for someone who is not a member of the workspace', async () => {
    const query = vi.fn(async () => [])
    const outsider = { userId: 'u9', config: {}, repo: { listWorkspaces: async () => [], snapshot: async () => SCHEMA } } as never
    await expect(handleTurn(outsider, text('show my deals'), opts({ ...new InMemoryLedger(), query } as never))).rejects.toMatchObject({ status: 404 })
    expect(query).not.toHaveBeenCalled()
  })
  it('a capability addressed by name (approve, status...) does not read memory', async () => {
    const query = vi.fn(async () => [])
    await handleTurn(ctx(), { surface: 'studio', workspaceId: 'ws1', input: { type: 'capability', capability: 'agent.list', args: {} } }, opts({ ...new InMemoryLedger(), query } as never))
    expect(query).not.toHaveBeenCalled()
  })
  it('the planner uses the facts the turn already retrieved and does not query the ledger a second time', async () => {
    const query = vi.fn(async () => [])
    const c = await contextForPropose({ request: 'add a currency field to deals', shape: { modules: [] } }, { ledger: { ...new InMemoryLedger(), query } as never, facts: ['module:deals · requirement:currency: EUR (since 2026-12-01, by user)'], workspaceId: 'ws1', taskId: 't' })
    expect(query).not.toHaveBeenCalled()
    expect(c.facts).toBe(1)
    expect(c.request).toContain('EUR')
  })
})
