import { describe, expect, it } from 'vitest'
import { serializeChat } from '#/genius/service/chatPersist'
import type { ChatItem } from '#/stores/studioStore'

describe('the chat saved in the database', () => {
  it('keeps messages, stops running tasks and drops transient flags', () => {
    const chat = [
      { id: 'a', kind: 'user', text: 'make a crm' },
      { id: 'b', kind: 'assistant', text: 'x'.repeat(50_000), retrying: true },
      { id: 'c', kind: 'steps', steps: [], running: true, startedAt: 1 },
      { id: 'd', kind: 'serverRun', request: 'r', ops: [], planHash: 'h', lifecycle: 'awaiting_approval', response: 'ok', actions: [], busy: true },
    ] as unknown as ChatItem[]
    const out = serializeChat(chat) as Record<string, unknown>[]
    expect(out).toHaveLength(4)
    expect((out[1].text as string).length).toBeLessThan(40_100)
    expect(out[1]).not.toHaveProperty('retrying')
    expect(out[2].running).toBe(false)
    expect(out[3]).not.toHaveProperty('busy')
  })
  it('stays under the size cap', () => {
    // in bytes, not characters: the database counts bytes, and Hindi takes three of them per character
    for (const ch of ['y', 'ہ', 'ह', '😀']) {
      const chat = Array.from({ length: 80 }, (_, i) => ({ id: `m${i}`, kind: 'assistant', text: ch.repeat(20_000) })) as unknown as ChatItem[]
      const out = serializeChat(chat)
      expect(new TextEncoder().encode(JSON.stringify(out)).length).toBeLessThanOrEqual(850_000)
      expect(out.at(-1)!.id).toBe('m79') // the newest are the ones kept
    }
  })
  it('keeps a message of the full permitted length exactly, in any script', () => {
    for (const text of ['a'.repeat(12_001), 'x'.repeat(20_001), '😀'.repeat(20_000), 'آپ کا '.repeat(6_000), Array.from({ length: 2_000 }, (_, i) => `${i}. item`).join('\n')]) {
      expect(serializeChat([{ id: 'a', kind: 'user', text }])[0].text).toBe(text)
    }
  })
  it('never leaves half an emoji or a NUL behind: the database refuses the whole document for one', () => {
    const [cutOff, bad] = serializeChat([{ id: 'a', kind: 'user', text: `x${'😀'.repeat(25_000)}` }, { id: 'b', kind: 'assistant', text: 'a\u0000b\ud83dc' }])
    expect(cutOff.text as string).toMatch(/😀…$/u)
    expect(() => encodeURIComponent(cutOff.text as string)).not.toThrow()
    expect(bad.text).toBe('ab\uFFFDc')
  })
})

import { vi } from 'vitest'
describe('saving the chat again after the first save', () => {
  it('names the saved version, and recovers from a version_conflict', async () => {
    vi.resetModules()
    const calls: Record<string, unknown>[] = []
    vi.doMock('#/crm/sync/api', () => ({ crmCall: async (b: Record<string, unknown>) => { if (b.op === 'object.get') return { object: { version: 4, doc: { items: [] } } }; calls.push(b); const n = calls.length; const it = (b.items as { expectedVersion?: number }[])[0]; return n === 1 ? { ok: true, results: [{ ok: false, error: { code: 'version_conflict', details: { currentVersion: 4 } } }] } : { ok: true, results: [{ ok: true, value: { version: (it.expectedVersion ?? 0) + 1 } }] } } }))
    vi.doMock('#/genius/auth/authStore', () => ({ useAuthStore: { getState: () => ({ userId: 'u-1' }) } }))
    const { saveChat } = await import('#/genius/service/chatPersist')
    expect(await saveChat('ws1', [{ id: 'a', kind: 'user', text: 'hi' }] as never)).toBe(true)
    expect((calls[1].items as { expectedVersion?: number }[])[0].expectedVersion).toBe(4)
    expect(await saveChat('ws1', [{ id: 'a', kind: 'user', text: 'hi again' }] as never)).toBe(true)
    expect((calls[2].items as { expectedVersion?: number }[])[0].expectedVersion).toBe(5)
  })
})
