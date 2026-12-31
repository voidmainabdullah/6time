import type { Agent, AgentMessage, Snapshot } from './contracts'
import { HEARTBEAT_S } from './health'
import { decide, type Decision } from './supervisor'
import type { AgentStore } from './store'

/**
 * The agent runtime: one supervisor tick. For each agent it asks the supervisor what to do, applies that through compare-and-set
 * transitions (so two ticks never both wake one agent), delivers waiting messages within the agent's budget, records every run, and
 * beats the heartbeat. A message that fails is retried by the inbox (backoff, dead-letter); an agent whose messages keep failing
 * is marked failed and handed back to the supervisor's restart budget.
 */
export interface RuntimeDeps {
  store: AgentStore
  /** runs one message as the agent (through runTurn); returns the turn id */
  deliver: (agent: Agent, message: AgentMessage) => Promise<{ turnId: string; capability?: string }>
  now?: () => number
  /** consecutive failed deliveries in one wake that mark the agent failed */
  failAfter?: number
}
export interface TickReport { agent: string; decision: Decision['do']; why: string; health: string; delivered: number; failed: number }

export async function tickAgent(d: RuntimeDeps, snap: Snapshot): Promise<TickReport> {
  const now = d.now?.() ?? Date.now()
  const dec = decide(snap, now)
  const a = snap.agent
  const rep: TickReport = { agent: a.id, decision: dec.do, why: dec.why, health: dec.health, delivered: 0, failed: 0 }
  const move = (from: Agent['state'], to: Agent['state'], err?: string) => d.store.setState(a.id, from, to, err)

  switch (dec.do) {
    case 'none': return rep
    case 'sleep': await move('idle', 'sleeping'); return rep
    case 'quarantine': await move('failed', 'quarantined', dec.why); return rep
    case 'fail': await move(a.state, 'failed', dec.why); return rep
    case 'restart': await move('failed', 'waking'); await move('waking', 'running'); break
    case 'wake': if (!(await move(a.state, 'waking'))) return { ...rep, decision: 'none', why: 'another worker woke it first' }; await move('waking', 'running'); break
  }
  // running: deliver within the budget the supervisor computed
  const batch = dec.do === 'wake' ? dec.batch : 1
  const msgs = await d.store.receive(a.id, batch)
  let consecutive = 0
  for (const m of msgs) {
    const run = await d.store.runStart(a.id, m.id, null, null)
    // a long message still beats: without it a working agent looks dead after five minutes and its message is handed out twice
    const beating = setInterval(() => { void d.store.beat(a.id).catch(() => undefined) }, HEARTBEAT_S * 1000)
    try {
      const r = await d.deliver(a, m)
      await d.store.runFinish(run, true, null, { turnId: r.turnId, capability: r.capability })
      await d.store.ack(m.id, true, null)
      rep.delivered++; consecutive = 0
      // agent-to-agent messaging: the sender of a task gets a `result` in its own inbox (trusted code posts it; an agent itself cannot write)
      if (m.sender.startsWith('agent:')) await d.store.send(m.sender.slice(6), { sender: `agent:${a.id}`, thread: m.thread_id, kind: 'result', payload: { inReplyTo: m.id, ok: true, turnId: r.turnId, capability: r.capability ?? null }, key: `result:${m.id}` }).catch(() => undefined)
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 300) : 'failed'
      await d.store.runFinish(run, false, msg)
      await d.store.ack(m.id, false, msg)
      rep.failed++; consecutive++
      if (consecutive >= (d.failAfter ?? 3)) break
    } finally { clearInterval(beating) }
    await d.store.beat(a.id)
  }
  // failures count across wakes too (one message per wake is normal): enough recent failures and no success this wake means failed
  const limit = d.failAfter ?? 3
  if (consecutive >= limit || (rep.failed > 0 && rep.delivered === 0 && snap.failures_last_hour + rep.failed >= limit)) await move('running', 'failed', 'repeated delivery failures')
  else await move('running', 'idle')
  return rep
}

export async function tickAll(d: RuntimeDeps, workspaceId: string | null = null): Promise<TickReport[]> {
  const out: TickReport[] = []
  for (const s of await d.store.snapshots(workspaceId)) {
    try { out.push(await tickAgent(d, s)) } catch (e) { out.push({ agent: s.agent.id, decision: 'none', why: `tick failed: ${e instanceof Error ? e.message : 'error'}`, health: 'unknown', delivered: 0, failed: 0 }) }
  }
  return out
}
