import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => vi.fn())
const pull = vi.hoisted(() => vi.fn(async () => ({ ok: true, modules: 1 }) as { ok: boolean; modules: number; reason?: string }))
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api }))
vi.mock('#/crm/sync/engine', () => ({ pullWorkspace: pull, ensureWorkspaceOnServer: vi.fn(async () => true) }))

import { PlannedChanges } from '#/components/studio/PlannedChanges'
import { FINISHED, runPhase } from '#/genius/present/phase'
import { ApiFailure } from '#/lib/api'
import { approveServerRun, reconcileRuns, useStudioStore, type ChatItem } from '#/stores/studioStore'

const store = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) })
const WS = 'ws_one'
type Run = Extract<ChatItem, { kind: 'serverRun' }>
const RUN: Run = { id: 'card', kind: 'serverRun', request: 'add a field', ops: [{ id: 'f', op: 'field.add', moduleId: 'customers', field: { id: 'status', label: 'Status', type: 'dropdown', options: [{ id: 'active', label: 'Active' }] } }], planHash: 'a'.repeat(64), threadId: 't1', lifecycle: 'awaiting_approval', response: 'Plan ready.', actions: [{ id: 'f', type: 'field.add', dependsOn: [], status: 'planned' }] }
const card = () => useStudioStore.getState().sessions[WS]!.chat.find((c) => c.id === 'card') as Run
const calls = (capability: string) => api.mock.calls.filter(([, o]) => (o as { body: { input: { capability: string } } }).body.input.capability === capability)
/** the server: what an approval answers, and what the persisted plan says when asked */
const server = (approve: () => unknown, ...states: object[]) => api.mockImplementation(async (_p: string, o: { body: { input: { capability: string } } }) => {
  if (o.body.input.capability === 'studio.decide') return approve()
  if (o.body.input.capability === 'studio.approval') return { ok: true, actions: [], ...(states.length > 1 ? states.shift() : states[0]) }
  throw new Error(`unexpected ${o.body.input.capability}`)
})
const DONE = { phase: 'applied', response: 'Applied 1 change and confirmed each by reading it back.', actions: [{ id: 'f', type: 'field.add', dependsOn: [], status: 'done' }] }
const flush = () => new Promise((r) => setTimeout(r, 20))

describe('one approval, one state', () => {
  beforeEach(() => { api.mockReset(); pull.mockClear(); useStudioStore.getState().reset(WS); useStudioStore.getState().push(WS, { ...RUN }) })

  it('an answer that never arrives is looked up, not asked for again: the plan ran, so the card says so', async () => {
    server(() => { throw new ApiFailure(0, 'network', 'Could not reach the server.') }, DONE)
    await approveServerRun(WS, 'card')
    expect(card()).toMatchObject({ lifecycle: 'applied', busy: false })
    expect(calls('studio.decide')).toHaveLength(1)
    await flush()
    expect(pull).toHaveBeenCalledTimes(1)
  })

  it('a plan already approved in another tab lands on its result here, and is not offered again', async () => {
    server(() => { throw new ApiFailure(409, 'approval_already_used', 'This approval was already decided.') }, DONE)
    await approveServerRun(WS, 'card')
    expect(card().lifecycle).toBe('applied')
  })

  it('while the other approval is still running, the card follows it to the end', async () => {
    vi.useFakeTimers()
    try {
      server(() => { throw new ApiFailure(409, 'turn_in_progress', 'This change is already being applied.') }, { phase: 'applying' }, { phase: 'applying' }, DONE)
      const done = approveServerRun(WS, 'card')
      await vi.advanceTimersByTimeAsync(10_000)
      await done
      expect(card().lifecycle).toBe('applied')
      expect(calls('studio.decide')).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })

  it('a plan that never started stays waiting, an expired or replaced one is closed', async () => {
    server(() => { throw new ApiFailure(504, 'gateway_timeout', 'Took too long.') }, { phase: 'awaiting_approval' })
    await approveServerRun(WS, 'card')
    expect(card()).toMatchObject({ lifecycle: 'awaiting_approval', busy: false })
    server(() => { throw new ApiFailure(410, 'approval_expired', 'x') }, { phase: 'expired', response: 'This approval expired.' })
    await approveServerRun(WS, 'card')
    expect(card()).toMatchObject({ lifecycle: 'cancelled', response: 'This approval expired.' })
  })

  it('an interrupted plan can be continued with the same card', async () => {
    server(() => { throw new ApiFailure(0, 'network', 'x') }, { phase: 'interrupted', response: 'Applying this plan was interrupted.' })
    await approveServerRun(WS, 'card')
    expect(card()).toMatchObject({ lifecycle: 'awaiting_approval', response: 'Applying this plan was interrupted.' })
  })

  it('a refusal the server is sure about keeps the plan waiting, with the reason', async () => {
    server(() => { throw new ApiFailure(403, 'forbidden', 'You do not have permission to approve this plan.') })
    await approveServerRun(WS, 'card')
    expect(card()).toMatchObject({ lifecycle: 'awaiting_approval', response: expect.stringContaining('permission') })
    expect(calls('studio.approval')).toHaveLength(0)
  })

  it('two clicks send one approval', async () => {
    server(() => new Promise((r) => setTimeout(() => r({ lifecycle: 'applied', response: 'ok', actions: DONE.actions, ok: true, route: 'write' }), 10)))
    await Promise.all([approveServerRun(WS, 'card'), approveServerRun(WS, 'card')])
    expect(calls('studio.decide')).toHaveLength(1)
  })

  it('an open card that was decided elsewhere catches up when the page is looked at again', async () => {
    server(() => { throw new Error('nothing is approved by looking') }, DONE)
    await reconcileRuns(WS)
    expect(card().lifecycle).toBe('applied')
    expect(calls('studio.decide')).toHaveLength(0)
  })

  it('what a partly applied plan did save is loaded too', async () => {
    server(() => ({ lifecycle: 'failed', ok: false, route: 'write', response: 'Partly applied (1 of 2 done).', actions: [{ ...DONE.actions[0] }, { id: 'g', type: 'field.add', dependsOn: [], status: 'failed' }] }))
    await approveServerRun(WS, 'card')
    await flush()
    expect(pull).toHaveBeenCalledTimes(1)
    expect(runPhase(card())).toBe('partial')
  })

  it('nothing is called finished before the page shows it', async () => {
    let release!: (v: { ok: boolean; modules: number }) => void
    pull.mockImplementationOnce(() => new Promise((r) => { release = r }))
    server(() => ({ lifecycle: 'applied', ok: true, route: 'write', response: 'ok', actions: DONE.actions }))
    await approveServerRun(WS, 'card')
    await flush()
    expect(runPhase(card())).toBe('synchronizing')
    expect(FINISHED.has(runPhase(card()))).toBe(false)
    release({ ok: true, modules: 1 })
    await flush()
    expect(runPhase(card())).toBe('completed')
    // the card is the one message about this run
    expect(useStudioStore.getState().sessions[WS]!.chat).toHaveLength(1)
  })
})

describe('Review changes is for reading', () => {
  it('has no approval of its own and links back to the card that has it', () => {
    const html = renderToStaticMarkup(<PlannedChanges run={RUN} modules={[]} onOpenApproval={() => undefined} />)
    expect(html).not.toMatch(/>\s*(Apply|Approve[^<]*|Publish)\s*</)
    expect(html).not.toContain('Press Apply')
    expect(html).toContain('data-testid="go-to-approval"')
  })
})
