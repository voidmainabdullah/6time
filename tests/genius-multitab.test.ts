import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatItem } from '#/stores/studioStore'

/** One saved chat, several tabs: a small database with the version rule of crm_object_upsert, and a fresh copy of the module per tab. */
interface Row { version: number; doc: { items: ChatItem[]; open?: unknown } }
let row: Row | null
const db = async (b: Record<string, any>) => {
  if (b.op === 'object.get') { if (!row) throw Object.assign(new Error('none'), { status: 404 }); return { object: structuredClone(row) } }
  const it = b.items[0]
  if (row && it.expectedVersion !== row.version) return { results: [{ ok: false, error: { code: 'version_conflict', details: { currentVersion: row.version } } }] }
  row = { version: (row?.version ?? 0) + 1, doc: structuredClone(it.doc) }
  return { results: [{ ok: true, value: { version: row.version } }] }
}
const tab = async () => {
  vi.resetModules()
  vi.doMock('#/crm/sync/api', () => ({ crmCall: db }))
  vi.doMock('#/genius/auth/authStore', () => ({ useAuthStore: { getState: () => ({ userId: 'u-1' }) } }))
  return import('#/genius/service/chatPersist')
}
const say = (id: string): ChatItem => ({ id, kind: 'user', text: id })
const ids = () => row!.doc.items.map((x) => x.id)

describe('the same chat in two tabs', () => {
  beforeEach(() => { row = null })
  it('messages written in both are all kept, and the second tab gets to see the first one', async () => {
    const a = await tab()
    await a.saveChat('w', [say('1')])
    const b = await tab()
    await b.loadChat('w')
    await a.saveChat('w', [say('1'), say('from-a')])
    let shown: ChatItem[] = []
    expect(await b.saveChat('w', [say('1'), say('from-b')], undefined, (m) => { shown = m })).toBe(true)
    expect(ids()).toEqual(['1', 'from-a', 'from-b'])
    expect(shown.map((x) => x.id)).toEqual(['1', 'from-a', 'from-b'])
  })
  it('a page that was emptied never empties the only saved chat', async () => {
    const a = await tab()
    await a.saveChat('w', [say('1'), say('2')])
    const b = await tab()
    await b.loadChat('w')
    await a.saveChat('w', [say('1'), say('2'), say('3')])
    await b.saveChat('w', [])
    expect(ids()).toEqual(['1', '2', '3'])
  })
  it('a plan applied in one tab is not put back to waiting by the other', async () => {
    const card = (lifecycle: string) => ({ id: 'p', kind: 'serverRun', request: 'r', ops: [], planHash: 'h', lifecycle, response: '', actions: [] }) as unknown as ChatItem
    const a = await tab()
    await a.saveChat('w', [card('awaiting_approval')])
    const b = await tab()
    await b.loadChat('w')
    await a.saveChat('w', [card('applied')])
    await b.saveChat('w', [card('awaiting_approval'), say('hi')])
    expect((row!.doc.items[0] as { lifecycle: string }).lifecycle).toBe('applied')
  })
  it('the open question is loaded with the chat', async () => {
    const a = await tab()
    const open = { openQuestion: { request: "change Ali's city", question: 'Which Ali?' } }
    await a.saveChat('w', [say('1')], open)
    expect((await (await tab()).loadChat('w'))!.open).toEqual(open)
  })
})
