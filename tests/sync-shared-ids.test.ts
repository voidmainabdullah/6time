// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/** Two workspaces of one account whose module (and a record) carry the same id, as Genius makes them. Neither may touch the other. */
const h = vi.hoisted(() => ({ call: (async () => ({})) as (b: Record<string, unknown>) => Promise<unknown> }))
vi.mock('#/crm/sync/api', async (orig) => ({ ...(await orig<object>()), crmCall: (b: Record<string, unknown>) => h.call(b), kickOutbox: () => {} }))
vi.mock('#/genius/auth/authStore', async (orig) => ({
  ...(await orig<object>()),
  isSupabaseConfigured: () => true,
  getSupabase: () => ({ channel: () => { const ch = { on: () => ch, subscribe: () => ch, unsubscribe: () => {} }; return ch } }),
}))

import { _resetSyncForTests, pullWorkspace, startSync, syncNow, useSyncStore } from '#/crm/sync/engine'
import { deleteModule } from '#/services/moduleService'
import { useModuleStore } from '#/stores/moduleStore'
import { useRecordStore } from '#/stores/recordStore'
import { currentFirst, keepCurrentFirst, meant } from '#/stores/scope'
import { useWorkspaceStore } from '#/stores/workspaceStore'

const AT = '2026-01-01T00:00:00Z'
const space = (id: string) => ({ id, name: id, kind: 'project', isPersonal: false, version: 1, createdAt: AT, updatedAt: AT })
const mod = (ws: string) => ({ id: 'customers', workspaceId: ws, name: `Customers ${ws}`, fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }], settings: {}, version: 1, createdAt: AT, updatedAt: AT })
const rec = (ws: string) => ({ id: 'r1', workspaceId: ws, moduleId: 'customers', data: { name: `from ${ws}` }, version: 1, archived: false, deletedAt: null, createdAt: AT, updatedAt: AT })
let writes: { ws: string; op: string; id: string; data?: unknown }[]
let stop: () => void

beforeEach(async () => {
  _resetSyncForTests()
  writes = []
  h.call = async (b) => {
    const ws = String(b.workspaceId)
    if (b.op === 'workspaces.list') return { workspaces: [space('a'), space('b')] }
    if (b.op === 'snapshot') return { snapshot: { workspace: space(ws), modules: [mod(ws)], objects: [], records: [rec(ws)], nextCursor: null, feedCursor: 0 } }
    if (b.op === 'changes') return { changes: [] }
    if (b.op === 'write') return { results: (b.items as { type?: string; op?: string; id: string; data?: unknown }[]).map((i, index) => { writes.push({ ws, op: i.op ?? i.type ?? '', id: i.id, data: i.data }); return { index, ok: true, value: { version: 2 } } }) }
    return {}
  }
  useModuleStore.setState({ modules: [] })
  useRecordStore.setState({ records: [] })
  useWorkspaceStore.setState({ workspaces: [], currentId: null })
  stop = keepCurrentFirst([
    { get: () => useModuleStore.getState().modules, put: (l) => useModuleStore.setState({ modules: l as never }), subscribe: useModuleStore.subscribe },
    { get: () => useRecordStore.getState().records, put: (l) => useRecordStore.setState({ records: l as never }), subscribe: useRecordStore.subscribe },
  ])
  await startSync()
  await vi.waitFor(() => expect(useSyncStore.getState().mode).toBe('online'), { timeout: 3000 })
  await pullWorkspace('a')
  await pullWorkspace('b')
})
afterEach(() => { stop(); _resetSyncForTests() })

const mods = () => useModuleStore.getState().modules.map((m) => `${m.workspaceId}:${m.name}`).sort()
const names = () => Object.fromEntries(useRecordStore.getState().records.map((r) => [r.workspaceId, r.data.name]))

it('loading the second workspace leaves the first one whole, and nothing is deleted on the server', async () => {
  expect(mods()).toEqual(['a:Customers a', 'b:Customers b'])
  expect(names()).toEqual({ a: 'from a', b: 'from b' })
  await syncNow()
  expect(writes).toEqual([])
})

it('an edit goes to the open workspace only', async () => {
  for (const ws of ['a', 'b']) {
    writes = []
    useWorkspaceStore.setState({ currentId: ws })
    expect(useModuleStore.getState().modules.find((m) => m.id === 'customers')?.workspaceId).toBe(ws)
    useRecordStore.getState().update('r1', { name: `edited ${ws}` })
    await syncNow()
    expect(writes.filter((w) => w.id === 'r1').map((w) => w.ws)).toEqual([ws])
    expect(writes.some((w) => w.op.endsWith('delete'))).toBe(false)
  }
  expect(names()).toEqual({ a: 'edited a', b: 'edited b' })
})

it('a new record, a rename and a deletion stay in the open workspace', async () => {
  useWorkspaceStore.setState({ currentId: 'b' })
  expect(useRecordStore.getState().create('customers', { name: 'New' }).record?.workspaceId).toBe('b')
  useModuleStore.getState().update('customers', { name: 'Renamed' })
  expect(mods()).toEqual(['a:Customers a', 'b:Renamed'])
  useRecordStore.getState().softDelete(['r1'])
  expect(useRecordStore.getState().records.find((r) => r.id === 'r1' && r.workspaceId === 'a')?.deletedAt).toBeFalsy()
  deleteModule('customers')
  expect(mods()).toEqual(['a:Customers a'])
  expect(names()).toEqual({ a: 'from a' })
  await syncNow()
  expect(writes.map((w) => `${w.ws} ${w.op} ${w.id}`)).toEqual(['b module.delete customers'])
})

it('order and meaning of ids', () => {
  const l = [{ id: 'x', workspaceId: 'a' }, { id: 'x', workspaceId: 'b' }, { id: 'y', workspaceId: 'a' }]
  expect(currentFirst(l, 'a')).toEqual([l[0], l[2], l[1]])
  const ordered = currentFirst(l, 'b')
  expect(ordered[0]).toBe(l[1])
  expect(currentFirst(ordered, 'b')).toBe(ordered)
  expect([...meant(l, ['x', 'y'], 'b')]).toEqual([l[1], l[2]])
})
