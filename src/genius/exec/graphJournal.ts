import { BaseCheckpointSaver, type ChannelVersions, type Checkpoint, type CheckpointListOptions, type CheckpointMetadata, type CheckpointTuple, type PendingWrite } from '@langchain/langgraph-checkpoint'
import type { RunnableConfig } from '@langchain/core/runnables'
import { EXEC_TRANSITIONS, EV, TERMINAL, type ExecState } from './contracts'
import type { ExecStore } from './store'

/**
 * LangGraph and the unified journal. A graph thread (planning, or waiting for an approval) is an Execution of kind `graph`
 * whose ref is the thread id:
 *   - every checkpoint the graph writes is a journal entry (and renews the lease), so the thread is visible, replayable and
 *     recoverable like every other runtime;
 *   - the thread's lifecycle maps onto execution states: waiting for approval = paused, applying = running, applied = succeeded,
 *     failed or blocked = failed, rejected or cancelled = cancelled.
 * The graph keeps its own durable checkpointer for its state; this only mirrors it into the one journal. It never blocks the graph.
 */
const TARGET: Record<string, ExecState> = { awaiting_approval: 'paused', applying: 'running', applied: 'succeeded', completed: 'succeeded', failed: 'failed', blocked: 'failed', cancelled: 'cancelled', rejected: 'cancelled', planned: 'queued' }
export const stateForLifecycle = (lifecycle: string): ExecState | null => TARGET[lifecycle] ?? null

/** the shortest legal path between two states (the transition table is the only authority) */
export function pathBetween(from: ExecState, to: ExecState): ExecState[] | null {
  if (from === to) return []
  const prev = new Map<ExecState, ExecState>([[from, from]])
  const queue: ExecState[] = [from]
  while (queue.length) {
    const cur = queue.shift()!
    for (const n of EXEC_TRANSITIONS[cur]) {
      if (prev.has(n)) continue
      prev.set(n, cur)
      if (n === to) { const out: ExecState[] = [to]; let c = cur; while (c !== from) { out.unshift(c); c = prev.get(c)! } return out }
      queue.push(n)
    }
  }
  return null
}

export async function journalGraph(store: ExecStore, o: { workspaceId: string; threadId: string; lifecycle: string; runId?: string | null }): Promise<{ id: string; state: ExecState } | null> {
  const target = stateForLifecycle(o.lifecycle)
  if (!target) return null
  const { execution: x } = await store.begin({ workspaceId: o.workspaceId, kind: 'graph', ref: o.threadId, deadlineS: 24 * 3600, maxAttempts: 1 })
  await store.event(x.id, 'lifecycle', { lifecycle: o.lifecycle, ...(o.runId ? { runId: o.runId } : {}) })
  let cur = (await store.get(x.id))!.state
  if (TERMINAL.includes(cur) && cur !== target) return { id: x.id, state: cur } // a thread that already ended does not come back
  for (const step of pathBetween(cur, target) ?? []) {
    if (step === 'running') await store.event(x.id, EV.start)
    else if (step === 'paused') await store.event(x.id, EV.pause)
    else if (step === 'succeeded') await store.event(x.id, EV.succeeded)
    else if (step === 'failed') await store.event(x.id, EV.failed)
    else if (step === 'cancelled') await store.event(x.id, EV.cancel)
    else if (step === 'queued') await store.event(x.id, cur === 'paused' ? EV.resume : EV.retry)
    if (!(await store.move(x.id, [cur], step))) break
    cur = step
  }
  return { id: x.id, state: cur }
}

/** mirrors every checkpoint of a wrapped saver into the journal; reads and the thread lease pass straight through */
export class JournaledCheckpointSaver extends BaseCheckpointSaver {
  private readonly ids = new Map<string, string>()
  constructor(private readonly inner: BaseCheckpointSaver & Partial<{ claim: (...a: any[]) => Promise<boolean>; release: (...a: any[]) => Promise<void> }>, private readonly store: ExecStore, /** write the mirror after the answer instead of before the next step */ private readonly behind?: { add: (work: () => Promise<unknown>) => void }) {
    super()
    // the lease belongs to the inner saver; expose it only if it has one (isLeaseStore is a duck-type check)
    if (typeof inner.claim === 'function') this.claim = (...a: any[]) => inner.claim!(...a)
    if (typeof inner.release === 'function') this.release = (...a: any[]) => inner.release!(...a)
  }
  claim?: (...a: any[]) => Promise<boolean>
  release?: (...a: any[]) => Promise<void>
  getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> { return this.inner.getTuple(config) }
  list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> { return this.inner.list(config, options) }
  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata, newVersions: ChannelVersions): Promise<RunnableConfig> {
    const out = await this.inner.put(config, checkpoint, metadata, newVersions)
    const note = () => this.mirror(config, { checkpointId: checkpoint.id, step: (metadata as { step?: number }).step ?? null }).catch(() => undefined) // the journal never blocks the graph
    if (this.behind) this.behind.add(note)
    else await note()
    return out
  }
  putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath?: string): Promise<void> { return this.inner.putWrites(config, writes, taskId, taskPath) }
  deleteThread(threadId: string): Promise<void> { return this.inner.deleteThread(threadId) }
  private async mirror(config: RunnableConfig, detail: { checkpointId: string; step: number | null }) {
    const c = (config.configurable ?? {}) as { thread_id?: string; workspace_id?: string }
    if (!c.thread_id || !c.workspace_id) return
    let id = this.ids.get(c.thread_id)
    if (!id) { id = (await this.store.begin({ workspaceId: c.workspace_id, kind: 'graph', ref: c.thread_id, deadlineS: 24 * 3600, maxAttempts: 1 })).execution.id; this.ids.set(c.thread_id, id) }
    await this.store.event(id, EV.checkpoint, detail)
  }
}
