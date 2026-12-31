import { nativeSchemaDirective } from '#/genius/intelligence/schemaIntent'
import { requestsWorkflowDefinition } from '#/genius/intelligence/workflowIntent'
import { Annotation, END, interrupt, MemorySaver, START, StateGraph } from '@langchain/langgraph'
import type { BaseCheckpointSaver } from '@langchain/langgraph'
import type { RunnableConfig } from '@langchain/core/runnables'
import { type Intent } from '#/genius/ai/intent-parser'
import { classifyTurn, type TurnKind } from '#/genius/intelligence/conversationGate'
import { decompose, isPlanTask } from '#/genius/core/decompose'
import { classifyCapability, isReadCapability, type Capability, type CapabilityAgents } from './capabilities'
import { executePlan, report, validatePlan, type ActionResult, type LifecycleState, type PlannedAction } from './dag'

/**
 * Request graph. Deterministic transitions around the existing parseIntent. The graph decides routing only: planning is
 * injected, and every mutation goes through `deps.run`, the existing TypeScript services, after authorization.
 * Mutating plans pause for approval (interrupt-free: a checkpointed `awaiting_approval` state resumed by a second invoke).
 */
export type Route = 'conversation' | 'read' | 'write'

/** The plan a person is asked to approve. Compact and JSON-safe: operations by value (they ARE the plan), everything else by reference. */
export interface PlanRef {
  /** immutable hash of the operations; an approval applies to exactly this hash */
  hash: string
  version: number
  ops: unknown[]
  userId: string
  createdAt: string
  expiresAt: string
  /** existing modules the plan touches, with the version they had when it was planned (re-checked before anything runs) */
  touched: Record<string, number | null>
}
export type ApprovalDecision =
  | { decision: 'approve'; planHash: string; userId: string }
  | { decision: 'reject'; reason?: string }
  | { decision: 'cancel' }
  | { decision: 'edit'; ops: unknown[] }
export const MAX_PLAN_VERSIONS = 6

export interface GraphDeps {
  /** Discuss Only: a requested change is explained, never planned or executed */
  discussOnly?: boolean
  /** the caller is approving operations the user already reviewed: routing is not re-decided from the message text */
  forceWrite?: boolean
  hasModules: boolean
  /**
   * Asked only when the rule-based gate is unsure (or read an instruction-shaped message as conversation). It can let a request through to
   * planning; it can never approve or run anything, and it is not asked under Discuss Only.
   */
  arbitrate?: (request: string, turn: { kind: string; mutating: boolean; route: string }) => Promise<{ wantsChange: boolean; confidence: number; speechAct: string } | undefined>
  knownNames?: string[]
  /** earlier chat lines ("user: ..." / "assistant: ..."): part of how the turn is routed, not only of how an operation is proposed */
  history?: string[]
  /** answers a conversational turn (no CRM read, no plan). Without it a conversational turn ends with an empty response for the caller's own answer path. */
  converse?: (request: string, history: string[]) => Promise<string>
  /**
   * Capability agents (Analyze / Test / Verify / Summary / Analytics / Report / Full report read-only; Update and Struct plan
   * through make_plan; Integration checks connection and scopes first). Without them, routing is exactly read | write.
   */
  capabilities?: CapabilityAgents
  plan: (request: string, intent: Intent, capability?: Capability) => Promise<PlannedAction[]>
  read: (request: string) => Promise<string>
  authorize?: (a: PlannedAction) => boolean
  run?: (a: PlannedAction, upstream: Record<string, unknown>) => Promise<unknown>
  verify?: (a: PlannedAction, output: unknown) => Promise<boolean>
  /** Replaces the built-in in-process executor: persisted grant, selected runtime, per-action results. */
  /**
   * Human-in-the-loop through LangGraph `interrupt()`: a plan that changes things pauses the graph at the approval node, the state is
   * checkpointed, and the SAME thread resumes with the person's decision. Needs a durable checkpointer.
   */
  interruptApproval?: boolean
  /** describes the plan that was just made (hash, operations, owner, expiry); called after planning */
  planMeta?: (previousVersion: number) => Promise<PlanRef>
  /** the compact, JSON-safe payload shown to the approver */
  approvalPayload?: (plan: PlanRef, threadId: string) => object
  /** checked after approval and before anything runs: a problem string stops the run */
  revalidate?: (plan: PlanRef) => Promise<string | undefined>
  execute?: (actions: PlannedAction[]) => Promise<{ results: ActionResult[]; lifecycle?: LifecycleState; text?: string }>
}

const State = Annotation.Root({
  request: Annotation<string>(),
  approved: Annotation<boolean>(),
  intent: Annotation<Intent | undefined>(),
  kind: Annotation<TurnKind | undefined>(),
  /** a deterministic reply (small talk, one clarifying question): the graph ends here without reading CRM data or planning */
  quick: Annotation<string | undefined>(),
  suppressed: Annotation<boolean | undefined>(),
  route: Annotation<Route | undefined>(),
  actions: Annotation<PlannedAction[]>(),
  results: Annotation<ActionResult[]>(),
  lifecycle: Annotation<LifecycleState>(),
  response: Annotation<string>(),
  capability: Annotation<Capability | undefined>(),
  plan: Annotation<PlanRef | undefined>(),
  decision: Annotation<ApprovalDecision | undefined>(),
  /** where the approval node sends the run next */
  after: Annotation<'execute' | 'replan' | 'stop' | undefined>(),
})
type S = typeof State.State

export function buildGenius(deps: GraphDeps, checkpointer: BaseCheckpointSaver = new MemorySaver()) {
  const g = new StateGraph(State)
    .addNode('classify', async (s: S) => {
      if (deps.forceWrite) {
        // approving reviewed operations: routing is not re-decided, but an integration action is checked again before it runs
        const capability = deps.capabilities?.integration?.detect(s.request) ? ('integration' as Capability) : undefined
        return { intent: 'modify' as Intent, kind: 'modify' as TurnKind, suppressed: undefined, quick: undefined, response: '', route: 'write' as Route, capability }
      }
      // an app picked with @ goes to the connected-app lane (its own tools, approval before any change), not the CRM planner or the older integration check
      {
        const { pickedApps } = await import('#/genius/integrations')
        if (pickedApps(s.request).length && !requestsWorkflowDefinition(s.request)) return { intent: 'question' as Intent, kind: 'question' as TurnKind, suppressed: undefined, quick: undefined, response: '', route: 'read' as Route, capability: undefined }
      }
      let t = classifyTurn(s.request, { discussOnly: deps.discussOnly, hasModules: deps.hasModules, knownNames: deps.knownNames, history: deps.history })
      if (deps.arbitrate && !deps.discussOnly) {
        const v = await deps.arbitrate(s.request, t).catch(() => undefined)
        // a confident "the person asked for a change" lets the message reach planning (where it still needs approval); anything less changes nothing
        if (v?.wantsChange && v.confidence >= 0.7) t = { ...t, kind: 'modify', mutating: true, route: 'write', reply: undefined, clarify: undefined, signals: [...t.signals, `model:${v.speechAct}`] }
      }
      const quick = t.reply ?? (t.kind === 'ambiguous' ? t.clarify : undefined)
      let capability = deps.capabilities && !quick && !nativeSchemaDirective(s.request) ? classifyCapability(s.request, { mutating: t.mutating, kind: t.kind }) : undefined
      // Discuss Only: a change is explained, never planned, so only the read-only capabilities apply
      if (deps.discussOnly && capability && !isReadCapability(capability)) capability = undefined
      // one request that asks for changes AND for reading/verifying/reporting is a compound request for Genius Core: the changes are planned (and approved), the read agents work on the result. It is never answered by the read agent alone.
      if (isReadCapability(capability) && t.mutating && !deps.discussOnly && decompose(s.request).some(isPlanTask)) capability = undefined
      if (capability === 'integration' && !deps.capabilities?.integration) capability = undefined
      // conversation stays conversation: with no capability agent asked for, it is never answered by a CRM read or handed to the planner
      if (!capability && t.route !== 'write' && t.route !== 'read') return { intent: 'question' as Intent, kind: t.kind, suppressed: t.suppressed, quick, response: quick ?? '', route: 'conversation' as Route, capability: undefined }
      const route: Route = isReadCapability(capability) ? 'read' : capability ? 'write' : t.mutating ? 'write' : 'read'
      return { intent: (route === 'write' ? 'modify' : 'question') as Intent, kind: t.kind, suppressed: t.suppressed, quick, response: quick ?? '', route, capability }
    })
    .addNode('converse', async (s: S) => ({ response: s.response || (deps.converse ? await deps.converse(s.request, deps.history ?? []) : ''), lifecycle: 'applied' as LifecycleState }))
    .addNode('read_data', async (s: S) => ({ response: await deps.read(s.request), lifecycle: 'applied' as LifecycleState }))
    // the read-only capability agents: Summary, Analytics, Report, Full report, Analyze, Test (dry run), Verify
    .addNode('capability_read', async (s: S) => {
      const r = await deps.capabilities!.read(s.capability as Parameters<CapabilityAgents['read']>[0], s.request)
      return { response: typeof r === 'string' ? r : r.text, lifecycle: 'applied' as LifecycleState }
    })
    // the Integration agent: nothing is planned (or executed) unless the connection is live and holds the scopes the action needs
    .addNode('integration_check', async (s: S) => {
      const ia = deps.capabilities!.integration!
      const need = ia.detect(s.request)
      if (!need) return { lifecycle: 'blocked' as LifecycleState, response: 'Which integration should I use? Nothing was changed.' }
      const st = await ia.check(need)
      if (!st.connected) return { lifecycle: 'blocked' as LifecycleState, response: `${need.provider} is not connected (status: ${st.status}). Connect it on the Integrations page first. Nothing was changed.` }
      if (st.missingScopes.length) return { lifecycle: 'blocked' as LifecycleState, response: `${need.provider} is connected but is missing the permission${st.missingScopes.length === 1 ? '' : 's'} ${st.missingScopes.join(', ')}. Reconnect it with ${st.missingScopes.length === 1 ? 'that scope' : 'those scopes'}. Nothing was changed.` }
      return { lifecycle: 'planned' as LifecycleState }
    })
    .addNode('make_plan', async (s: S) => {
      if (deps.interruptApproval && (s.plan?.version ?? 0) >= MAX_PLAN_VERSIONS) return { lifecycle: 'blocked' as LifecycleState, response: 'This plan was edited too many times. Start again with a new request. Nothing was changed.', after: 'stop' as const }
      const actions = await deps.plan(s.request, s.intent!, s.capability)
      validatePlan(actions)
      const plan = deps.interruptApproval && deps.planMeta ? await deps.planMeta(s.plan?.version ?? 0) : s.plan
      return { actions, plan, decision: undefined, after: undefined, lifecycle: 'planned' as LifecycleState }
    })
    // Pre-interrupt work is deterministic and changes nothing. On resume this node runs again from its start, and interrupt() then returns the decision.
    .addNode('await_approval', (s: S, config: RunnableConfig) => {
      const ready = { lifecycle: 'awaiting_approval' as LifecycleState, response: `Plan ready with ${s.actions.length} ${s.actions.length === 1 ? 'action' : 'actions'}. Nothing has been changed. Approve to apply.`, after: 'stop' as const }
      if (!deps.interruptApproval || !s.plan || !deps.approvalPayload) return ready
      if (Date.parse(s.plan.expiresAt) < Date.now()) return { lifecycle: 'cancelled' as LifecycleState, response: 'This approval expired. Nothing was changed. Ask again to get a fresh plan.', after: 'stop' as const }
      const threadId = String((config.configurable as { thread_id?: string } | undefined)?.thread_id ?? '')
      // the graph stops here until a person decides; the payload is what the Review & Apply screen shows
      const d = interrupt<object, ApprovalDecision>(deps.approvalPayload(s.plan, threadId))
      if (d.decision === 'approve') {
        if (d.planHash !== s.plan.hash) return { lifecycle: 'blocked' as LifecycleState, response: 'That approval is for a different plan than the one waiting. Nothing was changed.', decision: d, after: 'stop' as const }
        if (d.userId !== s.plan.userId) return { lifecycle: 'blocked' as LifecycleState, response: 'Only the person who asked for this change can approve it. Nothing was changed.', decision: d, after: 'stop' as const }
        return { lifecycle: 'planned' as LifecycleState, decision: d, after: 'execute' as const }
      }
      if (d.decision === 'edit') return { lifecycle: 'planned' as LifecycleState, decision: d, after: 'replan' as const }
      return { lifecycle: 'cancelled' as LifecycleState, response: d.decision === 'reject' ? 'Rejected. Nothing was changed.' : 'Cancelled. Nothing was changed.', decision: d, after: 'stop' as const }
    })
    .addNode('execute', async (s: S) => {
      if (deps.interruptApproval && s.plan && deps.revalidate) {
        const problem = await deps.revalidate(s.plan)
        if (problem) return { lifecycle: 'blocked' as LifecycleState, response: `${problem} Nothing was changed.` }
      }
      if (deps.execute) {
        const x = await deps.execute(s.actions)
        const r = report(s.actions, x.results)
        return { results: x.results, lifecycle: x.lifecycle ?? r.state, response: x.text ?? r.text }
      }
      const results = await executePlan(s.actions, { run: deps.run!, verify: deps.verify, authorize: deps.authorize })
      const r = report(s.actions, results)
      const ok = results.every((x) => x.status === 'done')
      return { results, lifecycle: (ok ? 'applied' : r.state) as LifecycleState, response: r.text }
    })
    .addEdge(START, 'classify')
    .addConditionalEdges('classify', (s: S) => (s.quick ? 'stop' : s.route === 'conversation' ? 'converse' : isReadCapability(s.capability) ? 'capability' : s.capability === 'integration' ? 'integration' : s.route === 'read' ? 'read' : 'plan'),
      { stop: END, converse: 'converse', read: 'read_data', plan: 'make_plan', capability: 'capability_read', integration: 'integration_check' })
    .addConditionalEdges('integration_check', (s: S) => (s.lifecycle === 'blocked' ? 'stop' : 'plan'), { stop: END, plan: 'make_plan' })
    .addConditionalEdges('make_plan', (s: S) => (s.after === 'stop' ? 'stop' : s.approved ? 'execute' : 'await_approval'), { execute: 'execute', await_approval: 'await_approval', stop: END })
    .addEdge('converse', END)
    .addEdge('read_data', END)
    .addEdge('capability_read', END)
    .addConditionalEdges('await_approval', (s: S) => (s.after === 'execute' ? 'execute' : s.after === 'replan' ? 'make_plan' : 'stop'), { execute: 'execute', make_plan: 'make_plan', stop: END })
    .addEdge('execute', END)
  return g.compile({ checkpointer })
}
