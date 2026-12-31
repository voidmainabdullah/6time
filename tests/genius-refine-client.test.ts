import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api }))

import { SAMPLE_BLUEPRINT } from '#/genius/sampleBlueprint'
import { refineOnServer } from '#/genius/service/refineClient'
import { resetWorld, WS } from './helpers'

const GOOD = { ...structuredClone(SAMPLE_BLUEPRINT), dashboards: [] as unknown[] } as never
const body = (n: number) => api.mock.calls[n]![1].body.input
const p = { proposalId: 'prop_1', blueprint: GOOD, request: 'rename the module', selections: [{ kind: 'module', moduleId: 'residents' }] }

describe('refineOnServer (browser side of studio.refine)', () => {
  beforeEach(() => { api.mockReset(); resetWorld() })

  it('asks the server to refine the open draft and turns a valid answer into the usual proposal', async () => {
    api.mockResolvedValueOnce({ ok: true, status: 'valid', blueprint: GOOD, repairs: 1, omitted: [], models: ['m'], calls: 2 })
    const steps: string[] = []
    const out = await refineOnServer(WS, { ...p, onStep: (e) => steps.push(`${e.status}`) })
    expect(body(0)).toMatchObject({ type: 'capability', capability: 'studio.refine', args: { proposalId: 'prop_1', request: p.request, selections: p.selections } })
    expect(out).toMatchObject({ kind: 'proposal', intent: 'modify', deterministic: false })
    expect((out as any).proposal.workspaceId).toBe(WS)
    expect(steps).toEqual(['running', 'done'])
  })
  it('when the server holds no draft it receives this one, asks again, and only then gives up to the local preview', async () => {
    api.mockResolvedValueOnce({ ok: false, status: 'no_draft' }) // refine
    api.mockResolvedValueOnce({ ok: true, version: 1 }) // saveDraft
    api.mockResolvedValueOnce({ ok: true, status: 'valid', blueprint: GOOD, repairs: 0, omitted: [], models: [], calls: 1 })
    expect(await refineOnServer(WS, p)).toMatchObject({ kind: 'proposal' })
    expect(body(1)).toMatchObject({ capability: 'studio.saveDraft', args: { proposalId: 'prop_1', state: 'draft' } })
    api.mockReset()
    api.mockResolvedValue({ ok: false, status: 'no_draft' })
    expect(await refineOnServer(WS, p)).toBeNull()
  })
  it('passes a question and a failure on as they are, with nothing applied', async () => {
    api.mockResolvedValueOnce({ ok: true, status: 'question', questions: [{ id: 'q1' }], assumptions: ['a'], calls: 1 })
    expect(await refineOnServer(WS, p)).toMatchObject({ kind: 'clarify', assumptions: ['a'] })
    api.mockResolvedValueOnce({ ok: false, status: 'failed', code: 'unavailable', message: 'down', retryable: true, calls: 1 })
    expect(await refineOnServer(WS, p)).toMatchObject({ kind: 'error', code: 'unavailable', retryable: true })
  })
  it('a network failure is thrown to the caller (shown as an error), never replaced by a local run', async () => {
    api.mockRejectedValueOnce(new Error('Could not reach the server'))
    await expect(refineOnServer(WS, p)).rejects.toThrow(/reach the server/)
  })
})
