import { describe, expect, it } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { verifyJournal } from '#/genius/exec/reducer'
import { MemorySchedules, tickSchedules } from '#/genius/exec/schedule'
import { MemoryExecs } from '#/genius/exec/store'
import { MemoryIntake } from '#/genius/turn/intake'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { runTurn } from '#/genius/turn/runTurn'
import type { Principal, TurnEnvelope } from '#/genius/turn/contracts'
import { buildRegistry, handleTurn } from '#/server/genius/turn'

const repo = { listWorkspaces: async () => [{ id: 'ws1', permissions: [] }], snapshot: async () => ({ modules: [] }) } as never
const ctx = { repo, userId: 'u1', config: {} } as never
const cap = (capability: string, args: Record<string, unknown> = {}): TurnEnvelope => ({ surface: 'studio', workspaceId: 'ws1', input: { type: 'capability', capability, args } })
const user: Principal = { kind: 'user', id: 'u1', permissions: [] }

describe('every turn is a journaled execution', () => {
  it('a turn is recorded with its journal, replays cleanly, and keeps the original error when it fails', async () => {
    const store = new MemoryExecs(); const execs = new ExecutionManager({ store })
    const ok = await handleTurn(ctx, cap('agent.list'), { execs, idempotency: new MemoryIdempotency() })
    const x = [...store.rows.values()].find((r) => r.kind === 'turn' && r.ref_id === ok.turnId)!
    expect(x).toMatchObject({ state: 'succeeded', workspace_id: 'ws1' })
    expect(verifyJournal(x, await store.events(x.id))).toEqual([])
    // a denial is still a turn: journaled as failed, and the caller sees the real 403
    await expect(handleTurn(ctx, cap('agent.create', { id: 'abc', name: 'A', allow: ['studio.propose'] }), { execs, idempotency: new MemoryIdempotency(), principal: { kind: 'system', id: 'hook', permissions: [] } })).rejects.toMatchObject({ status: 403, code: 'policy_denied' })
    const failed = [...store.rows.values()].filter((r) => r.state === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0].error).toMatch(/Only a person/)
  })
  it('a turn whose journal is down still runs', async () => {
    const broken = { ...new MemoryExecs(), begin: async () => { throw new Error('execution store unavailable') } } as never
    const r = await handleTurn(ctx, cap('agent.list'), { execs: new ExecutionManager({ store: broken }), idempotency: new MemoryIdempotency() })
    expect(r.output).toMatchObject({ ok: true })
  })
})

describe('exec.* and schedule.* capabilities', () => {
  const mk = () => {
    const execs = new MemoryExecs(); const schedules = new MemorySchedules(); const intake = new MemoryIntake()
    intake.sources.set('zendesk', { id: 'zendesk', workspace_id: 'ws1', owner_user_id: 'u1', secret_hash: 'x', label: '', enabled: true })
    intake.sources.set('theirs', { id: 'theirs', workspace_id: 'ws1', owner_user_id: 'someone-else', secret_hash: 'x', label: '', enabled: true })
    const registry = buildRegistry({ ctx, workspaceId: 'ws1', snapshot: { modules: [] }, execs, schedules, intake })
    return { execs, schedules, intake, d: { registry, principal: user, idempotency: new MemoryIdempotency() } }
  }
  const payload = { surface: 'automation', workspaceId: 'ws1', input: { type: 'capability', capability: 'studio.propose', args: { request: 'summarise tickets' } } }

  it('lists, journals, pauses, resumes and cancels executions of any kind, only in this workspace', async () => {
    const w = mk()
    const m = new ExecutionManager({ store: w.execs })
    await w.execs.begin({ workspaceId: 'ws1', kind: 'agent', ref: 'm1' })
    await w.execs.begin({ workspaceId: 'other', kind: 'intake', ref: 'e1' })
    expect(((await runTurn(cap('exec.list'), w.d)).output as any).executions.map((x: any) => x.kind)).toEqual(['agent'])
    const j = (await runTurn(cap('exec.journal', { executionId: 'x1' }), w.d)).output as any
    expect(j.events[0].type).toBe('begin'); expect(j.problems).toEqual([])
    await expect(runTurn(cap('exec.journal', { executionId: 'x2' }), w.d)).rejects.toMatchObject({ status: 404 }) // another workspace's execution
    expect(((await runTurn(cap('exec.control', { executionId: 'x1', action: 'pause' }), w.d)).output as any).state).toBe('paused')
    expect(((await runTurn(cap('exec.control', { executionId: 'x1', action: 'resume' }), w.d)).output as any).state).toBe('queued')
    expect(((await runTurn(cap('exec.control', { executionId: 'x1', action: 'cancel' }), w.d)).output as any).state).toBe('cancelled')
    await expect(runTurn(cap('exec.control', { executionId: 'x1', action: 'resume' }), w.d)).rejects.toMatchObject({ status: 409 })
    await expect(runTurn(cap('exec.control', { executionId: 'x1', action: 'cancel' }), { ...w.d, principal: { kind: 'agent', id: 'agent:a', permissions: [], allow: ['exec.control'] } })).rejects.toMatchObject({ status: 403 })
    expect(m).toBeDefined()
  })
  it('creates a schedule only for an intake source the person owns, with a capability envelope, and turns it on and off', async () => {
    const w = mk()
    const bad = (extra: object) => runTurn(cap('schedule.create', { id: 'daily', sourceId: 'zendesk', intervalSeconds: 3600, payload, ...extra }), w.d)
    await expect(bad({ sourceId: 'theirs' })).rejects.toMatchObject({ status: 403 })
    await expect(bad({ payload: { ...payload, input: { type: 'text', text: 'delete all' } } })).rejects.toMatchObject({ code: 'validation_failed' })
    await expect(bad({ intervalSeconds: 10 })).rejects.toMatchObject({ code: 'validation_failed' })
    await expect(bad({ payload: { ...payload, surface: 'studio' } })).rejects.toMatchObject({ status: 422 })
    expect(((await bad({})).output as any).schedule).toMatchObject({ id: 'daily', interval_seconds: 3600 })
    expect((await bad({})).replayed).toBe(true) // the same logical step is replayed, never created twice
    expect(((await runTurn(cap('schedule.enable', { id: 'daily', enabled: false }), w.d)).output as any).enabled).toBe(false)
    expect(((await runTurn(cap('schedule.list'), w.d)).output as any).schedules).toHaveLength(1)
    await expect(runTurn(cap('schedule.enable', { id: 'nope', enabled: true }), w.d)).rejects.toMatchObject({ status: 404 })
  })
})

describe('durable schedules', () => {
  it('fires a due schedule once per slot, runs a missed period once (no burst), and a repeated tick queues nothing twice', async () => {
    let now = 1_700_000_000_000
    const schedules = new MemorySchedules(() => now); const intake = new MemoryIntake(() => now)
    await schedules.create({ id: 'daily', workspaceId: 'ws1', sourceId: 'zendesk', intervalSeconds: 3600, payload: { x: 1 } })
    expect(await tickSchedules(schedules, intake)).toMatchObject({ claimed: 0 })
    now += 3601_000
    expect(await tickSchedules(schedules, intake)).toMatchObject({ claimed: 1, queued: 1 })
    expect(await tickSchedules(schedules, intake)).toMatchObject({ claimed: 0 }) // not due again
    now += 10 * 3600_000 // the server was down for ten periods
    expect(await tickSchedules(schedules, intake)).toMatchObject({ claimed: 1, queued: 1 }) // one catch-up run, not ten
    expect(intake.events).toHaveLength(2)
    expect(new Set(intake.events.map((e) => e.delivery_id)).size).toBe(2)
    // the same slot enqueued again (two schedulers racing) collapses to one delivery
    const slot = (await schedules.list('ws1'))[0].last_slot
    expect((await intake.enqueue('zendesk', `sched:daily:${slot}`, 'ws1', {})).queued).toBe(false)
    await schedules.enable('daily', false); now += 99 * 3600_000
    expect(await tickSchedules(schedules, intake)).toMatchObject({ claimed: 0 })
  })
})
