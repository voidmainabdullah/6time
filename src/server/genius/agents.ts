import { IntakeEnvelope, runAsOwner } from './intake'
import { principalIdOf, type Agent, type AgentMessage } from '#/genius/agents/contracts'
import { tickAll, tickAgent, type RuntimeDeps } from '#/genius/agents/runtime'
import { RpcAgents, type AgentStore } from '#/genius/agents/store'
import type { ExecutionManager } from '#/genius/exec/manager'
import { adminClient } from '#/server/context'
import { execManagerFor } from './execs'
import { readConfig } from '#/server/env'

/** the agents' durable store (service role): an agent's mail, state, heartbeats and history never live in the browser */
export const agentStore = (): AgentStore => new RpcAgents(adminClient(readConfig()) as never)

/**
 * Deliver one message as the agent: the payload is a capability envelope, run through the same runTurn as everything else, as an
 * `agent` principal restricted to its allow-list. It can read and propose; a person approves any change.
 */
export async function deliverAsAgent(agent: Agent, message: AgentMessage): Promise<{ turnId: string; capability: string }> {
  const envelope = IntakeEnvelope.parse(message.payload)
  const r = await runAsOwner({ ownerUserId: agent.owner_user_id, workspaceId: agent.workspace_id, principalId: principalIdOf(agent.id), sourceId: `agent-${agent.id}`.slice(0, 40), kind: 'agent', allow: agent.allow }, envelope)
  return { turnId: r.turnId, capability: r.capability }
}

/** each delivery is a journaled Execution too (kind `agent`, ref = message id): deadline, pause/cancel at the start, one journal */
export async function deliverJournaled(agent: Agent, message: AgentMessage, m: ExecutionManager = execManagerFor()) {
  let result: { turnId: string; capability: string } | undefined
  try {
    const out = await m.run({ workspaceId: agent.workspace_id, kind: 'agent', ref: message.id, maxAttempts: 5, deadlineS: 6 * 3600 }, async (c) => {
      await c.throwIfStopped()
      await c.event('message', { agent: agent.id, sender: message.sender, attempt: message.attempts })
      result = await deliverAsAgent(agent, message)
    })
    if (result) return result
    if (out.replayed && out.state === 'succeeded') return { turnId: 'replayed', capability: 'replayed' }
    throw new Error(out.error ?? `execution ${out.state}`)
  } catch (err) {
    if (err instanceof Error && /execution store unavailable/.test(err.message)) return deliverAsAgent(agent, message)
    throw err
  }
}
export const runtimeDeps = (store: AgentStore = agentStore()): RuntimeDeps => ({ store, deliver: deliverJournaled })
/** one supervisor pass over every agent (called by the scheduler through /api/queue-drain) */
export const tickAgents = (store?: AgentStore) => tickAll(runtimeDeps(store))
export { tickAgent }
