import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import type { CrmModuleRow, CrmRecordRow } from '#/lib/crm/types'
import { ConfirmationAuthority, CONFIRM_TTL_MS } from '#/genius/turn/confirmation'
import type { ActionPreview, PendingApproval, Principal, TurnEnvelope } from '#/genius/turn/contracts'
import { MemoryIdempotency, type IdempotencyStore } from '#/genius/turn/idempotency'
import { authorize, DIRECT_USER_ACTIONS } from '#/genius/turn/policy'
import { runTurn } from '#/genius/turn/runTurn'
import type { CrmRepository } from '#/server/crm/repository'
import { ApiError } from '#/server/http'
import { ask } from '#/server/genius/assistant'
import { clearMcpCache } from '#/server/genius/mcp'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'
import { buildRegistry, handleTurn } from '#/server/genius/turn'

const WS = 'ws1'
const SECRET = 'unit-test-signing-secret-not-a-real-one-0123456789'
const user: Principal = { kind: 'user', id: 'u1', permissions: [] }
const FIELDS = [
  { id: 'f_name', name: 'name', label: 'Name', type: 'shortText' },
  { id: 'f_city', name: 'city', label: 'City', type: 'shortText' },
  { id: 'f_stage', name: 'stage', label: 'Stage', type: 'dropdown', options: [{ id: 'o_new', label: 'New' }, { id: 'o_won', label: 'Won' }] },
  { id: 'f_boss', name: 'boss', label: 'Boss', type: 'relationship', relation: { moduleId: 'm1', cardinality: 'many-to-one' } },
]
const MODULE = { id: 'm1', workspaceId: WS, name: 'Leads', kind: 'custom', order: 0, version: 1, createdAt: '', updatedAt: '', deletedAt: null, fields: FIELDS } as unknown as CrmModuleRow

/** rows in memory with the same optimistic version check as the database */
function world() {
  const rows = new Map<string, CrmRecordRow>()
  const writes: string[] = []
  const row = (id: string, data: Record<string, unknown>, version = 1): CrmRecordRow => ({ id, workspaceId: WS, moduleId: 'm1', data, meta: {}, archived: false, version, createdBy: null, updatedBy: null, createdAt: '', updatedAt: '', deletedAt: null })
  rows.set('r1', row('r1', { f_name: 'Ada', f_city: 'London', f_stage: 'o_new' }))
  rows.set('r2', row('r2', { f_name: 'Grace', f_city: 'Paris', f_stage: 'o_new' }))
  const repo = {
    listWorkspaces: async () => [{ id: WS, permissions: ROLE_PERMISSIONS.owner }],
    snapshot: async () => ({ modules: [MODULE] }),
    queryRecords: async () => ({ total: 0, records: [] }),
    related: async () => [],
    getRecord: async (_ws: string, id: string) => { const r = rows.get(id); if (!r) throw new ApiError(404, 'not_found', 'No such record'); return r },
    writeRecord: async (_ws: string, w: { op: string; id: string; data?: Record<string, unknown>; expectedVersion?: number }) => {
      const prev = rows.get(w.id)
      if (prev && w.expectedVersion !== prev.version) throw new ApiError(409, 'version_conflict', 'changed')
      writes.push(`${w.op}:${w.id}`)
      const next = { ...row(w.id, { ...(prev?.data ?? {}), ...(w.data ?? {}) }, (prev?.version ?? 0) + 1), deletedAt: w.op === 'delete' ? 'now' : null }
      rows.set(w.id, next)
      return { value: next }
    },
  } as unknown as CrmRepository
  return { repo, rows, writes }
}

function setup(o: { secret?: string | null; store?: IdempotencyStore; now?: () => number } = {}) {
  const w = world()
  const store = o.store ?? new MemoryIdempotency()
  const confirm = new ConfirmationAuthority({ secret: o.secret === null ? undefined : (o.secret ?? SECRET), store, now: o.now })
  const registry = buildRegistry({ ctx: { repo: w.repo, userId: 'u1', config: {} } as never, workspaceId: WS, snapshot: { modules: [] }, confirm })
  const turn = async (capability: string, args: Record<string, unknown>, p: Principal = user, surface: TurnEnvelope['surface'] = capability === 'mcp.call' ? 'integration' : 'crm') =>
    (await runTurn({ surface, workspaceId: WS, input: { type: 'capability', capability, args } }, { registry, principal: p, idempotency: store, confirm })).output as any
  return { ...w, store, confirm, registry, turn }
}
const call = (name: string, args: Record<string, unknown>) => ({ call: { name, arguments: args } })
const approve = (a: PendingApproval) => ({ ...a.args, confirmation: a.token })
const UPDATE = call('update_record', { recordId: 'r1', values: { City: 'Rome' } })

describe('confirmation token', () => {
  const preview: ActionPreview = { title: 'x', items: [] }
  const base = { principalId: 'u1', workspaceId: WS, capability: 'crm.tool', args: { b: 2, a: { d: 1, c: [1, 2] } } }
  const make = (now = () => 1_000_000) => new ConfirmationAuthority({ secret: SECRET, store: new MemoryIdempotency(), now })

  it('verifies for the same person, workspace, capability and arguments, whatever the key order', async () => {
    const c = make()
    const { token } = await c.issue({ ...base, preview })
    await expect(c.verify(token, { ...base, args: { a: { c: [1, 2], d: 1 }, b: 2 } })).resolves.toMatchObject({ sub: 'u1' })
  })
  it('is refused for another person, workspace, capability or any changed argument', async () => {
    const c = make()
    const { token } = await c.issue({ ...base, preview })
    for (const x of [{ principalId: 'u2' }, { workspaceId: 'ws2' }, { capability: 'mcp.call' }, { args: { ...base.args, b: 3 } }]) await expect(c.verify(token, { ...base, ...x })).rejects.toMatchObject({ status: 403, code: 'approval_mismatch' })
  })
  it('is refused when forged, altered, signed with another secret, or expired', async () => {
    let now = 1_000_000
    const c = make(() => now)
    const { token } = await c.issue({ ...base, preview })
    const [p, s] = token.split('.')
    const claims = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/')))
    const altered = `${btoa(JSON.stringify({ ...claims, exp: claims.exp * 2 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.${s}`
    for (const bad of ['', 'true', 'a.b', `${p}.`, `${p}.${s}.x`, altered]) await expect(c.verify(bad, base), bad).rejects.toMatchObject({ status: 403, code: 'approval_invalid' })
    const other = new ConfirmationAuthority({ secret: `${SECRET}-other`, store: new MemoryIdempotency(), now: () => now })
    await expect(other.verify(token, base)).rejects.toMatchObject({ code: 'approval_invalid' })
    now += CONFIRM_TTL_MS + 1
    await expect(c.verify(token, base)).rejects.toMatchObject({ status: 410, code: 'approval_expired' })
  })
  it('works once, even long after the store would let an abandoned claim be taken over', async () => {
    let now = 1_000_000
    const c = new ConfirmationAuthority({ secret: SECRET, store: new MemoryIdempotency(() => now), now: () => now })
    const v = await c.verify((await c.issue({ ...base, preview })).token, base)
    await c.consume(v, 't1')
    now += 6 * 60_000
    await expect(c.consume(v, 't2')).rejects.toMatchObject({ status: 409, code: 'approval_used' })
  })
  it('fails closed without a usable secret or when the single-use store is down', async () => {
    for (const secret of [undefined, '', 'short']) {
      const c = new ConfirmationAuthority({ secret, store: new MemoryIdempotency() })
      await expect(c.issue({ ...base, preview })).rejects.toMatchObject({ status: 503, code: 'setup_required' })
      await expect(c.verify('a.b', base)).rejects.toMatchObject({ status: 503, code: 'setup_required' })
    }
    const down = new ConfirmationAuthority({ secret: SECRET, store: { claim: async () => { throw new Error('down') }, finish: async () => undefined } })
    const v = await down.verify((await down.issue({ ...base, preview })).token, base)
    await expect(down.consume(v, 't')).rejects.toMatchObject({ status: 503, code: 'approval_store_unavailable' })
  })
})

describe('crm.tool: preview first, write only with the token', () => {
  it.each([
    ['create_record', { module: 'Leads', values: { Name: 'Bob', Stage: 'Won' } }, [{ label: 'Name', before: '', after: 'Bob' }, { label: 'Stage', before: '', after: 'Won' }]],
    ['update_record', { recordId: 'r1', values: { City: 'Rome' } }, [{ label: 'City', before: 'London', after: 'Rome' }]],
    ['move_stage', { recordId: 'r1', stage: 'Won' }, [{ label: 'Stage', before: 'New', after: 'Won' }]],
    ['link_records', { recordId: 'r1', field: 'Boss', targetId: 'r2' }, [{ label: 'Boss', before: '', after: 'Grace' }]],
    ['delete_record', { recordId: 'r1' }, []],
  ])('%s shows exactly what will change, writes nothing, then runs once when approved', async (name, args, changes) => {
    const s = setup()
    const first = await s.turn('crm.tool', call(name, args))
    expect(first).toMatchObject({ ok: true, needsConfirmation: true, approval: { capability: 'crm.tool' } })
    expect(first.approval.preview.items).toHaveLength(1)
    expect(first.approval.preview.items[0].changes).toEqual(changes)
    expect(first.approval.preview.items[0].destructive).toBe(name === 'delete_record')
    expect(s.writes).toEqual([])
    const second = await s.turn('crm.tool', approve(first.approval))
    expect(second.step).toMatchObject({ status: 'succeeded', verified: true })
    expect(s.writes).toHaveLength(1)
    await expect(s.turn('crm.tool', approve(first.approval))).rejects.toMatchObject({ status: 409 })
    expect(s.writes).toHaveLength(1)
  })
  it('a client boolean is no longer accepted', async () => {
    const s = setup()
    await expect(s.turn('crm.tool', { ...UPDATE, confirmed: true })).rejects.toMatchObject({ status: 422 })
    await expect(s.turn('crm.plan', { steps: [{ id: 'a', name: 'delete_record', arguments: { recordId: 'r1' } }], confirmedStepIds: ['a'] })).rejects.toMatchObject({ status: 422 })
    await expect(s.turn('mcp.call', { server: 'x', tool: 'y', confirmed: true })).rejects.toMatchObject({ status: 422 })
    expect(s.writes).toEqual([])
  })
  it('a token for one change cannot apply another', async () => {
    const s = setup()
    const { approval } = await s.turn('crm.tool', UPDATE)
    await expect(s.turn('crm.tool', { ...call('delete_record', { recordId: 'r1' }), confirmation: approval.token })).rejects.toMatchObject({ code: 'approval_mismatch' })
    await expect(s.turn('crm.tool', { ...call('update_record', { recordId: 'r1', values: { City: 'Oslo' } }), confirmation: approval.token })).rejects.toMatchObject({ code: 'approval_mismatch' })
    await expect(s.turn('crm.tool', approve(approval), { ...user, id: 'u2' })).rejects.toMatchObject({ code: 'approval_mismatch' })
    expect(s.writes).toEqual([])
  })
  it('is refused when the record changed after the preview was shown', async () => {
    const s = setup()
    const { approval } = await s.turn('crm.tool', UPDATE)
    s.rows.set('r1', { ...s.rows.get('r1')!, data: { ...s.rows.get('r1')!.data, f_city: 'Berlin' }, version: 2 })
    await expect(s.turn('crm.tool', approve(approval))).rejects.toMatchObject({ status: 409, code: 'approval_stale' })
    expect(s.writes).toEqual([])
  })
  it('two copies of the same approval sent together write once', async () => {
    const s = setup()
    const { approval } = await s.turn('crm.tool', UPDATE)
    const r = await Promise.allSettled([s.turn('crm.tool', approve(approval)), s.turn('crm.tool', approve(approval))])
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    expect(s.writes).toEqual(['update:r1'])
  })
  it('fails closed without the signing secret, while reads keep working', async () => {
    const s = setup({ secret: null })
    await expect(s.turn('crm.tool', UPDATE)).rejects.toMatchObject({ status: 503, code: 'setup_required' })
    await expect(s.turn('crm.tool', { ...UPDATE, confirmation: 'a.b' })).rejects.toMatchObject({ status: 503 })
    expect(s.writes).toEqual([])
    expect((await s.turn('crm.tool', call('get_record', { recordId: 'r1' }))).step.status).toBe('succeeded')
  })
  it('a change that cannot be made is explained and gets no token', async () => {
    const s = setup()
    const r = await s.turn('crm.tool', call('update_record', { recordId: 'r1', values: { Nope: 1 } }))
    expect(r.approval).toBeUndefined()
    expect(r.step.status).toBe('failed')
  })
  it('system and agent principals never get a preview token or a write, even holding a person\'s token', async () => {
    const s = setup()
    const { approval } = await s.turn('crm.tool', UPDATE)
    for (const kind of ['system', 'agent'] as const) {
      await expect(s.turn('crm.tool', UPDATE, { kind, id: 'u1', permissions: [] }, 'automation')).rejects.toMatchObject({ code: 'policy_denied' })
      await expect(s.turn('crm.tool', approve(approval), { kind, id: 'u1', permissions: [] }, 'automation')).rejects.toMatchObject({ code: 'policy_denied' })
    }
    expect(s.writes).toEqual([])
  })
})

describe('crm.plan: one token for the whole plan', () => {
  const steps = [
    { id: 'a', name: 'update_record', arguments: { recordId: 'r1', values: { City: 'Rome' } } },
    { id: 'b', name: 'move_stage', arguments: { recordId: 'r1', stage: 'Won' } },
    { id: 'c', name: 'delete_record', arguments: { recordId: 'r2' } },
  ]
  it('previews every write, runs them all once approved, including two steps on the same record', async () => {
    const s = setup()
    const first = await s.turn('crm.plan', { steps })
    expect(first.approval.preview.items.map((i: { id: string }) => i.id)).toEqual(['a', 'b', 'c'])
    expect(s.writes).toEqual([])
    const done = await s.turn('crm.plan', approve(first.approval))
    expect(done).toMatchObject({ verified: true })
    expect(s.writes).toEqual(['update:r1', 'update:r1', 'delete:r2'])
  })
  it('refuses a plan with an added or changed step', async () => {
    const s = setup()
    const { approval } = await s.turn('crm.plan', { steps: steps.slice(0, 1) })
    await expect(s.turn('crm.plan', { steps, confirmation: approval.token })).rejects.toMatchObject({ code: 'approval_mismatch' })
    expect(s.writes).toEqual([])
  })
  it('a read-only plan needs no approval', async () => {
    const s = setup()
    const r = await s.turn('crm.plan', { steps: [{ id: 'a', name: 'get_record', arguments: { recordId: 'r1' } }] })
    expect(r.steps[0].status).toBe('succeeded')
  })
})

describe('crm.ask: the model only proposes', () => {
  const askWith = (s: ReturnType<typeof setup>, toolCalls: { name: string; arguments: string }[], message = 'Set the city of Ada to Rome') =>
    ask({
      repo: s.repo, userId: 'u1', ai: {} as never, model: (async () => ({ content: '', toolCalls })) as never,
      propose: (c, preview) => s.confirm.issue({ principalId: 'u1', workspaceId: WS, capability: 'crm.tool', args: { call: c }, preview }),
    }, { op: 'ask', workspaceId: WS, message })

  it('turns every write tool call into a pending proposal, and each is applied only through its own approval', async () => {
    const s = setup()
    const r = await askWith(s, [
      { name: 'update_record', arguments: JSON.stringify({ recordId: 'r1', values: { City: 'Rome' } }) },
      { name: 'move_stage', arguments: JSON.stringify({ recordId: 'r2', stage: 'Won' }) },
      { name: 'create_record', arguments: JSON.stringify({ module: 'Leads', values: { Name: 'Bob' } }) },
    ], 'Set the city of Ada to Rome, move Grace to Won and add Bob')
    expect(s.writes).toEqual([])
    expect(r.pending).toBe(true)
    expect(r.approvals).toHaveLength(3)
    expect(r.steps.every((x) => x.status === 'awaiting_confirmation')).toBe(true)
    expect(r.answer).toMatch(/Nothing has been changed/i)
    const done = await s.turn('crm.tool', approve(r.approvals[0]))
    expect(done.step.status).toBe('succeeded')
    expect(s.writes).toEqual(['update:r1'])
  })
  it('without the signing secret nothing is proposed and nothing is written', async () => {
    const s = setup({ secret: null })
    const r = await askWith(s, [{ name: 'update_record', arguments: JSON.stringify({ recordId: 'r1', values: { City: 'Rome' } }) }])
    expect(r.approvals).toEqual([])
    expect(r.steps[0].status).toBe('failed')
    expect(s.writes).toEqual([])
  })
  it('the capability itself is a read: it has no way to write', () => {
    const c = setup().registry.get('crm.ask')!
    expect(typeof c.effect === 'function' ? c.effect({ message: 'delete r1' }) : c.effect).toBe('read')
  })
  it('a command from a system or agent principal is refused before the model runs', async () => {
    const s = setup()
    await expect(s.turn('crm.ask', { message: 'Delete lead Ada' }, { kind: 'agent', id: 'a', permissions: [] })).rejects.toMatchObject({ status: 403 })
  })
})

describe('mcp.call: external writes', () => {
  const sent: { name: string; arguments: unknown }[] = []
  beforeEach(() => {
    clearMcpCache(); sent.length = 0
    vi.stubEnv('GENIUS_MCP_SERVERS', JSON.stringify([{ id: 'docs', url: 'https://mcp.example.com/mcp' }]))
    vi.stubGlobal('fetch', (async (_u: string, init: { body: string }) => {
      const m = JSON.parse(init.body)
      if (m.id === undefined) return new Response(null, { status: 202 })
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'content-type': 'application/json' } })
      if (m.method === 'tools/list') return ok({ tools: [{ name: 'search', annotations: { readOnlyHint: true } }, { name: 'publish' }] })
      if (m.method === 'tools/call') { sent.push(m.params); return ok({ content: [{ type: 'text', text: 'ran' }] }) }
      return ok({})
    }) as never)
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('shows the exact inputs, sends nothing, then runs once when approved', async () => {
    const s = setup()
    const args = { server: 'docs', tool: 'publish', arguments: { title: 'Hello', to: ['a', 'b'] } }
    const first = await s.turn('mcp.call', args)
    expect(first.approval.preview.items[0]).toMatchObject({ external: true, changes: [{ label: 'Provider', before: '', after: 'docs · MCP' }, { label: 'Connection', before: '', after: 'docs' }, { label: 'title', before: '', after: 'Hello' }, { label: 'to', before: '', after: '["a","b"]' }] })
    expect(sent).toEqual([])
    await expect(s.turn('mcp.call', { ...args, arguments: { title: 'Changed' }, confirmation: first.approval.token })).rejects.toMatchObject({ code: 'approval_mismatch' })
    expect(await s.turn('mcp.call', approve(first.approval))).toMatchObject({ ok: true, write: true })
    await expect(s.turn('mcp.call', approve(first.approval))).rejects.toMatchObject({ code: 'approval_used' })
    expect(sent).toHaveLength(1)
  })
  it('a read-only tool runs at once, with or without the secret', async () => {
    expect(await setup({ secret: null }).turn('mcp.call', { server: 'docs', tool: 'search', arguments: {} })).toMatchObject({ ok: true, write: false })
  })
})

describe('through handleTurn, as the route calls it', () => {
  afterEach(() => vi.unstubAllEnvs())
  const run = (w: ReturnType<typeof world>, execs: MemoryExecs, idempotency: MemoryIdempotency, args: Record<string, unknown>, requestId?: string) =>
    // its own user: the 30-per-minute limiter is shared by every test in this file
    handleTurn({ repo: w.repo, userId: 'u_turn', config: {} } as never, { surface: 'crm', workspaceId: WS, ...(requestId ? { requestId } : {}), input: { type: 'capability', capability: 'crm.tool', args } }, { execs: new ExecutionManager({ store: execs }), idempotency })

  it('signs with the server secret, never stores the token, and replays a retried approval instead of writing twice', async () => {
    vi.stubEnv('EXECUTION_SIGNING_SECRET', SECRET)
    const w = world(), execs = new MemoryExecs(), idem = new MemoryIdempotency()
    const first = (await run(w, execs, idem, UPDATE, 'req_preview_01')).output as { approval: PendingApproval }
    const a = await run(w, execs, idem, approve(first.approval), 'req_approve_01')
    const b = await run(w, execs, idem, approve(first.approval), 'req_approve_01')
    expect(a.output).toMatchObject({ step: { status: 'succeeded' } })
    expect(b).toMatchObject({ replayed: true, output: { step: { status: 'succeeded' } } })
    expect(w.writes).toEqual(['update:r1'])
    expect(JSON.stringify([...execs.rows.values()])).not.toContain(first.approval.token)
  })
  it('refuses every write when the server has no signing secret', async () => {
    vi.stubEnv('EXECUTION_SIGNING_SECRET', '')
    const w = world()
    await expect(run(w, new MemoryExecs(), new MemoryIdempotency(), UPDATE)).rejects.toMatchObject({ status: 503, code: 'setup_required' })
    expect(w.writes).toEqual([])
  })
})

describe('the gate', () => {
  const w = { principal: user, tenantId: WS, workspaceId: WS, effect: 'write' as const }
  it('being signed in is not an approval', () => {
    expect(authorize({ ...w, capability: { id: 'crm.tool' }, approval: 'token' })).toMatchObject({ allow: false })
    expect(authorize({ ...w, capability: { id: 'crm.new' }, approval: 'user', direct: true })).toMatchObject({ allow: false })
    expect(authorize({ ...w, capability: { id: 'crm.new' }, approval: 'none', direct: true })).toMatchObject({ allow: false })
  })
  it('allows a verified token, and a preview only under its own rule', () => {
    expect(authorize({ ...w, capability: { id: 'crm.tool' }, approval: 'token', confirmation: 'verified' })).toMatchObject({ allow: true, rule: 'user-writes-with-approval' })
    expect(authorize({ ...w, capability: { id: 'crm.tool' }, approval: 'token', confirmation: 'preview' })).toMatchObject({ allow: true, rule: 'user-preview-only' })
  })
  it('a person\'s own button may run a listed control action, but free text never can', () => {
    expect(authorize({ ...w, capability: { id: 'agent.control' }, approval: 'user', direct: true })).toMatchObject({ allow: true, rule: 'direct-user-action' })
    expect(authorize({ ...w, capability: { id: 'agent.control' }, approval: 'user', direct: false })).toMatchObject({ allow: false })
  })
  it('every registered write needs a plan hash, a token, or is a listed control action; none of those touch records or external tools', () => {
    const args: Record<string, unknown> = { 'crm.tool': UPDATE, 'crm.plan': { steps: [{ id: 'a', name: 'delete_record', arguments: {} }] }, 'studio.decide': { decision: 'reject' } }
    for (const c of setup().registry.all()) {
      const i = args[c.id] ?? {}
      const effect = typeof c.effect === 'function' ? c.effect(i) : c.effect
      const mode = typeof c.approval === 'function' ? c.approval(i) : c.approval
      if (effect === 'read') continue
      expect(mode === 'planHash' || mode === 'token' || (mode === 'user' && DIRECT_USER_ACTIONS.has(c.id)), c.id).toBe(true)
      if (mode === 'token') expect(typeof c.preview, c.id).toBe('function')
    }
    // The only CRM-namespace direct control is pausing/revoking an already approved recurring rule.
    // It never dispatches a provider action; record writes and all MCP calls still require reviewed tokens.
    for (const id of DIRECT_USER_ACTIONS) if (id !== 'crm.salesStop') expect(id).not.toMatch(/^(crm|mcp)\./)
    expect([...DIRECT_USER_ACTIONS].filter(id=>/^crm\./.test(id))).toEqual(['crm.salesStop'])
  })
})
