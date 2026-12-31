import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadsBody } from '#/genius/threads/contracts'
import { CrmRepository } from '#/server/crm/repository'
import { CrmBody, handleCrm } from '#/server/crm/service'
import { handleThreads, resetThreadsHealth } from '#/server/genius/threads'
import { ApiError } from '#/server/http'
import { createTestDb, rpcClient, type TestDb } from './harness'

/**
 * The page's own store against the real server code and the real SQL, at each stage of the owner's migrations: none of the new ones, only
 * 1000, and both. Every `page()` is a fresh device.
 */
const now = vi.hoisted(() => ({ api: null as null | ((path: string, body: unknown) => Promise<unknown>), down: false }))
vi.mock('#/genius/auth/authStore', () => ({ useAuthStore: Object.assign(() => ({}), { getState: () => ({ userId: '00000000-0000-4000-8000-000000000001' }), subscribe: () => () => undefined }) }))
vi.mock('#/crm/sync/engine', () => ({ ensureWorkspaceOnServer: async () => true, pullWorkspace: async () => ({ ok: true, modules: 0 }) }))
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<object>()), api: (path: string, o: { body: unknown }) => now.api!(path, JSON.parse(JSON.stringify(o.body))) }))

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
// a page of one test is closed after it: what it still retries must not reach the database of the next
const open: (() => void)[] = []
afterEach(() => { for (const close of open.splice(0)) close() })
async function page() {
  vi.resetModules()
  const s = await import('#/stores/studioStore')
  const t = await import('#/genius/service/chatThreads')
  const status = (await import('#/stores/chatStatusStore')).useChatStatus
  await s.restoreChat('w1')
  const add = (id: string, text: string, kind = 'user') => s.useStudioStore.getState().push('w1', { id, kind, text } as never)
  const settle = async () => { for (let i = 0; i < 100; i++) { await pause(60); if (status.getState().byWs.w1?.state === 'saved') return } throw new Error(`not saved: ${JSON.stringify(status.getState().byWs.w1)}`) }
  open.push(() => s.useStudioStore.setState({ sessions: {} }))
  return { ...s, t, support: () => status.getState().support, add, settle, status: () => status.getState().byWs.w1, chat: () => (s.useStudioStore.getState().sessions.w1?.chat ?? []).map((c) => c.id) }
}

const STAGES = [{ name: 'no new migration', upTo: '0990_genius_executions.sql', threads: false, privacy: false }, { name: 'only 1000', upTo: '1000_genius_private_chats.sql', threads: false, privacy: true }, { name: '1000 and 1010', upTo: undefined, threads: true, privacy: true }]
const docOf = (db: TestDb) => db.q<{ doc: { items: { id: string }[] }; version: number }>(`select doc, version from crm_objects where kind = 'studio'`)
describe.each(STAGES)('with $name', ({ upTo, threads, privacy }) => {
  let db: TestDb, me: string
  beforeAll(async () => {
    db = await createTestDb({ upTo })
    me = await db.addUser('me@x.test')
    await rpcClient(db, { user: me }).rpc('crm_workspace_create', { p_id: 'w1', p_name: 'One' })
  }, 120_000)
  afterAll(() => db.close())
  beforeEach(() => {
    now.down = false
    resetThreadsHealth()
    now.api = async (path, body) => {
      if (now.down) throw Object.assign(new Error('offline'), { status: 0 })
      const repo = new CrmRepository(rpcClient(db, { user: me }) as never, me)
      try { return path === '/api/genius-threads' ? await handleThreads({ config: { supabaseUrl: `http://${me}-${upTo}` }, userId: me, repo } as never, ThreadsBody.parse(body)) : { ok: true, ...(await handleCrm(repo, CrmBody.parse(body))) } } catch (e) {
        if (e instanceof ApiError) throw Object.assign(new Error(e.message), { status: e.status, code: e.code, data: e.extra })
        throw e
      }
    }
  })

  it('the server says what this database can do', async () => {
    expect((await page()).support()).toEqual({ privacy, threads })
    expect(await now.api!('/api/genius-threads', { action: 'ready' })).toEqual({ ok: true, available: threads, support: { privacy, threads } })
  })

  it.runIf(!privacy)('nothing private is written where other members could read it, the reason says what to do, and what was saved before stays readable', async () => {
    const id = `chat_${me.replaceAll('-', '')}`
    await db.q(`insert into crm_objects(workspace_id, kind, id, name, doc, created_by) values ('w1', 'studio', $1, 'Genius chat', '{"items":[{"id":"m0","kind":"user","text":"from before"}]}', $2)`, [id, me])
    const a = await page()
    expect(a.chat()).toEqual(['m0'])
    a.add('m1', 'a secret')
    for (let i = 0; i < 50 && a.status().state !== 'unsaved'; i++) await pause(60)
    expect(a.status()).toMatchObject({ state: 'unsaved', cause: 'setup', reason: expect.stringContaining('1000') })
    expect(await a.newChat('w1')).toBe(false)
    expect(a.chat()).toEqual(['m0', 'm1'])
    expect((await docOf(db))[0].doc.items.map((i) => i.id)).toEqual(['m0'])
  }, 20_000)

  it.runIf(privacy && !threads)('an old page that clears its chat, or replaces it, is refused; adding to it is not', async () => {
    const a = await page()
    a.add('k1', 'keep me'); await a.settle()
    const [{ version, doc }] = await docOf(db)
    const write = (items: object[]) => now.api!('/api/crm', { op: 'write', workspaceId: 'w1', items: [{ type: 'object.upsert', kind: 'studio', id: `chat_${me.replaceAll('-', '')}`, name: 'Genius chat', doc: { v: 1, items }, expectedVersion: version }] }) as Promise<{ results: { ok: boolean; error?: { code: string } }[] }>
    for (const items of [[], [{ id: 'new', kind: 'user', text: 'x' }]]) expect((await write(items)).results[0]).toMatchObject({ ok: false, error: { code: 'chat_would_be_lost' } })
    expect((await docOf(db))[0]).toEqual({ version, doc })
    expect((await write([...doc.items, { id: 'k2', kind: 'user', text: 'more' }])).results[0].ok).toBe(true)
    await db.q(`delete from crm_objects where kind = 'studio'`)
  }, 20_000)

  it.runIf(threads)('what a page of the older build adds after the update reaches the conversation, once, and never one that was deleted', async () => {
    const old = (items: object[], v?: number) => now.api!('/api/crm', { op: 'write', workspaceId: 'w1', items: [{ type: 'object.upsert', kind: 'studio', id: `chat_${me.replaceAll('-', '')}`, name: 'Genius chat', doc: { v: 1, items }, ...(v ? { expectedVersion: v } : {}) }] }) as Promise<{ results: { ok: boolean; value?: { version: number }; error?: { code: string } }[] }>
    const say = (id: string) => ({ id, kind: 'user', text: `text ${id}` })
    const first = await old([say('l1')])
    expect(first.results[0].ok).toBe(true)
    const second = await old([say('l1'), say('l2')], first.results[0].value!.version)
    expect(second.results[0].ok).toBe(true)
    const stored = await db.q<{ id: string; thread_id: string }>(`select id, thread_id from genius_messages where id in ('l1', 'l2') and deleted_at is null order by seq`)
    expect(stored.map((r) => r.id)).toEqual(['l1', 'l2'])
    const a = await page()
    await a.t.deleteThread('w1', stored[0].thread_id)
    const third = await old([say('l1'), say('l2'), say('l3')], second.results[0].value!.version)
    expect(third.results[0].ok).toBe(false)
    expect(await db.q(`select 1 from genius_messages where id = 'l3'`)).toEqual([])
  }, 20_000)

  it.runIf(threads)('a chat begun offline goes on under its own id after the page was closed', async () => {
    // node has no browser storage: a small one for this test
    const kept = new Map<string, string>()
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) }, addEventListener: () => undefined })
    try {
      const a = await page()
      await a.newChat('w1')
      const id = a.t.threadOf('w1')!.id
      now.down = true
      a.add('z1', 'begun offline')
      for (let i = 0; i < 50 && a.status().state !== 'unsaved'; i++) await pause(60)
      expect(a.status().cause).toBe('offline')
      a.useStudioStore.setState({ sessions: {} })
      now.down = false
      const b = await page()
      expect(b.chat()).toEqual(['z1'])
      expect(b.t.threadOf('w1')!.id).toBe(id)
      await b.settle()
      expect(kept.size).toBe(0)
      expect(await db.q(`select thread_id from genius_messages where id = 'z1'`)).toEqual([{ thread_id: id }])
      await b.t.deleteThread('w1', id)
    } finally { vi.unstubAllGlobals() }
  }, 20_000)

  it.runIf(privacy)('a chat is saved and comes back on a fresh device', async () => {
    const a = await page()
    a.add('m1', 'No invoices in this CRM'); a.add('m2', 'Understood', 'assistant')
    await a.settle()
    expect((await page()).chat()).toEqual(['m1', 'm2'])
  }, 20_000)

  it.runIf(privacy)('"New chat" gives an empty chat where the earlier one can be kept, and is refused where it cannot', async () => {
    const a = await page()
    const first = a.t.threadOf('w1')?.id
    expect(!!first).toBe(threads)
    a.add('m3', 'said a moment before New chat')
    if (!threads) {
      expect(await a.newChat('w1')).toBe(false)
      await a.settle()
      expect(a.chat()).toEqual(['m1', 'm2', 'm3'])
      expect((await page()).chat()).toEqual(['m1', 'm2', 'm3'])
      return
    }
    expect(await a.newChat('w1')).toBe(true)
    expect(a.chat()).toEqual([])
    a.add('n1', 'the second chat')
    await a.settle()
    expect((await page()).chat()).toEqual(['n1'])
    const kept = await db.q<{ id: string }>(`select id from genius_messages where thread_id = $1 and deleted_at is null order by seq`, [first])
    expect(kept.map((k) => k.id)).toEqual(['m1', 'm2', 'm3'])
    expect(await a.openChat('w1', first!)).toBe('open')
    expect(a.chat()).toEqual(['m1', 'm2', 'm3'])
    expect((await a.t.listThreads('w1')).map((x) => x.id)).toContain(first)
  }, 20_000)

  it.runIf(threads)('emptying the page by any other route deletes nothing either', async () => {
    const a = await page()
    const before = a.chat(), id = a.t.threadOf('w1')!.id
    expect(before.length).toBeGreaterThan(0)
    a.useStudioStore.getState().reset('w1')
    await pause(1900)
    expect(await db.q(`select 1 from genius_messages where thread_id = $1 and deleted_at is not null`, [id])).toEqual([])
    expect((await page()).chat()).toEqual(before)
  }, 20_000)

  it.runIf(threads)('a chat that cannot be saved is not replaced by a new one', async () => {
    const a = await page()
    now.down = true
    a.add('off1', 'typed offline')
    expect(await a.newChat('w1')).toBe(false)
    expect(a.chat()).toContain('off1')
    expect(a.status().state).toBe('unsaved')
    now.down = false
    expect(await a.newChat('w1')).toBe(true)
    expect(await db.q(`select 1 from genius_messages where id = 'off1' and deleted_at is null`)).toHaveLength(1)
  }, 20_000)

  it.runIf(threads)('two devices both keep what they wrote, and a message removed on one goes on the other', async () => {
    const a = await page()
    await a.newChat('w1')
    a.add('a1', 'from A'); await a.settle()
    const b = await page()
    expect(b.chat()).toEqual(['a1'])
    a.add('a2', 'more from A'); await a.settle()
    b.add('b1', 'from B'); await b.settle()
    expect(b.chat().sort()).toEqual(['a1', 'a2', 'b1'])
    b.useStudioStore.getState().patch('w1', (s) => ({ chat: s.chat.filter((c) => c.id !== 'a2') }))
    await pause(1700); await b.settle()
    a.add('a3', 'last'); await a.settle()
    expect(a.chat().sort()).toEqual(['a1', 'a3', 'b1'])
    expect((await page()).chat().sort()).toEqual(['a1', 'a3', 'b1'])
  }, 20_000)

  it.runIf(threads)('a rejected requirement from far back survives when only the last page is loaded', async () => {
    const a = await page()
    await a.newChat('w1')
    a.add('r0', 'Do not add invoices to this CRM')
    for (let i = 1; i < 90; i++) a.add(`r${i}`, i % 2 ? `answer ${i}` : `thanks ${i}`, i % 2 ? 'assistant' : 'user')
    a.add('r90', 'Please add an onboarding module for new customers')
    await a.settle()
    const b = await page()
    expect(b.chat()).not.toContain('r0')
    expect(b.t.threadOf('w1')).toMatchObject({ more: true })
    const { workState } = await import('#/genius/intelligence/workState')
    const said = workState(b.useStudioStore.getState().sessions.w1!.chat, undefined, b.t.threadOf('w1')!.resume.standing)
    expect(said).toContain('Do not add invoices')
    expect(b.t.threadOf('w1')!.resume.standing.map((l) => l.id)).toContain('r90')
    await b.earlierMessages('w1')
    expect(b.chat()).toHaveLength(91)
    expect(b.chat()[0]).toBe('r0')
  }, 30_000)

  it.runIf(threads)('a plan is one card to approve, however late the copy the server stored arrives', async () => {
    const plan = (id: string, lifecycle = 'awaiting_approval') => ({ id, kind: 'serverRun', request: 'Delete the note', ops: [{ op: 'field.delete' }], planHash: 'h1', threadId: 'plan-1', lifecycle, response: 'One change', actions: [] })
    // the page's card under the id the server uses, and (an older page) under one of its own
    for (const [n, own] of [['1', false], ['2', true]] as const) {
      const a = await page()
      await a.newChat('w1')
      a.add(`p${n}`, 'Delete the note')
      await a.settle()
      const ref = a.t.beginTurn('w1', { messageId: `p${n}`, replyId: `reply${n}` }, false)!
      const at = { p_workspace: 'w1', p_thread: ref.threadId, p_request: `req_plan_${n}` }
      const rpc = async (fn: string, args: object) => { const r = await rpcClient(db, { user: me }).rpc(fn, { ...at, ...args }); expect(r.error).toBeFalsy() }
      await rpc('genius_turn_accept', { p_hash: 'a'.repeat(64), p_message: { id: `p${n}`, kind: 'user', text: 'Delete the note' }, p_reply_id: `reply${n}`, p_rail_id: null, p_title: 'x' })
      await rpc('genius_turn_finish', { p_state: 'done', p_item: plan(`reply${n}`), p_error: null })
      const cards = () => a.useStudioStore.getState().sessions.w1!.chat.filter((c) => c.kind === 'serverRun')
      const look = () => a.t.catchUp('w1', (r) => a.useStudioStore.getState().patch('w1', (s) => ({ chat: a.t.mergeRemote('w1', s.chat, r) })))
      // a look at what is new that was already on its way when the turn ended
      const early = look()
      a.useStudioStore.getState().push('w1', plan(own ? 'mine' : `reply${n}`) as never)
      a.t.endTurn('w1', ref)
      await early; await look()
      expect(cards()).toHaveLength(1)
      // approved here: an older copy never makes it approvable again
      a.useStudioStore.getState().patch('w1', (s) => ({ chat: s.chat.map((c) => (c.kind === 'serverRun' ? { ...c, lifecycle: 'applying', busy: true } : c)) }))
      const merged = a.t.mergeRemote('w1', a.useStudioStore.getState().sessions.w1!.chat, { items: [plan(cards()[0].id), plan('another')] as never, removed: [] })
      expect(merged.filter((c) => c.kind === 'serverRun')).toMatchObject([{ lifecycle: 'applying' }])
      a.useStudioStore.getState().patch('w1', (s) => ({ chat: s.chat.map((c) => (c.kind === 'serverRun' ? { ...c, lifecycle: 'applied', busy: false } : c)) }))
      await pause(1700); await a.settle()
      const b = await page()
      expect(b.useStudioStore.getState().sessions.w1!.chat.filter((c) => c.kind === 'serverRun')).toMatchObject([{ lifecycle: 'applied' }])
    }
  }, 30_000)

  it.runIf(threads)('deleting is a separate action, and an export has every chat', async () => {
    const a = await page()
    const id = a.t.threadOf('w1')!.id
    expect((await a.t.exportThreads('w1')).length).toBeGreaterThan(91)
    await a.t.deleteThread('w1', id)
    expect((await a.t.listThreads('w1')).map((x) => x.id)).not.toContain(id)
    expect((await a.t.exportThreads('w1')).some((m) => m.threadId === id)).toBe(false)
  }, 20_000)
})

describe('the day the migrations are applied', () => {
  it('the chat saved before is the first conversation, and New chat leaves it whole', async () => {
    const { readFileSync } = await import('node:fs')
    const db = await createTestDb({ upTo: '0990_genius_executions.sql' })
    const me = await db.addUser('me@x.test')
    await rpcClient(db, { user: me }).rpc('crm_workspace_create', { p_id: 'w1', p_name: 'One' })
    resetThreadsHealth()
    now.down = false
    now.api = async (path, body) => {
      const repo = new CrmRepository(rpcClient(db, { user: me }) as never, me)
      return path === '/api/genius-threads' ? handleThreads({ config: { supabaseUrl: 'http://day' }, userId: me, repo } as never, ThreadsBody.parse(body)) : { ok: true, ...(await handleCrm(repo, CrmBody.parse(body)).catch((e: ApiError) => { throw Object.assign(new Error(e.message), { status: e.status, code: e.code }) })) }
    }
    const a = await page()
    // saved by the build that was live before this one
    await db.q(`insert into crm_objects(workspace_id, kind, id, name, doc, created_by) values ('w1', 'studio', $1, 'Genius chat', '{"items":[{"id":"o1","kind":"user","text":"from before"},{"id":"o2","kind":"assistant","text":"an answer"}]}', $2)`, [`chat_${me.replaceAll('-', '')}`, me])
    a.useStudioStore.setState({ sessions: {} })
    for (const f of ['1000_genius_private_chats.sql', '1010_genius_threads.sql']) await db.pg.exec(readFileSync(`supabase/migrations/${f}`, 'utf8'))
    resetThreadsHealth()
    const b = await page()
    expect(b.chat()).toEqual(['o1', 'o2'])
    const id = b.t.threadOf('w1')!.id
    expect(await b.newChat('w1')).toBe(true)
    b.add('x1', 'new'); await b.settle()
    expect(await b.openChat('w1', id)).toBe('open')
    expect(b.chat()).toEqual(['o1', 'o2'])
    await db.close()
  }, 60_000)
})
