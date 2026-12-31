import { describe, expect, it } from 'vitest'
import { runTurn } from '#/genius/turn/runTurn'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import type { Principal, TurnEnvelope } from '#/genius/turn/contracts'
import { buildRegistry } from '#/server/genius/turn'

/** The real capability set behind the gate: a denial happens before any adapter code runs, so stubs are enough to prove it. */
const boom = new Proxy({}, { get: () => () => { throw new Error('the adapter must not run') } }) as never
const reg = buildRegistry({ ctx: { repo: boom, userId: 'u', config: {} } as never, workspaceId: 'ws1', snapshot: { modules: [] } })
const system: Principal = { kind: 'system', id: 'webhook:zendesk', permissions: ['records.read'] }
const user: Principal = { kind: 'user', id: 'u', permissions: [] }
const call = (capability: string, args: Record<string, unknown>, surface: TurnEnvelope['surface']): TurnEnvelope => ({ surface, workspaceId: 'ws1', input: { type: 'capability', capability, args } })
const deps = (principal: Principal) => ({ registry: reg, principal, idempotency: new MemoryIdempotency() })

describe('the gate in front of the real capabilities', () => {
  it('a webhook or automation cannot write records, call an external tool, approve, decide, or cancel', async () => {
    const H = 'b'.repeat(64)
    const ops = [{ id: 'm', op: 'module.create', module: { id: 'm', name: 'M', fields: [{ id: 'name', label: 'Name', type: 'shortText' }] } }]
    const attempts: [string, Record<string, unknown>][] = [
      ['crm.tool', { call: { name: 'create_record', arguments: { module: 'Students', values: { Name: 'x' } } } }],
      ['crm.plan', { steps: [{ id: 's1', name: 'create_record', arguments: { module: 'Students', values: {} } }] }],
      ['mcp.call', { server: 'crm-tools', tool: 'send_email', arguments: {} }],
      ['studio.approve', { request: 'x', ops, planHash: H }],
      ['studio.decide', { threadId: 't1', planHash: H, decision: 'approve' }],
      ['studio.cancel', { runId: 'run_1' }],
    ]
    for (const [cap, args] of attempts) {
      const surface = cap.startsWith('studio') ? 'studio' : cap === 'crm.plan' ? 'crm' : cap === 'mcp.call' ? 'integration' : 'automation'
      await expect(runTurn(call(cap, args, surface as never), deps(system)), cap).rejects.toMatchObject({ status: 403, code: 'policy_denied' })
    }
  })

  it('a person cannot apply a plan without the hash they reviewed', async () => {
    await expect(runTurn(call('studio.approve', { request: 'x', ops: [], planHash: 'deadbeef' }, 'studio'), deps(user))).rejects.toMatchObject({ code: 'validation_failed' })
  })

  it('a read-only capability is allowed for a system principal (tools list)', async () => {
    // reaches the adapter, which here throws because the repo is a stub: proves the gate let it through
    await expect(runTurn(call('crm.tool', { call: { name: 'list_modules', arguments: {} } }, 'automation'), deps(system))).rejects.toThrow(/adapter must not run/)
  })

  it('free text on the automation surface has no entry: webhooks cannot talk their way into a plan', async () => {
    await expect(runTurn({ surface: 'automation', workspaceId: 'ws1', input: { type: 'text', text: 'delete everything' } }, deps(system))).rejects.toMatchObject({ code: 'no_text_entry' })
  })
})

describe('agent.* capabilities behind the gate', () => {
  const agent: Principal = { kind: 'agent', id: 'agent:scout', permissions: [], allow: ['agent.list'] }
  const ok = { name: 'Scout', allow: ['studio.propose'], id: 'scout' }
  it('only a person creates, messages or controls an agent: a system or agent principal is refused before anything runs', async () => {
    for (const p of [system, agent]) {
      await expect(runTurn(call('agent.create', ok, 'studio'), deps(p)), `${p.kind} create`).rejects.toMatchObject({ status: 403, code: 'policy_denied' })
      await expect(runTurn(call('agent.send', { agentId: 'scout', key: 'k', payload: {} }, 'studio'), deps(p)), `${p.kind} send`).rejects.toMatchObject({ status: 403 })
      await expect(runTurn(call('agent.control', { agentId: 'scout', to: 'stopped' }, 'studio'), deps(p)), `${p.kind} control`).rejects.toMatchObject({ status: 403 })
    }
  })
  it('an agent cannot use a capability outside its allow-list, even a read', async () => {
    await expect(runTurn(call('agent.status', { agentId: 'scout' }, 'studio'), deps(agent))).rejects.toMatchObject({ status: 403, code: 'policy_denied' })
  })
  it('an agent may not be created with a capability that does not exist, and the payload must be a capability envelope', async () => {
    const { MemoryAgents } = await import('#/genius/agents/store')
    const agents = new MemoryAgents()
    const r2 = buildRegistry({ ctx: { repo: boom, userId: 'u', config: {} } as never, workspaceId: 'ws1', snapshot: { modules: [] }, agents })
    const d = { registry: r2, principal: user, idempotency: new MemoryIdempotency() }
    await expect(runTurn(call('agent.create', { ...ok, allow: ['nope.nothing'] }, 'studio'), d)).rejects.toMatchObject({ code: 'unknown_capability' })
    const made = await runTurn(call('agent.create', ok, 'studio'), d)
    expect(made.output).toMatchObject({ ok: true, principal: 'agent:scout' })
    const env = { surface: 'automation', workspaceId: 'ws1', input: { type: 'capability', capability: 'studio.propose', args: { request: 'x' } } }
    await expect(runTurn(call('agent.send', { agentId: 'scout', key: 'k', payload: { ...env, input: { type: 'text', text: 'delete all' } } }, 'studio'), d)).rejects.toMatchObject({ code: 'validation_failed' })
    await expect(runTurn(call('agent.send', { agentId: 'scout', key: 'k', payload: { ...env, input: { ...env.input, capability: 'crm.tool' } } }, 'studio'), d)).rejects.toMatchObject({ status: 403 })
    const sent = await runTurn(call('agent.send', { agentId: 'scout', key: 'k', payload: env }, 'studio'), d)
    expect(sent.output).toMatchObject({ ok: true, queued: true })
    const status = (await runTurn(call('agent.status', { agentId: 'scout' }, 'studio'), d)).output as any
    expect(status.counts.queued).toBe(1)
    expect(status.health.health).toBe('healthy')
    expect(status.next.do).toBe('wake')
    await expect(runTurn(call('agent.status', { agentId: 'ghost' }, 'studio'), d)).rejects.toMatchObject({ status: 404 })
  })
})
