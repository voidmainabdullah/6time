// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** the real store and the real save code against a pretend database that keeps one document per space, with a version like the real one */
const db = { doc: null as null | { version: number; doc: { items: { id: string; text?: string }[] } }, down: false, role: '' as string, writes: 0 }
vi.mock('#/genius/auth/authStore', () => ({ useAuthStore: Object.assign(() => ({}), { getState: () => ({ userId: 'u-1' }), subscribe: () => () => undefined }) }))
vi.mock('#/crm/sync/engine', () => ({ ensureWorkspaceOnServer: async () => true, pullWorkspace: async () => ({ ok: true, modules: 0 }) }))
vi.mock('#/genius/service/chatThreads', () => ({ loadThread: async () => 'off', saveThread: async () => 'off', newThread: () => false, threadOf: () => undefined }))
vi.mock('#/crm/sync/api', async (orig) => ({
  ...(await orig<object>()),
  crmCall: async (b: Record<string, unknown>) => {
    if (db.down) throw Object.assign(new Error('offline'), { status: 0 })
    if (b.op === 'object.get') {
      if (!db.doc) throw Object.assign(new Error('none'), { status: 404 })
      return { ok: true, object: structuredClone(db.doc) }
    }
    if (b.op !== 'write') return { ok: true }
    db.writes++
    if (db.role) return { ok: true, results: [{ ok: false, error: { code: db.role } }] }
    const it = (b.items as { doc: never; expectedVersion?: number }[])[0]
    if (db.doc && it.expectedVersion !== db.doc.version) return { ok: true, results: [{ ok: false, error: { code: 'version_conflict', details: { currentVersion: db.doc.version } } }] }
    db.doc = { version: (db.doc?.version ?? 0) + 1, doc: structuredClone(it.doc) }
    return { ok: true, results: [{ ok: true, value: { version: db.doc.version } }] }
  },
}))

const page = async () => {
  vi.resetModules()
  const s = await import('#/stores/studioStore')
  const status = (await import('#/stores/chatStatusStore')).useChatStatus
  return { ...s, status: () => status.getState().byWs.w1, say: (id: string, text: string) => s.useStudioStore.getState().push('w1', { id, kind: 'user', text } as never), chat: () => (s.useStudioStore.getState().sessions.w1?.chat ?? []).map((c) => c.id) }
}
const saved = () => db.doc?.doc.items.map((i) => i.id) ?? []

describe('no message is lost between the page and the database', () => {
  beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); Object.assign(db, { doc: null, down: false, role: '', writes: 0 }) })
  afterEach(() => vi.useRealTimers())

  it('keeps the earlier chat when the person sends before it was loaded', async () => {
    db.doc = { version: 3, doc: { items: [{ id: 'old1', kind: 'user', text: 'a' }, { id: 'old2', kind: 'assistant', text: 'b' }] as never } }
    const p = await page()
    const loading = p.restoreChat('w1')
    p.say('new1', 'faster than the load')
    await loading
    await vi.advanceTimersByTimeAsync(2000)
    expect(p.chat()).toEqual(['old1', 'old2', 'new1'])
    expect(saved()).toEqual(['old1', 'old2', 'new1'])
    expect(p.status().state).toBe('saved')
  })
  it('a failed load is retried, nothing is overwritten meanwhile, and nothing claims to be saved', async () => {
    db.doc = { version: 3, doc: { items: [{ id: 'old1', kind: 'user', text: 'a' }] as never } }
    db.down = true
    const p = await page()
    await p.restoreChat('w1')
    p.say('new1', 'typed while offline')
    await vi.advanceTimersByTimeAsync(2000)
    expect(p.status().state).toBe('unsaved')
    expect(saved()).toEqual(['old1'])
    db.down = false
    await vi.advanceTimersByTimeAsync(15_000)
    expect(saved()).toEqual(['old1', 'new1'])
    expect(p.status().state).toBe('saved')
  })
  it('a failed save says so, and is sent again when the connection is back', async () => {
    const p = await page()
    await p.restoreChat('w1')
    db.down = true
    p.say('m1', 'hello')
    await vi.advanceTimersByTimeAsync(500)
    expect(p.status()).toMatchObject({ state: 'unsaved', reason: expect.stringContaining('could not be saved') })
    db.down = false
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(10)
    expect(saved()).toEqual(['m1'])
    expect(p.status().state).toBe('saved')
  })
  it('a role that may not save is told so', async () => {
    const p = await page()
    await p.restoreChat('w1')
    db.role = 'forbidden'
    p.say('m1', 'hello')
    await vi.advanceTimersByTimeAsync(500)
    expect(p.status()).toMatchObject({ state: 'unsaved', reason: expect.stringContaining('role') })
  })
  it('closing the page right after an answer sends what was still waiting', async () => {
    const p = await page()
    await p.restoreChat('w1')
    p.useStudioStore.getState().push('w1', { id: 'a1', kind: 'assistant', text: 'answer' } as never)
    window.dispatchEvent(new Event('pagehide'))
    await vi.advanceTimersByTimeAsync(5)
    expect(saved()).toEqual(['a1'])
  })
  it('what never reached the database is still there after the page was closed, is saved then, and leaves this browser', async () => {
    db.doc = { version: 3, doc: { items: [{ id: 'old1', kind: 'user', text: 'a' }] as never } }
    const a = await page()
    await a.restoreChat('w1')
    db.down = true
    a.say('m1', 'typed offline')
    window.dispatchEvent(new Event('pagehide'))
    await vi.advanceTimersByTimeAsync(5)
    a.useStudioStore.setState({ sessions: {} })
    // only what is missing is kept, not the chat
    const raw = Object.entries(localStorage).filter(([k]) => k.includes('genius-unsynced')).map(([, v]) => String(v)).join()
    expect(raw).toContain('typed offline')
    expect(raw).not.toContain('old1')
    db.down = false
    const b = await page()
    await b.restoreChat('w1')
    expect(b.chat()).toEqual(['old1', 'm1'])
    await vi.advanceTimersByTimeAsync(2000)
    expect(saved()).toEqual(['old1', 'm1'])
    expect(Object.keys(localStorage).filter((k) => k.includes('genius-unsynced'))).toEqual([])
  })
  it('an ended session and a missing update are told apart from an empty history', async () => {
    db.role = 'chat_setup_required'
    const p = await page()
    await p.restoreChat('w1')
    p.say('m1', 'hello')
    await vi.advanceTimersByTimeAsync(500)
    expect(p.status()).toMatchObject({ state: 'unsaved', cause: 'setup', reason: expect.stringContaining('1000') })
    db.role = 'unauthorized'
    await vi.advanceTimersByTimeAsync(5000)
    expect(p.status()).toMatchObject({ state: 'unsaved', cause: 'session', reason: expect.stringContaining('Sign in') })
    // the only saved copy can not be put aside here, so New chat does nothing
    expect(await p.newChat('w1')).toBe(false)
    expect(p.chat()).toEqual(['m1'])
  })
  it('two tabs both keep what they wrote', async () => {
    // each tab has its own copy of the module, with its own idea of the saved version
    const tab = async () => { vi.resetModules(); return import('#/genius/service/chatPersist') }
    const a = await tab(), b = await tab()
    await a.loadChat('w1'); await b.loadChat('w1')
    const msg = (id: string) => ({ id, kind: 'user', text: id }) as never
    expect(await a.saveChat('w1', [msg('fromA')])).toBe(true)
    let shown: string[] = []
    expect(await b.saveChat('w1', [msg('fromB')], undefined, (m) => { shown = m.map((c) => c.id) })).toBe(true)
    expect(saved()).toEqual(['fromA', 'fromB'])
    expect(shown).toEqual(['fromA', 'fromB'])
    expect(await a.saveChat('w1', [msg('fromA'), msg('fromA2')])).toBe(true)
    expect(new Set(saved())).toEqual(new Set(['fromA', 'fromA2', 'fromB']))
  })
})
