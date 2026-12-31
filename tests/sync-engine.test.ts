// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The sync engine against a small fake server: slow answers, answers that arrive in the wrong order, edits made while a save is under way,
 * and a connection that drops and comes back.
 */
type Row = { id: string; workspaceId: string; moduleId: string; data: Record<string, unknown>; version: number; archived: boolean; deletedAt: null; createdAt: string; updatedAt: string }
const h = vi.hoisted(() => ({ call: (async () => ({})) as (b: Record<string, unknown>) => Promise<unknown>, status: null as null | ((s: string) => void) }))
vi.mock('#/crm/sync/api', async (orig) => ({ ...(await orig<object>()), crmCall: (b: Record<string, unknown>) => h.call(b), kickOutbox: () => {} }))
vi.mock('#/genius/auth/authStore', async (orig) => ({ ...(await orig<object>()), isSupabaseConfigured: () => true, getSupabase: () => ({ channel: () => { const ch = { on: () => ch, subscribe: (f: (s: string) => void) => { h.status = f; return ch }, unsubscribe: () => {} }; return ch } }) }))

import { _resetSyncForTests, pullWorkspace, startSync, syncNow, useSyncStore } from '#/crm/sync/engine'
import { useModuleStore } from '#/stores/moduleStore'
import { useRecordStore } from '#/stores/recordStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'

const AT = '2026-01-01T00:00:00Z'
const ws = { id: 'w', name: 'W', kind: 'project', isPersonal: false, version: 1, createdAt: AT, updatedAt: AT }
const mod = { id: 'm', workspaceId: 'w', name: 'People', fields: [{ id: 'name', name: 'name', label: 'Name', type: 'shortText', order: 0 }, { id: 'city', name: 'city', label: 'City', type: 'shortText', order: 1 }], version: 1, position: 0, deletedAt: null, createdAt: AT, updatedAt: AT }
let rows: Map<string, Row>
let feed: { id: number; entity: string; entityId: string; version: number }[]
let before: ((b: Record<string, unknown>) => Promise<void> | void) | undefined
let after: ((b: Record<string, unknown>, answer: unknown) => Promise<void> | void) | undefined
let seen: string[]
const row = (id: string, data: Record<string, unknown>, version = 1): Row => ({ id, workspaceId: 'w', moduleId: 'm', data, version, archived: false, deletedAt: null, createdAt: AT, updatedAt: AT })
const save = (r: Row) => { rows.set(r.id, r); feed.push({ id: feed.length + 1, entity: 'record', entityId: r.id, version: r.version }) }
const copy = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

const server = async (b: Record<string, unknown>) => {
  seen.push(String(b.op))
  await before?.(b)
  const answer = copy(await (async () => {
    switch (b.op) {
      case 'workspaces.list': return { workspaces: [ws] }
      case 'snapshot': return { snapshot: { workspace: ws, modules: [mod], objects: [], records: [...rows.values()], nextCursor: null, feedCursor: feed.length } }
      case 'changes': return { changes: feed.filter((c) => c.id > Number(b.cursor)) }
      case 'record.get': return { record: rows.get(String(b.id)) }
      case 'write': return { results: (b.items as { op: string; id: string; data: Record<string, unknown>; expectedVersion?: number; moduleId?: string }[]).map((i, index) => {
        const now = rows.get(i.id)
        if (i.op === 'create') { save(row(i.id, i.data)); return { index, ok: true, value: { version: 1 } } }
        if (!now || now.version !== i.expectedVersion) return { index, ok: false, error: { code: 'version_conflict', message: 'changed', status: 409 } }
        save({ ...now, data: { ...now.data, ...i.data }, version: now.version + 1 })
        return { index, ok: true, value: { version: now.version + 1 } }
      }) }
      default: return {}
    }
  })())
  await after?.(b, answer)
  return answer
}
const local = (id: string) => useRecordStore.getState().records.find((r) => r.id === id)
const edit = (id: string, data: Record<string, unknown>) => useRecordStore.setState((s) => ({ records: s.records.map((r) => (r.id === id ? { ...r, data: { ...r.data, ...data } } : r)) }))
const online = () => vi.waitFor(() => expect(useSyncStore.getState().mode).toBe('online'), { timeout: 3000 })
const gates: (() => void)[] = []
const gate = () => { let open = () => {}; const p = new Promise<void>((r) => { open = r }); gates.push(open); return { p, open } }
const calm = () => new Promise((r) => setTimeout(r, 30))

beforeEach(async () => {
  _resetSyncForTests()
  localStorage?.clear?.()
  rows = new Map(); feed = []; seen = []; before = after = undefined
  h.call = server
  useWorkspaceStore.setState({ workspaces: [] }); useModuleStore.setState({ modules: [] }); useRecordStore.setState({ records: [] })
  save(row('r1', { name: 'Ali', city: 'Lahore' }))
  startSync()
  await online()
  await calm()
})
afterEach(async () => { before = after = undefined; for (const open of gates.splice(0)) open(); await calm(); _resetSyncForTests() })

describe('answers that arrive late or in the wrong order', () => {
  it('starts from the saved state', () => expect(local('r1')?.data.city).toBe('Lahore'))

  it('typing on while the first edit is being saved is not a conflict, and the last words win', async () => {
    const g = gate()
    after = async (b) => { if (b.op === 'write') { after = undefined; await g.p } } // saved, but the answer is still on its way
    edit('r1', { city: 'Multan' })
    const first = syncNow()
    await vi.waitFor(() => expect(rows.get('r1')?.version).toBe(2))
    edit('r1', { city: 'Multan Cantt' })
    await pullWorkspace('w') // the live feed reports our own save before its answer is here
    expect(useSyncStore.getState().conflicts).toEqual([])
    g.open(); await first; await syncNow()
    expect(rows.get('r1')?.data.city).toBe('Multan Cantt')
    expect(local('r1')?.data.city).toBe('Multan Cantt')
    expect(useSyncStore.getState().conflicts).toEqual([])
  })

  it('a save whose answer was lost is recognised after reconnecting, also when more was typed since', async () => {
    after = (b) => { if (b.op === 'write') { after = undefined; throw new Error('connection reset') } }
    edit('r1', { city: 'Multan' })
    await syncNow()
    expect(useSyncStore.getState().mode).toBe('offline')
    edit('r1', { name: 'Ali Raza' })
    await syncNow(); await syncNow()
    expect(useSyncStore.getState().conflicts).toEqual([])
    expect(rows.get('r1')?.data).toEqual({ name: 'Ali Raza', city: 'Multan' })
  })

  it('an old full read never puts back an older value or removes a record saved meanwhile', async () => {
    const g = gate()
    // a burst elsewhere makes the page read everything again
    for (let i = 0; i < 210; i++) save(row(`x${i}`, { name: `X${i}` }))
    after = async (b) => { if (b.op === 'snapshot') { after = undefined; await g.p } }
    const reading = pullWorkspace('w')
    await vi.waitFor(() => expect(seen.filter((x) => x === 'snapshot').length).toBe(2))
    edit('r1', { city: 'Karachi' })
    useRecordStore.setState((s) => ({ records: [...s.records, { ...local('r1')!, id: 'new1', data: { name: 'Sara' } }] }))
    await vi.waitFor(() => expect(rows.has('new1') && rows.get('r1')?.data.city === 'Karachi').toBe(true), { timeout: 3000 })
    await vi.waitFor(() => expect(useSyncStore.getState().pending).toBe(0))
    const values: unknown[] = []
    const stop = useRecordStore.subscribe(() => values.push([local('r1')?.data.city, !!local('new1')]))
    g.open(); await reading; stop()
    expect(values.every((v) => JSON.stringify(v) === '["Karachi",true]')).toBe(true)
    expect(local('r1')?.data.city).toBe('Karachi'); expect(local('new1')).toBeTruthy(); expect(local('x5')).toBeTruthy()
  })

  it('a real change by somebody else to the same record still asks, and nothing is overwritten', async () => {
    edit('r1', { city: 'Mine' })
    save({ ...rows.get('r1')!, data: { name: 'Ali', city: 'Theirs' }, version: 2 })
    await pullWorkspace('w')
    expect(useSyncStore.getState().conflicts).toHaveLength(1)
    expect(local('r1')?.data.city).toBe('Mine'); expect(rows.get('r1')?.data.city).toBe('Theirs')
  })
})

describe('what a person changes by hand reaches the database', () => {
  it('a new record and an edited one are sent as record writes', async () => {
    edit('r1', { city: 'Multan' })
    useRecordStore.setState((s) => ({ records: [...s.records, { ...local('r1')!, id: 'hand', data: { name: 'Sara' } }] }))
    await syncNow()
    expect(rows.get('r1')?.data.city).toBe('Multan'); expect(rows.get('hand')?.data.name).toBe('Sara')
    expect(seen).toContain('write'); expect(seen).not.toContain('update'); expect(seen).not.toContain('create')
    expect(useSyncStore.getState().rejected).toEqual([])
  })
})

describe('coming back', () => {
  it('reads what was missed as soon as the live connection is back', async () => {
    await vi.waitFor(() => expect(h.status).toBeTruthy())
    h.status!('SUBSCRIBED'); await syncNow()
    h.status!('CHANNEL_ERROR')
    save({ ...rows.get('r1')!, data: { name: 'Ali', city: 'Quetta' }, version: 2 })
    h.status!('SUBSCRIBED')
    await vi.waitFor(() => expect(local('r1')?.data.city).toBe('Quetta'), { timeout: 1000 })
  })

  it('reconnects when the browser says the network is back, not after the retry delay', async () => {
    before = (b) => { if (b.op === 'changes') throw new Error('network down') }
    await syncNow()
    expect(useSyncStore.getState().mode).toBe('offline')
    before = undefined
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(useSyncStore.getState().mode).toBe('online'), { timeout: 1000 })
  })

  it('two reasons to reconnect at once make one connection', async () => {
    before = (b) => { if (b.op === 'changes') throw new Error('network down') }
    await syncNow()
    before = undefined; seen = []
    await Promise.all([syncNow(), syncNow(), pullWorkspace('w')])
    expect(seen.filter((x) => x === 'workspaces.list')).toHaveLength(1)
  })
})
