import { prepareFormUpdates, sectionFieldIds } from './formPlan'
import { stageSchemaConnections } from './schemaConnections'
import { normalizeFlowOps, type ShapeModule } from './flowPlan'
import { splitWorkflowLimitations } from '#/genius/intelligence/workflowIntent'
import { prepareDashboardChanges } from './dashboardWidgets'
import {prepareWorkflows} from './workflowApproval'
import { z } from 'zod'
import { Command, type BaseCheckpointSaver } from '@langchain/langgraph'
import { approvedPlanText, classifyTurn } from '#/genius/intelligence/conversationGate'
import { buildGenius } from '#/genius/plan/graph'
import type { Capability, CapabilityAgents } from '#/genius/plan/capabilities'
import type { ActionResult, LifecycleState } from '#/genius/plan/dag'
import type { CrmRepository } from '#/server/crm/repository'
import type { ExecutionProvider, RuntimeProvider } from '#/server/execution/provider'
import { runInlineAtomic } from './atomic'
import type { ExecutionManager } from '#/genius/exec/manager'
import { approveRun, planHashOf, runInline, signBootstrapToken, type GrantDeps, type RunRow } from '#/server/execution/grants'
import type { StartPayload } from '#/server/execution/adapters'
import { ApiError } from '#/server/http'
import { wantedPresentation } from '#/genius/present/localData'
import { presentationFromData, type Presentation, type ToolResultLike } from '#/genius/present/contract'
import { DataFlowService } from '#/server/dataflow/service'
import { compileSchemaOps, needsFullAccess, opLabel, pinToOneRecord, previewSchemaOps, SchemaOpsBody, verifySchemaAction, type SchemaOp } from './schemaOps'
import { decompose, isAfterTask } from '#/genius/core/decompose'
import { finishCore, planRepair, CoreError, type CoreDeps, type CoreFinding } from '#/genius/core/core'
import { planCoreBatched } from '#/genius/core/batches'
import { stableHash, isLeaseStore } from '#/genius/core/core'
import { APPROVAL_TTL_MS, approvalPayloadFor, staleReason, touchedVersions, type ApprovalPayload } from './approval'
import type { ApprovalDecision, PlanRef } from '#/genius/plan/graph'
import type { LedgerPort } from '#/genius/memory/memstrata'
import { noopTracer, type Tracer, type TraceHandle } from '#/genius/observability/tracing'
import { recordAppliedPlan } from './ledger'
import { checkOps } from './propose'
import { needsArbitration } from './intent'
import { discover, isCrmBuild, plannedRequest, understood, type Discovery, type KnownModule } from '#/genius/build/discovery'
import { describePlan, limitsIn, type PlanView } from '#/genius/build/planView'
import { restate } from '#/genius/build/restate'
import { foldOps, plannedShape } from '#/genius/build/revise'
import { completeFieldOps, isExactly, readSimpleFields, withoutExistingFields, type SimpleField } from '#/genius/build/simpleFields'
import { listModule, planRecordList, readRecordList, type ListModule, type ListTally } from '#/genius/build/recordList'
import { ownWords } from '#/genius/intelligence/chatAction'
import { vagueGoal } from '#/genius/intelligence/vague'
import { inspect } from './inspect'
import { ROSTER } from '#/genius/core/roster'
import { repairOps, reportText, verifyBuild, type BuildReport } from './buildReport'

/**
 * POST /api/genius-execute, the one request path from the Genius UI to the database:
 *   message -> LangGraph (read | write) -> model proposes typed ops (or the UI sends back the exact ops it showed) -> dependency DAG
 *   -> awaiting_approval (nothing is changed) -> user approves the exact plan hash -> persisted grant (execution_runs)
 *   -> ONE runtime (inline, Cloudflare Workflows or Temporal) -> per-action grant checks -> CrmRepository -> read-back -> report.
 */
export const GeniusExecuteBody = z.object({
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  request: z.string().trim().min(1).max(40000),
  /** the exact operations the user reviewed (second call); omitted on the first call, where the model proposes them */
  ops: SchemaOpsBody.optional(),
  /** hash the user reviewed; an approval whose ops hash differently is refused */
  planHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  approved: z.boolean().optional(),
  threadId: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/).optional(),
  /** a few earlier chat lines for follow-ups such as "add nh hwa" */
  history: z.array(z.string().max(6000)).max(10).optional(),
  /** the UI already has its own answer path: when this is a read-only request, route it back without answering */
  writeOnly: z.boolean().optional(),
  /** the Discuss Only switch: changes are explained in text, never planned, approved or applied */
  discussOnly: z.boolean().optional(),
  /** the Full access switch is on: removing, archiving, type changes and switching things on or off may be planned */
  fullAccess: z.boolean().optional(),
  /** the person's answer to a pending approval (with `threadId` and `planHash`); `approved: true` with a threadId means approve. `edit` sends the changed operations in `ops` */
  decision: z.enum(['approve', 'reject', 'cancel', 'edit']).optional(),
  /** run the approved plan all-or-nothing: if a step cannot finish, what this run created is rolled back (default: the GENIUS_ATOMIC_PLANS setting) */
  atomic: z.boolean().optional(),
  /** answers to the builder's questions so far (src/genius/build/discovery.ts); sent back with the same `request` */
  requirements: z.array(z.object({ id: z.string().max(60), question: z.string().max(300).optional(), answer: z.string().trim().min(1).max(2000) }).strict()).max(20).optional(),
  /** "you decide": what is still open becomes assumptions, listed on the plan */
  decideForMe: z.boolean().optional(),
  /** `request` is a change to a plan that is still waiting: its operations, what it was for and what was assumed */
  revise: z.object({ request: z.string().trim().min(1).max(40000), ops: SchemaOpsBody, assumptions: z.array(z.string().max(600)).max(30).optional(), confirmed: z.array(z.string().max(600)).max(30).optional(), limitations: z.array(z.string().max(600)).max(40).optional(), /** the waiting approval this change takes the place of */ replaces: z.object({ threadId: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/), planHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional() }).strict().optional(),
}).strict()
export type GeniusExecuteBody = z.infer<typeof GeniusExecuteBody>

export interface ExecuteDeps {
  repo: CrmRepository
  userId: string
  grants: GrantDeps
  secret: string
  hasModules: boolean
  knownNames?: string[]
  /** the read-only data assistant; `steps` are the real tool outputs it used (the only source of figures in summaries and reports) */
  answer: (request: string, history?: string[]) => Promise<string | { text: string; steps?: ToolResultLike[] }>
  /** answers a conversational turn from the chat so far (no CRM read, no plan); `history` is "user: ..." / "assistant: ..." lines */
  converse?: (request: string, history: string[]) => Promise<string>
  propose: (request: string, history?: string[]) => Promise<SchemaOp[]>
  /** the same proposal step with a scope: Genius Core uses it to delegate parts of one request to its plan agents (without it the request is proposed whole, as before) */
  proposeScoped?: CoreDeps['propose']
  /** how long a pending approval stays valid (default 24 hours) */
  approvalTtlMs?: number
  /** semantic router for requests the plain reading cannot place on specialists (asked rarely) */
  route?: CoreDeps['route']
  /** asked only when the rule-based gate is unsure about whether a message asks for a change */
  intent?: import('./intent').IntentModel
  /** the semantic half of the plan evaluator */
  semanticEvaluate?: CoreDeps['semanticEvaluate']
  runtime: { wanted: RuntimeProvider; note?: string }
  providers?: Partial<Record<RuntimeProvider, ExecutionProvider>>
  checkpointer?: BaseCheckpointSaver
  /** capability agents of the orchestrator (read-only reporting/analysis/dry run/verify, integration checks) */
  capabilities?: CapabilityAgents
  /** MemStrata: what an applied plan teaches the workspace's memory (best effort, never decides whether a run succeeded) */
  ledger?: LedgerPort
  /** tracing (Langfuse-compatible); nothing here ever changes the outcome of a request */
  tracer?: Tracer
  /** unified lifecycle: with it, an atomic plan runs as a journaled, resumable saga */
  execs?: ExecutionManager
  /** atomic by default (GENIUS_ATOMIC_PLANS=1); a request can still choose either way */
  atomicDefault?: boolean
  /** how long one request spends on an atomic plan before it yields and the next scheduler tick continues (default 20 s) */
  atomicBudgetMs?: number
}

export interface ExecuteResponse {
  ok: boolean
  route: 'read' | 'write' | 'conversation'
  /** `needs_input`: a CRM build with open questions (`discovery`); nothing was planned */
  lifecycle: LifecycleState | 'needs_input'
  discovery?: Discovery
  /** the whole plan in plain words, computed from the exact operations the hash covers */
  plan?: PlanView
  /** after a run: every planned item, read back from the database */
  report?: BuildReport
  /** the run finished, but the read-back could not be made: there is no report, and nothing may be called confirmed */
  unverified?: boolean
  runtime?: RuntimeProvider
  runId?: string
  planHash?: string
  response: string
  /** gate result for read/conversation turns: what kind of message this was, and whether a change request was held back by Discuss Only */
  kind?: string
  suppressed?: boolean
  quick?: boolean
  /** typed presentation (validated on the client): which interface this response should use */
  presentation?: Presentation
  ops?: SchemaOp[]
  /** a list of records: where every entry of the request ended up */
  tally?: ListTally
  actions: { id: string; type: string; label?: string; dependsOn: string[]; status: string; error?: string }[]
  /** which orchestrator capability handled the turn, when one did */
  capability?: Capability
  /** the specialist agents that worked on the plan, with what each did (present when more than one was involved) */
  /** the architecture chosen for the plan */
  strategy?: string
  /** the graph thread a pending approval waits on: send it back with the decision */
  threadId?: string
  /** what the person is asked to approve (Review & Apply) */
  approval?: ApprovalPayload
  agents?: { id: string; agent: string; label: string; status: string; detail: string; opIds: string[] }[]
  /** a run that did not finish: corrected operations from the agents that own the failed ones. A PROPOSAL: it needs its own approval and nothing in it has run. */
  repair?: { ops: SchemaOp[]; planHash: string; summary: string; /** with durable storage the correction is a pending approval on its own thread: decide it with this thread id */ threadId?: string; approval?: ApprovalPayload; plan?: PlanView }
}

const asActions = (xs: { id: string; type: string; label?: string; dependsOn: string[]; status: string; error?: string }[]) =>
  xs.map((a) => ({ id: a.id, type: a.type, ...(a.label ? { label: a.label.slice(0, 160) } : {}), dependsOn: a.dependsOn, status: (['planned', 'running', 'done', 'failed', 'blocked', 'cancelled'].includes(a.status) ? a.status : 'planned') as 'planned', ...(a.error ? { error: a.error.slice(0, 300) } : {}) }))

const statusOf = (run: RunRow, id: string) => run.action_status?.[id]

/** the modules with their fields, plus the forms, views, dashboards, automations and data flows that exist (their real ids), which the planner needs to edit, copy or remove them */
export async function shapeOf(repo: CrmRepository, ws: string, snap: Awaited<ReturnType<CrmRepository['snapshot']>>) {
  const objects = ((snap.objects ?? []) as { kind: string; id: string; name?: string | null; moduleId?: string | null; deletedAt?: string | null; doc?: Record<string, unknown> }[])
    .filter((o) => !o.deletedAt && ['form', 'view', 'dashboard', 'workflow'].includes(o.kind) && !(o.kind==='dashboard'&&o.id===`dash_overview_${ws}`))
    .slice(0, 200).map((o) => ({ kind: o.kind, id: o.id, name: o.name ?? undefined, moduleId: o.moduleId ?? undefined, ...(o.kind === 'workflow' ? { enabled: o.doc?.enabled === true } : {}), ...(o.kind==='form'&&o.doc?{fieldIds:sectionFieldIds(o.doc),sections:Array.isArray(o.doc.sections)?o.doc.sections:undefined}:{}), ...(o.kind==='dashboard'?{widgets:Array.isArray(o.doc?.widgets)?o.doc.widgets.map((w:any)=>({id:w.id,title:w.title,type:w.engineWidget?.type??w.type,moduleId:w.moduleId,fieldId:w.fieldId,groupBy:w.groupBy,agg:w.agg,dateRange:w.dateRange,engineWidget:w.engineWidget})):[]}: {}) }))
  const dataflows = await new DataFlowService(repo, ws).list().then((fs) => fs.slice(0, 100).map((f) => ({ id: f.id, name: f.name, enabled: f.enabled }))).catch(() => [])
  return { modules: (snap.modules ?? []).filter((m) => !m.deletedAt).map((m) => ({ id: m.id, name: m.name, fields: m.fields as unknown as { id: string; label: string; type: string }[] })), objects, dataflows }
}

/** which of these addresses the module already holds, whatever their capitals */
async function emailsIn(repo: CrmRepository, ws: string, m: ListModule, wanted: string[]): Promise<Set<string>> {
  const field = m.fields.find((f) => f.type === 'email') ?? m.fields.find((f) => /^e-?mail/i.test(f.label))
  const have = new Set<string>()
  if (!field) return have
  const take = (rows: { data: Record<string, unknown> }[]) => { for (const r of rows) { const v = r.data[field.id]; if (typeof v === 'string') have.add(v.trim().toLowerCase()) } }
  const first = await repo.queryRecords(ws, m.id, { limit: 500 })
  take(first.records)
  if (first.total <= 5000) { for (let offset = 500; offset < first.total; offset += 500) take((await repo.queryRecords(ws, m.id, { limit: 500, offset })).records) }
  // a very large module is asked for these addresses only
  else for (let i = 0; i < wanted.length; i += 250) take((await repo.queryRecords(ws, m.id, { where: [{ field: field.id, op: 'in', value: wanted.slice(i, i + 250) }], limit: 500 })).records)
  return have
}

/** a report or summary card only for what asked for one (or has something to chart): "how many customers do I have" is one plain sentence */
function shownAs(request: string, answer: string, steps: readonly ToolResultLike[], report: boolean): Presentation {
  const asked = report ? 'report' : wantedPresentation(request)
  const p = steps.length ? presentationFromData({ request, answer, steps: [...steps], wantReport: asked === 'report' }) : null
  return !p || (!asked && p.type === 'summary' && p.metrics.length < 2) ? { type: 'answer', markdown: answer } : p
}

export async function handleGeniusExecute(d: ExecuteDeps, body: GeniusExecuteBody): Promise<ExecuteResponse> {
  // "yes, I approved the plan" carries no content of its own: plan the build from the plan that was just approved
  let agreed = false
  if (!body.ops && !body.decision && !body.approved && !body.discussOnly && !body.revise && !body.requirements?.length) {
    const plan = approvedPlanText(body.request, body.history)
    agreed = !!plan
    if (plan) body = { ...body, request: `The user approved this plan. Build it now, as a plan of changes for their review:\n\n${plan.slice(0, 20000)}`.slice(0, 40000) }
  }
  const tracer = d.tracer ?? noopTracer
  const trace = tracer.trace('genius.execute', { tenantId: body.workspaceId, userId: d.userId, sessionId: body.threadId, tags: [body.approved ? 'approved' : 'proposal'], metadata: { requestChars: body.request.length, hasOps: !!body.ops, discussOnly: !!body.discussOnly } })
  try {
    const out = body.revise ? await revisePlan(d, body, body.revise, trace) : await runGeniusExecute(d, body, trace, { agreed })
    trace.update({ route: out.route, lifecycle: out.lifecycle, capability: out.capability })
    const acts = out.actions ?? []
    if (acts.length) trace.score('ops_success_rate', acts.filter((a) => a.status === 'done').length / acts.length)
    trace.end({ output: { route: out.route, lifecycle: out.lifecycle }, level: out.ok ? 'DEFAULT' : 'WARNING' })
    return out
  } catch (e) {
    trace.end({ level: 'ERROR', statusMessage: e instanceof Error ? e.message : 'error' })
    throw e
  } finally {
    await tracer.flush()
  }
}

/** a checkpoint store that is down must stop an approval-required task, never fall back to approving in memory */
const storeDown = (e: unknown): unknown => (e instanceof Error && /checkpoint store error|checkpoint config needs/.test(e.message) ? new ApiError(503, 'approval_store_unavailable', 'Durable storage for approvals is unavailable, so nothing was started. Nothing was changed.', { details: {} }) : e)

const PLAN_OPS = ROSTER.filter((a) => a.mode === 'plan').flatMap((a) => [...a.ops])
/**
 * A change to a plan that is still waiting. Only the change is proposed; it is folded into the plan by rules, so everything not mentioned
 * stays as it was. The result is a new plan: new hash, own approval. Nothing is applied here.
 */
async function revisePlan(d: ExecuteDeps, body: GeniusExecuteBody, base: NonNullable<GeniusExecuteBody['revise']>, trace: TraceHandle): Promise<ExecuteResponse> {
  if (body.discussOnly) throw new ApiError(403, 'discuss_only', 'Discuss Only is on, so the plan was not changed. Turn it off to edit the plan.', { details: {} })
  if (!d.proposeScoped) throw new ApiError(503, 'not_configured', 'Plans cannot be edited by message here. Nothing was changed.', { details: {} })
  const shape = await shapeOf(d.repo, body.workspaceId, await d.repo.snapshot(body.workspaceId))
  const planned = plannedShape(shape, base.ops)
  const ask = (fix?: string[]) => d.proposeScoped!({
    request: `Change to a plan that is waiting for approval: ${body.request}`, shape: planned, history: body.history,
    scope: { agent: 'Genius plan editor', allow: PLAN_OPS, ...(fix ? { fix } : {}), brief: 'The workspace block shows the workspace as it will be with the plan applied. Return ONLY the operations that make the requested change, as if the planned parts already existed: field.add, field.update and field.delete for fields; module.update to rename, or with {"archived":true} to take a module out; object.update and object.delete for planned forms, views, pipelines (kind view), dashboards and automations; create operations for new parts. Do not repeat what stays the same.' },
  })
  // when nothing can be planned because the app cannot do it, that is the answer, not "I could not tell what to change"
  const impossible = limitsIn(body.request, { edit: true })
  const cannot = () => new ApiError(422, 'not_supported', `${impossible.join(' ')} The plan is still waiting, exactly as it was.`, { details: {} })
  let delta: SchemaOp[]
  try { delta = await ask() } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 422) throw e
    try { delta = await ask([e.message.replace(/ Nothing was changed\.$/, '')]) } catch (e2) { throw impossible.length && e2 instanceof ApiError && e2.status === 422 ? cannot() : e2 }
  }
  const { ops, notes, changed } = foldOps(base.ops, delta)
  if (!changed && impossible.length) throw cannot()
  if (!changed) throw new ApiError(422, 'no_plan', 'I could not tell what to change in the plan. It is still waiting, exactly as it was. Say which module, field or workflow you mean.', { details: {} })
  if (!ops.length) throw new ApiError(422, 'no_plan', 'That would leave nothing in the plan. It is still waiting, exactly as it was. Press Cancel if you do not want it.', { details: {} })
  const issues = checkOps(ops, shape)
  if (issues.length) throw new ApiError(422, 'plan_invalid', `${issues.slice(0, 3).map((i) => i.message.replace(/ Nothing was changed\.$/, '')).join(' ')} The plan is still waiting, exactly as it was.`, { details: { issues } })
  const limitations = base.limitations ?? limitsIn(base.request, { workflows: base.ops.some((o) => o.op === 'workflow.create') })
  const said = restate({ confirmed: base.confirmed ?? [], assumptions: base.assumptions ?? [], limitations }, base.ops, ops, body.request)
  const next = await runGeniusExecute(d, { workspaceId: body.workspaceId, request: base.request, ops, ...(body.fullAccess ? { fullAccess: true } : {}) }, trace, { ...said, revised: true, notes })
  // one plan, one open approval: the replaced one is closed here, not only by the page, whose message can get lost
  const old = base.replaces
  if (old && next.lifecycle === 'awaiting_approval' && next.threadId !== old.threadId) {
    try { await runGeniusExecute(d, { workspaceId: body.workspaceId, request: base.request, threadId: old.threadId, planHash: old.planHash, decision: 'cancel' }, trace, {}) } catch (e) {
      // already decided, expired or gone: there is nothing left to close. Anything else would leave two plans open
      if (!(e instanceof ApiError) || !['approval_not_found', 'approval_already_used', 'approval_expired'].includes(e.code)) throw e
    }
  }
  return next
}

/** answers the questions a CRM build still has, or returns the request the planner should see; undefined when this is not a CRM build */
async function discoverBuild(d: ExecuteDeps, body: GeniusExecuteBody): Promise<Discovery | undefined> {
  if (body.ops || body.decision || body.approved || body.discussOnly) return undefined
  if (!body.requirements?.length && !isCrmBuild(body.request)) return undefined
  const snap = await Promise.resolve().then(() => d.repo.snapshot(body.workspaceId)).catch(() => null)
  const modules = ((snap?.modules ?? []) as unknown as (KnownModule & { deletedAt?: string | null; archived?: boolean })[]).filter((m) => !m.deletedAt && !m.archived)
  return discover({ request: body.request, requirements: body.requirements, decideForMe: body.decideForMe, modules })
}

async function runGeniusExecute(d: ExecuteDeps, body: GeniusExecuteBody, trace: TraceHandle, extra: { agreed?: boolean; confirmed?: string[]; assumptions?: string[]; limitations?: string[]; /** the limitations are already complete: the first request is not read for them again */ revised?: boolean; notes?: string[] } = {}): Promise<ExecuteResponse> {
  const ws = body.workspaceId
  // a wish without a change in it ("clean up my customers") is answered with what is really there, never with an invented plan
  const goal = body.ops || body.decision || body.approved || body.requirements?.length ? null : vagueGoal(body.request)
  const looked = goal ? await inspect(d.repo, ws, goal, { discussOnly: body.discussOnly }).catch(() => null) : null
  if (looked) return { ok: true, route: 'read', lifecycle: 'applied', response: looked, actions: [], kind: 'analysis' }
  const found = extra.agreed ? undefined : await discoverBuild(d, body)
  if (found?.questions.length) {
    const response = `Before I plan this, ${found.questions.length === 1 ? 'one question' : `${found.questions.length} questions`}. Answer what matters to you, or say "you decide" and I will list what I assumed.`
    trace.event('discovery.asked', { topics: found.questions.map((q) => q.id) })
    return { ok: true, route: 'write', lifecycle: 'needs_input', response, actions: [], discovery: found, presentation: { type: 'answer', markdown: response } }
  }
  const assumptions = extra.assumptions ?? found?.assumptions ?? []
  const confirmed = extra.confirmed ?? (found ? understood(found) : [])
  if (found) body = { ...body, request: plannedRequest(body.request, found) }
  let ops: SchemaOp[] = body.ops ?? []
  let run: RunRow | undefined
  let pending = false
  let readSteps: ToolResultLike[] = []
  let delegation: string[] = []
  let agents: ExecuteResponse['agents']
  let strategy: string | undefined
  const workflowScope = !body.ops && !body.approved && !body.decision && !body.discussOnly ? splitWorkflowLimitations(body.request) : { request: body.request, limitations: [] }
  let limitations: string[] = [...(extra.limitations ?? []), ...workflowScope.limitations]
  let findings: CoreFinding[] = []
  let planNotes: string[] = []
  // a pasted list of people is read by rule, entry by entry: a model writing out fifty calls stops early and nothing says so
  const list = body.ops || body.decision || body.approved || body.discussOnly || found ? null : readRecordList(body.request)
  let tally: ListTally | undefined
  // A pending approval lives in the checkpointed graph. With a durable checkpointer, new plans pause at the approval node (interrupt) and the
  // same thread resumes with the decision. `ops` + `approved` without a thread is the older approve-by-hash path (repair proposals use it).
  const durable = !!d.checkpointer
  // approving by hash alone (operations + `approved`, no thread) is the older path. With durable storage it is closed: every approval,
  // including a correction proposed after a failed run, must go through the paused graph thread.
  const legacyApprove = !!body.ops && !!body.approved && !body.decision && !body.threadId
  if (durable && legacyApprove) throw new ApiError(409, 'approval_required', 'Changes are approved through Review & Apply. Ask for the change again to get an approval you can accept. Nothing was changed.', { details: {} })
  const isDecision = durable && !!body.threadId && (body.decision !== undefined || !!body.approved)
  const useInterrupt = durable
  let continuing = false
  const threadShort = body.threadId ?? crypto.randomUUID()
  const threadKey = `${ws}:${threadShort}`
  const graph = buildGenius({
    discussOnly: body.discussOnly,
    arbitrate: d.intent && !body.ops ? async (request, turn) => (needsArbitration(request, turn as never) ? d.intent!({ request, history: body.history ?? [], gate: turn }) : undefined) : undefined,
    interruptApproval: useInterrupt,
    planMeta: async (prev) => {
      const now = Date.now()
      return { hash: await planHashOf(ops), version: prev + 1, ops, userId: d.userId, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + (d.approvalTtlMs ?? APPROVAL_TTL_MS)).toISOString(), touched: await touchedVersions(d.repo, ws, ops) } satisfies PlanRef
    },
    approvalPayload: (plan, thread) => approvalPayloadFor(plan, thread),
    // an interrupted run that continues has already changed some of these modules itself, so only a first start is checked
    revalidate: async (plan) => (continuing ? undefined : staleReason(d.repo, ws, plan)),
    // a CRM build whose questions are settled is a build, whatever its answers happen to sound like
    forceWrite: (!!body.ops || !!found || !!list) && !body.discussOnly && !body.decision,
    hasModules: d.hasModules,
    knownNames: d.knownNames,
    history: body.history,
    // the UI has its own answer path for conversation (writeOnly); otherwise the conversation is answered as one, never as a CRM read
    converse: async (req, history) => {
      if (body.writeOnly) return ''
      if (d.converse) return d.converse(req, history)
      const r = await d.answer(req)
      return typeof r === 'string' ? r : r.text
    },
    capabilities: d.capabilities && {
      ...d.capabilities,
      read: async (c, req) => {
        const r = await d.capabilities!.read(c, req)
        if (typeof r === 'string') return r
        readSteps = (r.steps ?? []) as ToolResultLike[]
        return r.text
      },
    },
    read: async (req) => {
      // writeOnly: the UI has its own answer path for conversation; only data questions are answered here
      if (body.writeOnly) { const k = classifyTurn(req, { discussOnly: body.discussOnly, hasModules: d.hasModules, knownNames: d.knownNames }).kind; if (k !== 'read' && k !== 'analysis') return '' }
      const r = await d.answer(req, body.history)
      if (typeof r === 'string') return r
      readSteps = r.steps ?? []
      return r.text
    },
    plan: async () => {
      // A disconnected/unsupported future external workflow must never be turned into
      // a one-off send (or substituted with a notification). Plan independent supported
      // objectives from the original request, but keep all omitted objectives visible.
      if (!ops.length && workflowScope.limitations.length && !workflowScope.request.trim()) throw new ApiError(422, 'unsupported_workflow_action', workflowScope.limitations.join(' ') + ' Nothing was changed.', { details: {} })
      const planRequest = workflowScope.request
      const historyForPlan = workflowScope.limitations.length ? undefined : body.history
      if (!ops.length && list) {
        const ws0 = (await d.repo.listWorkspaces()).find((w) => w.id === ws)
        if (!ws0) throw new ApiError(404, 'workspace_not_found', 'That workspace does not exist or you are not a member.', { details: {} })
        if (!(ws0.permissions ?? []).includes('records.create')) throw new ApiError(403, 'forbidden', 'Your role cannot add records here. Nothing was changed.', { details: { permission: 'records.create' } })
        const modules = ((await d.repo.snapshot(ws, null, 1)).modules ?? []).filter((m) => !m.deletedAt) as unknown as ListModule[]
        const at = listModule(ownWords(body.request), modules)
        if ('ask' in at) throw new ApiError(422, 'needs_clarification', `${at.ask} Nothing was changed.`, { details: {} })
        const planned = planRecordList(list, at.module, await emailsIn(d.repo, ws, at.module, list.entries.map((e) => e.email)), () => `rec_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`)
        if ('ask' in planned) throw new ApiError(422, 'needs_clarification', `${planned.ask} Nothing was changed.`, { details: {} })
        if (!planned.ops.length) throw new ApiError(422, 'nothing_to_change', `${planned.notes.join(' ')} Nothing was changed.`, { details: { tally: planned.tally } })
        ops = planned.ops
        planNotes = planned.notes
        tally = planned.tally
      } else if (!ops.length && d.proposeScoped) {
        const ws0 = (await d.repo.listWorkspaces()).find((w) => w.id === ws)
        if (!ws0) throw new ApiError(404, 'workspace_not_found', 'That workspace does not exist or you are not a member.', { details: {} })
        const snap = await d.repo.snapshot(ws)
        const shape = await shapeOf(d.repo, ws, snap)
        // a plain "add these fields" is also read by rule: the plan is completed from it, and it stands in when the model found nothing usable
        const plain: SimpleField[] | null = readSimpleFields(planRequest, shape.modules)
        // when the plan is exactly what the rule read in the message, there is nothing left for a second model to judge
        const judge: ExecuteDeps['semanticEvaluate'] = d.semanticEvaluate && (async (a) => (plain && isExactly(a.ops, plain) ? undefined : d.semanticEvaluate!(a)))
        try {
          const planSpan = trace.span('plan', body.request)
          const cp = await planCoreBatched(planRequest, { permissions: ws0.permissions ?? [], shape, history: historyForPlan, propose: d.proposeScoped, capabilities: d.capabilities, discussOnly: body.discussOnly, route: d.route, semanticEvaluate: judge, changeRequested: true }, checkOps, d.checkpointer ? { core: { checkpointer: d.checkpointer, workspaceId: ws, threadId: `${ws}:core:${body.threadId ?? 'req'}:${stableHash(body.request)}`, cleanupOnDone: true } } : {}).catch((e) => { planSpan.end({ level: 'ERROR', statusMessage: e instanceof Error ? e.message : 'error' }); throw e })
          planSpan.end({ output: { ops: cp.ops.length, rounds: cp.rounds, issues: cp.issues.length }, level: cp.issues.length ? 'WARNING' : 'DEFAULT', metadata: { agents: cp.tasks.map((t) => t.agent), stoppedBecause: cp.stoppedBecause } })
          if (cp.issues.length) throw new ApiError(422, 'plan_invalid', `${cp.issues.slice(0, 3).map((i) => i.message.replace(/ Nothing was changed\.$/, '')).join(' ')} Nothing was changed.`, { details: { issues: cp.issues } })
          if (cp.clarify) throw new ApiError(422, 'needs_clarification', `${cp.clarify} Nothing was changed.`, { details: {} })
          ops = cp.ops
          strategy = cp.strategy
          limitations = [...new Set([...limitations, ...(cp.evaluation?.limitations ?? [])])]
          if (cp.delegated) { delegation = cp.reports.map((r) => `${r.label}: ${r.detail}`); agents = cp.reports.map((r) => ({ id: r.id, agent: r.agent, label: r.label, status: r.status, detail: r.detail, opIds: r.opIds })) }
        } catch (e) {
          const refused = e instanceof CoreError || e instanceof ApiError ? e : undefined
          const modelFailed = !refused || refused.status === 422 || refused.status >= 500 // also when no model is connected: these need none
          if (!plain || !modelFailed) {
            if (e instanceof CoreError) throw new ApiError(e.status, e.code, e.message, { details: e.details })
            throw e
          }
          trace.event('plan.by_rule', { fields: plain.length, reason: refused?.code ?? 'model_failed' })
          ops = []
        }
        const fresh = withoutExistingFields(completeFieldOps(ops, plain, shape.modules), shape.modules)
        if (!fresh.ops.length && fresh.notes.length) throw new ApiError(422, 'nothing_to_change', `${fresh.notes.join(' ')} Nothing was changed.`, { details: {} })
        ops = fresh.ops
        planNotes = fresh.notes
      } else if (!ops.length) ops = await d.propose(planRequest, historyForPlan)
      if (!ops.length) throw new ApiError(422, 'no_plan', workflowScope.limitations.length ? `${workflowScope.limitations.join(' ')} The remaining objectives could not be planned. Nothing was changed.` : 'I understood the requested change, but could not prepare a valid plan. Nothing was changed.', { details: {} })
      if (body.planHash && !isDecision && body.planHash !== (await planHashOf(ops))) throw new ApiError(409, 'plan_changed', 'The plan changed after you reviewed it. Review it again before approving.', { details: {} })
      if (!body.approved && !isDecision && ops.some(o=>['module.create','field.add','field.update','formula.create','dataflow.create'].includes(o.op))) {
        const snap = await d.repo.snapshot(ws)
        const shape={modules:(snap.modules??[]).filter(m=>!m.deletedAt).map(m=>({id:m.id,name:m.name,fields:m.fields as never}))}
        ops=stageSchemaConnections(ops,shape.modules)
        const flows=normalizeFlowOps(ops,shape.modules as ShapeModule[])
        const flowError=flows.reports.find(r=>r.errors.length)
        if(flowError)throw new ApiError(422,'plan_invalid',`Data flow ${flowError.opId}: ${flowError.errors.join('; ')}. Nothing was changed.`)
        ops=flows.ops
        const issues=checkOps(ops,shape)
        if(issues.length) throw new ApiError(422,'plan_invalid',issues[0].message,{details:{issues}})
        if(!SchemaOpsBody.safeParse(ops).success)throw new ApiError(422,'plan_invalid','The connected schema plan exceeds the supported operation limit. Split the request into smaller parts. Nothing was changed.')
      }
      // an edit of one record is tied to that record; an approved plan is never touched (its hash covers the operations as they were shown)
      if (!body.approved && !isDecision) ops = await prepareFormUpdates(d.repo,ws,ops)
      if (!body.approved && !isDecision) ops = await prepareDashboardChanges(d.repo,ws,await prepareWorkflows(d.repo,ws,await pinToOneRecord(d.repo,ws,ops),body.request),body.request)
      if (!body.fullAccess && !body.approved && !isDecision) {
        const gated = ops.flatMap((o) => { const why = needsFullAccess(o); return why ? [`${opLabel(o) ?? o.op} (${why})`] : [] })
        if (gated.length) throw new ApiError(422, 'full_access_required', `This plan needs Full access: ${gated.slice(0, 4).join('; ')}. Turn Full access on (the switch above the chat) and ask again. Nothing was changed.`, { details: {} })
      }
      return compileSchemaOps(ops, ws)
    },
    execute: async (actions) => {
      // defence in depth: whatever path got here, nothing is applied unless a person pressed Apply (approved this exact plan)
      if (!body.approved && !isDecision) throw new ApiError(409, 'approval_required', 'Nothing is applied until you press Apply. Nothing was changed.', { details: {} })
      const wanted = d.runtime.wanted
      const execSpan = trace.span('execute', { actions: actions.length, runtime: wanted })
      const approved = await approveRun(d.grants, { userId: d.userId, repo: d.repo, workspaceId: ws, ops, provider: wanted })
      run = approved.run
      if (wanted === 'inline') {
        const atomic = !!d.execs && (body.atomic ?? d.atomicDefault ?? false)
        if (atomic) {
          const ar = await runInlineAtomic({ grants: d.grants, secret: d.secret, manager: d.execs!, budgetMs: d.atomicBudgetMs ?? 20_000 }, run)
          run = ar.run
          pending = ar.pending // a time slice or retry is waiting: the next scheduler tick continues it from its checkpoint
        } else run = await runInline(d.grants, d.secret, run)
        if (d.ledger && !pending) {
          const applied = new Set(actions.filter((a) => statusOf(run!, a.id)?.status === 'done').map((a) => a.id))
          const n = await recordAppliedPlan(d.ledger, ws, ops, { runId: run.execution_id, userId: d.userId, applied })
          trace.event('ledger.recorded', { facts: n })
        }
        const after = decompose(body.request).filter(isAfterTask)
        if (after.length) {
          const compiled = compileSchemaOps(ops, ws)
          findings = await finishCore(after, {
            capabilities: d.capabilities,
            // the verification agent reads every approved change back from the database again, independently of the run's own checks
            readBack: async () => {
              const bad: string[] = []
              for (const a of compiled) if (!(await verifySchemaAction(d.repo, ws, a).catch(() => false))) bad.push(a.id)
              return bad.length ? { ok: false, text: `Read back from the database: ${compiled.length - bad.length} of ${compiled.length} changes found as approved. NOT found: ${bad.join(', ')}.` } : { ok: true, text: `Read back from the database: all ${compiled.length} changes were found as approved.` }
            },
          })
        }
      } else if (run.provider_execution_id === 'pending') {
        const provider = d.providers?.[wanted]
        if (!provider) throw new ApiError(503, 'runtime_unavailable', `${wanted} is not configured. Nothing was started.`, { details: {} })
        const payload: StartPayload = { runId: run.execution_id, workspaceId: ws, planHash: run.plan_hash, bootstrapToken: await signBootstrapToken(d.secret, { id: run.execution_id, ws, user: d.userId, hash: run.plan_hash }), actions: actions.map((a) => ({ id: a.id, type: a.type, dependsOn: a.dependsOn, idempotencyKey: a.idempotencyKey })) }
        try {
          const { providerExecutionId } = await provider.start({ executionId: run.execution_id, workspaceId: ws, workflowType: 'genius.execute', workflowVersion: 1, idempotencyKey: run.idempotency_key, payload, traits: { longRunning: true, crossSystem: false, needsApprovalWait: false, workerNative: wanted === 'cloudflare_workflows' } })
          await d.grants.store.setProvider(run.execution_id, providerExecutionId)
        } catch (e) {
          await d.grants.store.cancel(run.execution_id) // never silently switch provider: the run is cancelled, not re-routed
          throw new ApiError(502, 'runtime_start_failed', `${wanted} could not start the run (${e instanceof Error ? e.message : 'error'}). Nothing was changed.`, { details: {} })
        }
        pending = true
      } else pending = run.state === 'running' // duplicate submission: the run is already started, do not start it again
      const results: ActionResult[] = actions.map((a) => {
        const s = statusOf(run!, a.id)
        return { id: a.id, status: (s?.status as ActionResult['status']) ?? (pending ? 'running' : 'blocked'), ...(s?.error ? { error: s.error } : {}) }
      })
      execSpan.end({ output: { done: results.filter((r) => r.status === 'done').length, total: results.length }, level: results.some((r) => r.status === 'failed') ? 'WARNING' : 'DEFAULT' })
      return { results, lifecycle: pending ? 'applying' : (run.lifecycle as LifecycleState), text: results.map((r) => `${r.status}: ${r.id}${r.error ? ` (${r.error})` : ''}`).join('\n') }
    },
  }, d.checkpointer)
  const cfg = { configurable: { thread_id: threadKey, workspace_id: ws } }
  // a pending approval can only be decided by its owner, for its exact plan, once, while it is still valid
  let resume: Command | undefined
  let release: (() => Promise<void>) | undefined
  if (isDecision) {
    const lease = isLeaseStore(d.checkpointer) ? d.checkpointer : undefined
    const owner = crypto.randomUUID()
    if (lease) {
      if (!(await lease.claim(threadKey, owner, 120, ws))) throw new ApiError(409, 'approval_in_progress', 'This approval is already being processed. Nothing was changed twice.', { details: {} })
      // a long run keeps its lease, so nobody else can start the same plan while it is still working
      const beat = setInterval(() => void lease.claim(threadKey, owner, 120, ws).catch(() => undefined), 40_000)
      release = async () => { clearInterval(beat); await lease.release(threadKey, owner) }
    }
    try {
      const st = await graph.getState(cfg).catch((e: unknown) => { throw storeDown(e) })
      const ref = st.values?.plan as PlanRef | undefined
      if (!ref) throw new ApiError(404, 'approval_not_found', 'There is no pending approval for that request. Ask again to get a fresh plan.', { details: {} })
      if (ref.userId !== d.userId) throw new ApiError(403, 'forbidden', 'Only the person who asked for this change can decide it.', { details: {} })
      // approved, started, and the worker went away before it finished: approving the same plan again continues that run from its records
      continuing = st.next.includes('execute') && (body.decision ?? 'approve') === 'approve'
      if (!continuing && !st.next.includes('await_approval')) throw new ApiError(409, 'approval_already_used', 'This approval was already decided. Nothing was changed again.', { details: {} })
      if (!continuing && Date.parse(ref.expiresAt) < Date.now()) throw new ApiError(410, 'approval_expired', 'This approval expired. Ask again to get a fresh plan. Nothing was changed.', { details: {} })
      const decision = body.decision ?? 'approve'
      if (!body.planHash || body.planHash !== ref.hash) throw new ApiError(409, 'plan_changed', 'The plan changed after you reviewed it. Review it again before deciding.', { details: {} })
      ops = ref.ops as SchemaOp[]
      if (decision === 'edit') {
        if (!body.ops?.length) throw new ApiError(422, 'no_plan', 'Send the edited operations to resubmit. Nothing was changed.', { details: {} })
        const snap = await d.repo.snapshot(ws)
        const shape={modules:(snap.modules??[]).filter(m=>!m.deletedAt).map(m=>({id:m.id,name:m.name,fields:m.fields as never}))}
        body.ops=stageSchemaConnections(body.ops,shape.modules)
        const flows=normalizeFlowOps(body.ops,shape.modules as ShapeModule[])
        const flowError=flows.reports.find(r=>r.errors.length)
        if(flowError)throw new ApiError(422,'plan_invalid',`Data flow ${flowError.opId}: ${flowError.errors.join('; ')}. Nothing was changed.`)
        body.ops=flows.ops
        const issues = checkOps(body.ops,shape)
        if (issues.length) throw new ApiError(422, 'plan_invalid', `${issues.slice(0, 3).map((i) => i.message.replace(/ Nothing was changed\.$/, '')).join(' ')} Nothing was changed.`, { details: { issues } })
        const edited=await prepareDashboardChanges(d.repo,ws,await prepareWorkflows(d.repo,ws,await pinToOneRecord(d.repo,ws,await prepareFormUpdates(d.repo,ws,body.ops)),body.request),body.request)
        const gated = body.fullAccess ? [] : edited.flatMap((o) => { const why = needsFullAccess(o); return why && !(ref.ops as SchemaOp[]).some((x) => JSON.stringify(x) === JSON.stringify(o)) ? [`${opLabel(o) ?? o.op} (${why})`] : [] })
        if (gated.length) throw new ApiError(422, 'full_access_required', `The edited plan needs Full access: ${gated.slice(0, 4).join('; ')}. Turn Full access on (the switch above the chat) and edit it again. Nothing was changed.`, { details: {} })
        body.ops = edited
        ops = body.ops // a new plan version: it is hashed, shown and approved again; the old approval does not carry over
        resume = new Command({ resume: { decision: 'edit', ops: body.ops } satisfies ApprovalDecision })
      } else if (decision === 'approve') resume = new Command({ resume: { decision: 'approve', planHash: ref.hash, userId: d.userId } satisfies ApprovalDecision })
      else resume = new Command({ resume: { decision } satisfies ApprovalDecision })
    } catch (e) { await release?.().catch(() => undefined); throw e }
  }
  let out: Awaited<ReturnType<typeof graph.invoke>>
  try {
    out = await graph.invoke((continuing ? null : resume ?? { request: body.request, approved: durable ? false : !!body.approved }) as never, cfg)
  } catch (e) {
    throw storeDown(e)
  } finally {
    await release?.().catch(() => undefined)
  }
  // what the person reads before approving: from the operations themselves, so it cannot differ from what is applied
  const viewOf = async (): Promise<{ plan: PlanView }> => {
    const snap = await Promise.resolve().then(() => d.repo.snapshot(ws)).catch(() => null)
    const modules = (snap?.modules ?? []).filter((m) => !m.deletedAt).map((m) => ({ id: m.id, name: m.name, fields: m.fields as never }))
    return { plan: describePlan(ops, { modules, confirmed, assumptions, limitations, ...(extra.revised ? {} : { request: body.request }) }) }
  }
  const interrupted = (out as { __interrupt__?: { value: ApprovalPayload }[] }).__interrupt__?.[0]?.value
  if (interrupted) {
    const response = `Plan ready: ${interrupted.summary}. Risk: ${interrupted.risk}. Nothing has been changed. Approve, edit or reject it.`
    const planHash = await planHashOf(ops)
    const meta0 = out.actions.map((a) => ({ id: a.id, type: a.type, ...(opLabel(ops.find((o) => o.id === a.id)) ? { label: opLabel(ops.find((o) => o.id === a.id)) } : {}), dependsOn: a.dependsOn, status: 'planned' }))
    const notes = await previewSchemaOps(d.repo, ws, ops).catch(() => [] as string[])
    const text = [response, ...(extra.notes ?? []), ...planNotes, ...(limitations.length ? ['Not possible in this app, so it is not in the plan:', ...limitations.map((x) => `- ${x}`)] : []), ...(delegation.length ? ['Genius delegated this to:', ...delegation.map((x) => `- ${x}`)] : []), ...notes].join('\n')
    return { ok: true, route: 'write', lifecycle: 'awaiting_approval', planHash, ops, ...(tally ? { tally } : {}), response: text, actions: meta0, ...(await viewOf()), threadId: threadShort, approval: interrupted, ...(agents ? { agents } : {}), ...(strategy ? { strategy } : {}), ...(out.capability ? { capability: out.capability } : {}), presentation: { type: 'execution_plan', lifecycle: 'awaiting_approval', summary: text.slice(0, 1000), planHash, actions: asActions(meta0) } }
  }
  if (out.lifecycle === 'cancelled') return { ok: true, route: 'write', lifecycle: 'cancelled', response: out.response ?? 'Cancelled. Nothing was changed.', actions: [], threadId: threadShort, presentation: { type: 'answer', markdown: out.response ?? 'Cancelled. Nothing was changed.' } }
  if (out.route === 'conversation') {
    const kind = out.kind
    const presentation: Presentation | undefined = out.response ? { type: out.quick || kind !== 'question' ? 'conversation' : 'explanation', markdown: out.response } : undefined
    return { ok: true, route: 'conversation', lifecycle: out.lifecycle ?? 'applied', response: out.response ?? '', actions: [], kind, suppressed: out.suppressed, quick: !!out.quick, ...(presentation ? { presentation } : {}) }
  }
  if (out.route === 'read') {
    const kind = out.kind
    const presentation: Presentation | undefined = !out.response ? undefined
      : out.quick ? { type: 'conversation', markdown: out.response }
      : (kind === 'read' || kind === 'analysis') ? shownAs(body.request, out.response, readSteps, false)
      : { type: kind === 'question' ? 'explanation' : 'conversation', markdown: out.response }
    const cap = out.capability ? { capability: out.capability } : {}
    if (out.capability && out.response && !out.quick) {
      const p = shownAs(body.request, out.response, readSteps, out.capability === 'report' || out.capability === 'full_report')
      return { ok: true, route: 'read', lifecycle: out.lifecycle, response: out.response, actions: [], kind, ...cap, presentation: p }
    }
    return { ok: true, route: 'read', lifecycle: out.lifecycle, response: out.response, actions: [], kind, suppressed: out.suppressed, quick: !!out.quick, ...cap, ...(presentation ? { presentation } : {}) }
  }
  // the Integration agent stopped before planning (not connected, or missing scopes): nothing was planned or changed
  if (out.lifecycle === 'blocked' && !out.actions) return { ok: false, route: 'write', lifecycle: 'blocked', response: out.response, actions: [], ...(out.capability ? { capability: out.capability } : {}), presentation: { type: 'answer', markdown: out.response } }
  const planHash = await planHashOf(ops)
  const labelOf = (id: string) => opLabel(ops.find((o) => o.id === id))
  const meta = out.actions.map((a) => ({ id: a.id, type: a.type, ...(labelOf(a.id) ? { label: labelOf(a.id) } : {}), dependsOn: a.dependsOn }))
  if (out.lifecycle === 'awaiting_approval') {
    const actions = meta.map((m) => ({ ...m, status: 'planned' }))
    // structural and data-flow ops show their impact (and validation) before the user approves
    const notes = await previewSchemaOps(d.repo, ws, ops).catch(() => [] as string[])
    const response = [out.response, ...(extra.notes ?? []), ...planNotes, ...(limitations.length ? ['Not possible in this app, so it is not in the plan:', ...limitations.map((x) => `- ${x}`)] : []), ...(delegation.length ? ['Genius delegated this to:', ...delegation.map((x) => `- ${x}`)] : []), ...notes].join('\n')
    return { ok: true, route: 'write', lifecycle: 'awaiting_approval', planHash, ops, ...(tally ? { tally } : {}), response, actions, ...(await viewOf()), ...(agents ? { agents } : {}), ...(strategy ? { strategy } : {}), ...(out.capability ? { capability: out.capability } : {}), presentation: { type: 'execution_plan', lifecycle: 'awaiting_approval', summary: response.slice(0, 1000), planHash, actions: asActions(actions) } }
  }
  const results = out.results ?? []
  const done = results.filter((r) => r.status === 'done').length
  // the run's own word is not enough: every planned item is read back again before anything is called applied
  let unverified = false
  const report = run && !pending ? await verifyBuild(d.repo, ws, ops, results).catch((e) => {
    unverified = true
    trace.event('verification.unavailable', { error: e instanceof Error ? e.message.slice(0, 200) : 'error' })
    return undefined
  }) : undefined
  const gaps = report ? report.counts.missing + report.counts.failed : 0
  const applied = out.lifecycle === 'applied' && !gaps
  const lifecycle: LifecycleState = out.lifecycle === 'applied' && gaps ? 'failed' : out.lifecycle
  const note = d.runtime.note ? ` ${d.runtime.note}` : ''
  const finalActions = meta.map((m) => {
    const r = results.find((x) => x.id === m.id)
    const gone = r?.status === 'done' ? report?.items.find((i) => i.opId === m.id && i.status !== 'built') : undefined
    const error = r?.error ?? (gone ? `${gone.name}: ${gone.reason ?? 'not found when read back'}` : undefined)
    return { ...m, status: gone ? 'failed' : r?.status ?? 'blocked', ...(error ? { error } : {}) }
  })
  let repair: ExecuteResponse['repair']
  const failures = results.filter((r) => r.status === 'failed')
  // something the person may not do is not repaired by asking again
  if (!applied && !pending && d.proposeScoped && (failures.length || gaps) && !failures.some((r) => /permission|not allowed|forbidden/i.test(r.error ?? ''))) {
    try {
      const ws0 = (await d.repo.listWorkspaces()).find((w) => w.id === ws)
      const shape = await shapeOf(d.repo, ws, await d.repo.snapshot(ws))
      // a planned module that already exists only lacks fields: those are added by rule. The other failures go back to the specialists that own them
      // people from a pasted list are never rewritten by a model: what is missing is offered again exactly as it was approved
      const failed = failures.map((r) => ({ op: ops.find((o) => o.id === r.id)!, error: r.error ?? 'failed' })).filter((f) => f.op && !(f.op.op === 'records.create' && f.op.id.startsWith('add_records_')) && !(f.op.op === 'module.create' && shape.modules.some((m) => m.id === (f.op as { module: { id: string } }).module.id)))
      const r = failed.length ? await planRepair(body.request, failed, { permissions: ws0?.permissions ?? [], shape, propose: d.proposeScoped }, checkOps) : { ops: [] as SchemaOp[], issues: [] }
      // with the steps that never ran because of them; if those cannot be planned yet, the corrected ones are still offered
      const whole = report ? repairOps(ops, report, r.issues.length ? [] : r.ops, shape) : r.ops
      const fix = whole.length && !checkOps(whole, shape).length ? whole : r.issues.length ? [] : r.ops
      if (fix.length) {
        const left = report ? `${gaps} planned item${gaps === 1 ? ' is' : 's are'} not there yet. ` : ''
        const summary = `${left}${failed.length ? `Corrected ${failed.length} operation${failed.length === 1 ? '' : 's'} that failed. ` : ''}Review and approve this repair to finish. Nothing in it has run.`
        // the correction is a new plan: with durable storage it pauses at its own approval node, and nothing in it runs until it is approved there
        const next = await runGeniusExecute(d, { workspaceId: ws, request: body.request, ops: fix, ...(ops.some(needsFullAccess) ? { fullAccess: true } : {}) }, trace)
        if (next.lifecycle === 'awaiting_approval' && (!durable || next.threadId)) repair = { ops: fix, planHash: next.planHash ?? await planHashOf(fix), summary, ...(next.threadId ? { threadId: next.threadId } : {}), ...(next.approval ? { approval: next.approval } : {}), ...(next.plan ? { plan: next.plan } : {}) }
      }
    } catch { /* no correction is offered; the failure is reported as it is */ }
  }
  const off=ops.some(o=>o.op==='workflow.create'&&o.activateOnApproval)?' Approved workflows run on matching events while the app is open.':ops.some((o)=>o.op==='workflow.create') ? ' Workflows were created disabled.' : ''
  const base = pending ? `Approved and started on ${run?.provider}. Results will appear as each step is verified.${note}`
      : applied && unverified ? `The run reported ${done} change${done === 1 ? '' : 's'} as done.${off} Nothing is published or sent.${note}`
      : applied ? `Applied ${done} change${done === 1 ? '' : 's'} and confirmed each by reading it back.${off} Nothing is published or sent.${note}`
      : `${done > 0 ? 'Partly applied' : 'Not applied'} (${done} of ${results.length} done). Nothing is published.${report ? '' /* the read-back names every item and its reason, without system ids */ : `\n${out.response}`}`
  // what the read agents found on the saved state (testing, verification, analytics, reporting); only what they actually returned
  const omittedWorkflow = splitWorkflowLimitations(String(out.request ?? body.request)).limitations
  const response = [base, ...(omittedWorkflow.length ? ['The separately requested external automation is not included:', ...omittedWorkflow] : []), ...(report ? [reportText(report)] : unverified ? ['The final check could not run: I could not read the workspace back, so I cannot say whether everything in the plan is there. Open the modules to check before you rely on them.'] : []), ...findings.map((f) => `${f.label}${f.ok ? '' : ' (problem)'}: ${f.text}`)].join('\n\n')
  return {
    presentation: { type: 'execution_result', lifecycle: lifecycle as 'applied', summary: response.slice(0, 2000), runId: run?.execution_id, verified: applied && !unverified, published: false, actions: asActions(finalActions) },
    ok: applied || pending, route: 'write', lifecycle, runtime: run?.provider, runId: run?.execution_id, planHash,
    response,
    ...(report ? { report } : {}),
    ...(unverified ? { unverified } : {}),
    ...(repair ? { repair } : {}),
    actions: finalActions,
  }
}
