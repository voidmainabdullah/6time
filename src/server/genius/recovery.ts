import { z } from 'zod'
import type { Execution } from '#/genius/exec/contracts'
import { ExecutionManager, Permanent } from '#/genius/exec/manager'
import { tickSchedules } from '#/genius/exec/schedule'
import { TurnEnvelope } from '#/genius/turn/contracts'
import type { IntakeStore } from '#/genius/turn/intake'
import { readServerEnv } from '#/genius/server/env'
import type { CrmCtx } from '#/server/crm/context'
import { primeRuntimeConfig, readConfig, type ServerConfig } from '#/server/env'
import { grantDeps } from '#/server/execution/wiring'
import { runInlineAtomic } from './atomic'
import { execManagerFor, execStoreFor, scheduleStoreFor } from './execs'
import { ownerCtx } from './intake'
import { handleTurn } from './turn'

/**
 * The one recovery pass (called on every /api/queue-drain): sweep deadlines and dead workers, then RESUME what can be resumed.
 *   turn   an interrupted turn is re-run from its stored request, but only as a read-only system principal for the same person: if the
 *          turn needed to write, the gate refuses and it ends as failed, and the person retries (same requestId, fresh attempt);
 *   saga   an all-or-nothing plan continues from its checkpoint, one time slice per pass;
 *   graph, intake, agent   keep their own retry/lease (outbox, inbox, checkpointer); the sweep only keeps their execution rows honest.
 * Plus: due schedules are fired.
 */
const Stored = z.object({ envelope: TurnEnvelope, userId: z.string().min(1) })
const SLICE_MS = 20_000

export async function resumeTurn(x: Execution, m: ExecutionManager, ctxFor: (userId: string) => Promise<CrmCtx> = (u) => ownerCtx({ id: 'resume', owner_user_id: u })): Promise<void> {
  const cp = Stored.safeParse(x.checkpoint)
  if (!cp.success) { await m.run({ workspaceId: x.workspace_id, kind: 'turn', ref: x.ref_id }, async () => { throw new Permanent('interrupted before its request was stored: nothing to resume, send it again') }); return }
  const ctx = await ctxFor(cp.data.userId)
  await handleTurn(ctx, cp.data.envelope, { execs: m, ref: x.ref_id, principal: { kind: 'system', id: `resume:${cp.data.userId}`, permissions: [] } }).catch(() => undefined)
}

export async function resumeSaga(x: Execution, m: ExecutionManager, config: ServerConfig): Promise<void> {
  const runId = x.ref_id.startsWith('run:') ? x.ref_id.slice(4) : ''
  if (!runId) return
  const { grants, secret } = grantDeps({ env: readServerEnv(), config })
  const run = await grants.store.get(runId)
  if (!run) return
  await runInlineAtomic({ grants, secret, manager: m, budgetMs: SLICE_MS }, run).catch(() => undefined)
}

export async function recoverAll(intake: IntakeStore, config?: ServerConfig) {
  await primeRuntimeConfig()
  const cfg = config ?? readConfig()
  const store = execStoreFor(cfg)
  const m = execManagerFor(cfg, store)
  m.register('turn', (x) => resumeTurn(x, m))
  m.register('saga', (x) => resumeSaga(x, m, cfg))
  for (const kind of ['intake', 'agent', 'graph', 'schedule'] as const) m.register(kind, async () => undefined)
  const recovery = await m.recover()
  const schedules = await tickSchedules(scheduleStoreFor(cfg), intake).catch(() => null)
  return { ...recovery, schedules }
}
