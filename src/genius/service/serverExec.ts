import { ApiFailure, classifyFailure } from '#/lib/api'
import type { PlanRecovery } from '#/genius/intelligence/recovery'
import type { Discovery, Requirement } from '#/genius/build/discovery'
import type { PlanView } from '#/genius/build/planView'
import type { ListTally } from '#/genius/build/recordList'
import type { RecordSet } from '#/genius/intelligence/recordSet'
import type { DesignAbout, DesignState } from '#/genius/threads/designs'
import type { BuildReport } from '#/server/genius/buildReport'
import { newRequestId, turnCapability, turnStream, turnText, type StreamedTurn, type StreamHandlers, type StreamOptions, type TurnMeta } from './turnClient'

/**
 * Client side of the studio capabilities behind POST /api/genius/turn. The browser never executes anything: it asks for a plan, shows it, and sends back the
 * exact operations and plan hash the person approved. Everything else (grant, runtime, permissions, read-back) is the server's.
 */
export interface ServerAction { id: string; type: string; dependsOn: string[]; status: string; error?: string }
export interface ServerPlan {
  route: 'read' | 'write' | 'conversation'
  lifecycle: string
  ok: boolean
  response: string
  planHash?: string
  ops?: unknown[]
  runId?: string
  runtime?: string
  presentation?: unknown
  actions: ServerAction[]
  /** which specialist agents worked on the request and what each did (only when more than one was involved) */
  agents?: ServerAgent[]
  /** the architecture chosen for the request: single_agent, parallel, sequential or orchestrator_workers */
  strategy?: string
  /** the server-issued turn: id, trace id, routed kind and capability */
  turn?: TurnMeta
  /** the graph thread a pending approval waits on: send it back with the decision */
  threadId?: string
  /** Review & Apply details for the pending approval */
  approval?: ApprovalInfo
  /** a correction for a run that failed: a pending approval of its own (threadId), never applied until it is approved */
  repair?: { ops: unknown[]; planHash: string; summary: string; threadId?: string; approval?: ApprovalInfo; plan?: PlanView }
  /** `lifecycle: 'needs_input'`: what the builder has to know before it can plan */
  discovery?: Discovery
  recovery?: PlanRecovery
  /** the records this answer is about, kept with it so the next message can say "those" */
  recordSet?: RecordSet
  /** a pasted list: where every entry of it went */
  tally?: ListTally
  /** the plan in plain words, computed by the server from the operations the hash covers */
  plan?: PlanView
  /** after a run: every planned item as it was read back */
  report?: BuildReport
  /** the run finished but could not be read back: nothing is confirmed */
  unverified?: boolean
}
export interface ApprovalInfo { approvalId: string; planVersion: number; planHash: string; summary: string; risk: 'low' | 'medium' | 'high'; modules: { created: string[]; touched: string[] }; fields: string[]; relationships: string[]; workflows: string[]; dataFlows: string[]; expectedOutcome: string[]; permissions: string[]; expiresAt: string }
export interface ServerAgent { id: string; agent: string; label: string; status: string; detail: string; opIds: string[] }

/**
 * The `genius.serverExecution` opt-out flag is retired: in a browser every turn goes through the server (ADR-001) and there is
 * nothing to switch off. The only `false` is an environment with no browser storage at all (a script or unit test, which has no
 * session and no server to call). A browser always has it, so this is not a path a person can reach.
 */
export const serverExecutionEnabled = (): boolean => typeof localStorage !== 'undefined'

/**
 * Retry for a call with no side effect. Proposing only plans (effect `read`, nothing changes), so it is safe to repeat; an approval is
 * never retried here, because its idempotency key is what makes a repeat harmless and a person should see the outcome first.
 */
export async function retryRead<T>(fn: () => Promise<T>, o: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<T> {
  const attempts = o.attempts ?? 2
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let n = 1; ; n++) {
    try { return await fn() } catch (e) {
      // a gateway timeout is repeated (the request id replays the same run); a run that hit its own deadline, a setup gap, 401, 403 or a validation error is not
      const transient = e instanceof ApiFailure && (classifyFailure(e).autoRetry || (e.status === 504 && e.code !== 'deadline_exceeded' && e.code !== 'ai_timeout'))
      if (!transient || n >= attempts) throw e
      await sleep((o.delayMs ?? 600) * n)
    }
  }
}

export const proposeOnServer = (workspaceId: string, request: string, history: string[], discussOnly = false, requestId = newRequestId(), fullAccess = false, focus: RecordSet[] = []) =>
  // one requestId for every attempt: if the first got through but its answer was lost, the retry replays that run instead of billing a second
  retryRead(() => turnText<ServerPlan>('studio', workspaceId, request, { history: history.slice(-6), writeOnly: true, discussOnly, fullAccess, requestId, ...(focus.length ? { focus } : {}) }))
interface PlanOptions { history: string[]; fullAccess?: boolean; requestId?: string }
const planCall = (workspaceId: string, args: Record<string, unknown>, o: PlanOptions) => {
  const requestId = o.requestId ?? newRequestId()
  return retryRead(() => turnCapability<ServerPlan>('studio', workspaceId, 'studio.propose', { ...args, history: o.history.slice(-6), ...(o.fullAccess ? { fullAccess: true } : {}) }, requestId))
}
/** the builder's questions, answered: the same request again with what is known now (`decideForMe`: the rest becomes listed assumptions) */
export const planWithAnswers = (workspaceId: string, request: string, a: { requirements: Requirement[]; decideForMe?: boolean }, o: PlanOptions) =>
  planCall(workspaceId, { request, requirements: a.requirements, ...(a.decideForMe ? { decideForMe: true } : {}) }, o)
/** a change to a plan that is waiting: the server returns a new plan with its own hash and closes the approval it `replaces`; without a new plan the old one is untouched */
export const revisePlanOnServer = (workspaceId: string, change: string, base: { request: string; ops: unknown[]; assumptions?: string[]; confirmed?: string[]; limitations?: string[]; replaces?: { threadId: string; planHash: string } }, o: PlanOptions) =>
  planCall(workspaceId, { request: change, revise: { request: base.request, ops: base.ops, assumptions: base.assumptions?.slice(0, 30), confirmed: base.confirmed?.slice(0, 30), limitations: base.limitations?.slice(0, 40), ...(base.replaces ? { replaces: base.replaces } : {}) } }, o)
export const approveOnServer = (workspaceId: string, request: string, ops: unknown[], planHash: string) =>
  turnCapability<ServerPlan>('studio', workspaceId, 'studio.approve', { request, ops, planHash })
/** the person's decision on a pending approval: the server resumes the same graph thread (the browser never holds privileged credentials) */
export const decideOnServer = (workspaceId: string, p: { threadId: string; planHash: string; decision: 'approve' | 'reject' | 'cancel' | 'edit'; request?: string; ops?: unknown[] }) =>
  turnCapability<ServerPlan>('studio', workspaceId, 'studio.decide', { threadId: p.threadId, planHash: p.planHash, decision: p.decision, ...(p.request ? { request: p.request } : {}), ...(p.ops ? { ops: p.ops } : {}) })
/** what really became of a plan, from its persisted approval (src/server/genius/approvalState.ts); reading it never approves or repeats anything */
export interface PlanStatus { phase: 'awaiting_approval' | 'applying' | 'interrupted' | 'applied' | 'failed' | 'blocked' | 'cancelled' | 'expired' | 'superseded' | 'not_found'; planVersion?: number; response?: string; actions: ServerAction[]; report?: BuildReport }
export const planStatusOnServer = (workspaceId: string, p: { threadId: string; planHash: string }) =>
  turnCapability<PlanStatus>('studio', workspaceId, 'studio.approval', { threadId: p.threadId, planHash: p.planHash })
export const cancelRunOnServer = (workspaceId: string, runId: string) => turnCapability<{ ok: boolean }>('studio', workspaceId, 'studio.cancel', { runId })
export const runStatusOnServer = (workspaceId: string, runId: string) => turnCapability<{ run: { state: string; lifecycle: string; actions: Record<string, { status: string; error?: string }> } }>('studio', workspaceId, 'studio.status', { runId })

/**
 * True only when the server could not be reached or dropped the connection (network, a dropped stream, a 502/503/504). A 401, 403,
 * 404, setup or provider failure is NOT this: classifyFailure tells them apart. Either way the request is never run locally.
 */
export const serverPathUnavailable = (e: unknown) => e instanceof ApiFailure && ['network', 'interrupted', 'transient', 'auth_unavailable'].includes(classifyFailure(e).kind)
export { ApiFailure, classifyFailure }

/** unfinished designs kept on the server (migration 1030): opening one reads only, renewing one asks for a new approval */
export interface SavedDesignRow { id: string; kind: 'blueprint' | 'plan'; title: string; revision: number; updatedAt: string }
export interface OpenedDesign {
  design: SavedDesignRow & { ref: string | null; content: unknown; state: DesignState; history: { revision: number; instruction: string; at: string }[] }
  check: { changes: string[]; problems: string[]; missingPermissions: string[] }
  approval: { phase: string }
}
export const listDesigns = (ws: string) => turnCapability<{ available: boolean; designs: SavedDesignRow[] }>('studio', ws, 'studio.designs', {})
export const openDesign = (ws: string, id: string) => turnCapability<OpenedDesign>('studio', ws, 'studio.openDesign', { id })
export const renewDesign = (ws: string, id: string, fullAccess = false) => turnCapability<ServerPlan>('studio', ws, 'studio.renewDesign', { id, ...(fullAccess ? { fullAccess } : {}) })
export const deleteDesign = (ws: string, id: string) => turnCapability<{ deleted: boolean }>('studio', ws, 'studio.deleteDesign', { id })

const draftVersions = new Map<string, number>()
/**
 * Mirror the design being refined to the server (best effort, never blocks the chat): `studio.refine` plans against the server copy.
 * The browser is the only writer of its own draft, so a stale-version answer is resolved by writing again at the version it names.
 */
export async function saveDraftOnServer(workspaceId: string, proposalId: string, blueprint: unknown, state: 'draft' | 'validated', about?: DesignAbout): Promise<void> {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await turnCapability<{ ok: boolean; version: number }>('studio', workspaceId, 'studio.saveDraft', { proposalId, blueprint, state, expectedVersion: draftVersions.get(proposalId) ?? 0, ...(about ? { about } : {}) })
      draftVersions.set(proposalId, r.version)
      if (r.ok) return
    }
  } catch { /* the local draft is unaffected; the server copy is refreshed on the next change */ }
}
export const discardDraftOnServer = (workspaceId: string, proposalId: string) => {
  draftVersions.delete(proposalId)
  return turnCapability('studio', workspaceId, 'studio.discardDraft', { proposalId }).catch(() => undefined)
}

/**
 * A free-text turn, routed on the server first (see turnStream); `plan` is set when the turn needed the workspace. The CALLER owns
 * `requestId`: one per logical request, the same one for a manual retry, a new one for a deliberate new send.
 */
export const streamOnServer = (workspaceId: string, request: string, history: string[], discussOnly: boolean, o: { requestId: string; startedAt?: number; signal?: AbortSignal; fullAccess?: boolean; chat?: StreamOptions['chat']; threadId?: string; focus?: RecordSet[] }, on: StreamHandlers<ServerPlan>): Promise<StreamedTurn<ServerPlan>> =>
  turnStream<ServerPlan>('studio', workspaceId, request, { ...(o.chat ? { chat: o.chat } : {}), ...(o.threadId ? { threadId: o.threadId } : {}), ...(o.focus?.length ? { focus: o.focus } : {}), history: history.slice(-10), discussOnly, fullAccess: o.fullAccess, requestId: o.requestId, startedAt: o.startedAt, signal: o.signal }, on)
