import { describe, expect, it } from 'vitest'
import { DRAFT_TTL_MS, MemoryDrafts } from '#/genius/turn/drafts'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { runTurn } from '#/genius/turn/runTurn'
import type { Principal, TurnEnvelope } from '#/genius/turn/contracts'
import { buildRegistry } from '#/server/genius/turn'

const stub = new Proxy({}, { get: () => () => { throw new Error('unused') } }) as never
const mk = (drafts = new MemoryDrafts()) => ({ drafts, reg: buildRegistry({ ctx: { repo: stub, userId: 'u1', config: {} } as never, workspaceId: 'ws1', snapshot: { modules: [] }, drafts }) })
const user: Principal = { kind: 'user', id: 'u1', permissions: [] }
const system: Principal = { kind: 'system', id: 'hook', permissions: [] }
const call = (capability: string, args: Record<string, unknown>): TurnEnvelope => ({ surface: 'studio', workspaceId: 'ws1', input: { type: 'capability', capability, args } })
const run = (reg: ReturnType<typeof mk>['reg'], p: Principal, e: TurnEnvelope) => runTurn(e, { registry: reg, principal: p, idempotency: new MemoryIdempotency() })

describe('server-held drafts', () => {
  it('saves, loads, versions and discards through the gated capabilities', async () => {
    const { reg } = mk()
    const bp = { modules: [{ id: 'm', name: 'Students' }] }
    const saved = (await run(reg, user, call('studio.saveDraft', { proposalId: 'p1', blueprint: bp }))).output as { ok: boolean; version: number }
    expect(saved).toMatchObject({ ok: true, version: 1 })
    expect(((await run(reg, user, call('studio.loadDraft', { proposalId: 'p1' }))).output as any).draft.blueprint).toEqual(bp)
    expect((await run(reg, user, call('studio.saveDraft', { proposalId: 'p1', blueprint: { v: 2 }, expectedVersion: 1 }))).output).toMatchObject({ ok: true, version: 2 })
    // a stale writer is refused and the newer draft survives
    expect((await run(reg, user, call('studio.saveDraft', { proposalId: 'p1', blueprint: { v: 'stale' }, expectedVersion: 1 }))).output).toMatchObject({ ok: false, version: 2 })
    expect(((await run(reg, user, call('studio.loadDraft', { proposalId: 'p1' }))).output as any).draft.blueprint).toEqual({ v: 2 })
    await run(reg, user, call('studio.discardDraft', { proposalId: 'p1' }))
    expect(((await run(reg, user, call('studio.loadDraft', { proposalId: 'p1' }))).output as any).draft).toBeNull()
  })
  it('a draft is private to its user and workspace, and expires', async () => {
    let now = 0
    const d = new MemoryDrafts(() => now)
    await d.put('ws1', 'u1', 'p', { a: 1 }, 'draft', 0)
    expect(await d.get('ws1', 'u2', 'p')).toBeNull()
    expect(await d.get('ws2', 'u1', 'p')).toBeNull()
    now += DRAFT_TTL_MS + 1
    expect(await d.get('ws1', 'u1', 'p')).toBeNull()
    expect(await d.put('ws1', 'u1', 'p', { a: 2 }, 'draft', 0)).toMatchObject({ ok: true, version: 1 })
  })
  it('a system principal cannot save or discard a draft, and an oversized draft is refused', async () => {
    const { reg } = mk()
    await expect(run(reg, system, call('studio.saveDraft', { proposalId: 'p', blueprint: {} }))).rejects.toMatchObject({ status: 403 })
    await expect(run(reg, system, call('studio.discardDraft', { proposalId: 'p' }))).rejects.toMatchObject({ status: 403 })
    await expect(run(reg, user, call('studio.saveDraft', { proposalId: 'p', blueprint: { x: 'y'.repeat(700_000) } }))).rejects.toMatchObject({ code: 'validation_failed' })
  })
})
