import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api }))

import { resumeDesign, useStudioStore } from '#/stores/studioStore'

/** Opening a saved design in the page: what it says, and that it never decides anything itself. */
const WS = 'ws_saved'
const store = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) })
const OPENED = {
  design: { id: 'plan_a', kind: 'plan', title: 'Track visits', revision: 3, updatedAt: '2026-06-01T10:00:00Z', ref: 'old', content: [{ id: 'm' }], history: [], state: { objective: 'Track visits', requirements: [{ text: 'All amounts in PKR', status: 'accepted' }, { text: 'No phone field', status: 'rejected' }], questions: ['Which cities?'], modules: [], relationships: [], workflows: [], executions: [] } },
  check: { changes: ['Companies is now called Accounts.'], problems: [] as string[], missingPermissions: [] as string[] }, approval: { phase: 'expired' },
}
const PLAN = { ok: true, route: 'write', lifecycle: 'awaiting_approval', response: 'Plan ready.', planHash: 'a'.repeat(64), threadId: 'new', ops: [{ id: 'm' }], actions: [] }
const asked = () => api.mock.calls.map((c) => c[1].body.input.capability)
const chat = () => useStudioStore.getState().sessions[WS]?.chat ?? []
const answer = (opened: unknown) => api.mockImplementation(async (_p: string, o: { body: { input: { capability: string } } }) => (o.body.input.capability === 'studio.openDesign' ? opened : PLAN))

beforeEach(() => { api.mockReset(); store.clear(); useStudioStore.getState().reset(WS) })

describe('opening a saved design', () => {
  it('says what was wanted, refused, open and changed, and shows a new plan to approve; nothing is approved', async () => {
    answer(OPENED)
    await resumeDesign(WS, 'plan_a')
    const said = chat()[0]
    for (const t of ['All amounts in PKR', 'No phone field', 'Which cities?', 'now called Accounts', 'needs your approval again']) expect(said.kind === 'assistant' && said.text).toContain(t)
    expect(chat()[1]).toMatchObject({ kind: 'serverRun', threadId: 'new', lifecycle: 'awaiting_approval' })
    expect(asked()).toEqual(['studio.openDesign', 'studio.renewDesign'])
  })
  it.each([
    ['it no longer fits', { ...OPENED, check: { ...OPENED.check, problems: ['Visits already exists.'] } }],
    ['the role lost the right', { ...OPENED, check: { ...OPENED.check, missingPermissions: ['schema.manage'] } }],
    ['it was applied', { ...OPENED, approval: { phase: 'applied' } }],
    ['it still waits in its chat', { ...OPENED, approval: { phase: 'awaiting_approval' } }],
  ])('no new plan when %s', async (_n, opened) => {
    answer(opened)
    await resumeDesign(WS, 'plan_a')
    expect(asked()).toEqual(['studio.openDesign'])
    expect(chat()).toHaveLength(1)
  })
})
