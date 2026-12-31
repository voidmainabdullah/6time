import type { CapabilityAgents, CapabilityReadResult } from '#/genius/plan/capabilities'
import type { WorkspaceShape, OpIssue, ProposeScope } from '#/server/genius/propose'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { agentById, type AgentId, type AgentSpec } from './roster'
import { decompose, isAfterTask, isPlanTask, type CoreTask } from './decompose'
import { scopeShape } from './scope'
import { coverageCorrections, extractRequirements, isSchemaDesign, requirementCoverage } from '#/genius/build/requirements'
import { Annotation, END, MemorySaver, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph'
import { handoff, runChain, runGuardrails, runConcurrent, type ChainTrail, type Strategy } from '#/genius/agent/patterns'
import { evaluatePlan, MANAGER_OF, profileRequest, specialistContracts, selectStrategy, verifyRoute, type Evaluation, type Profile, type RouteModel } from './strategy'

/**
 * Genius Core: the one intelligence a person talks to. It does not generate anything itself and does not execute anything itself.
 *   1. DECOMPOSE the request into agent tasks with dependencies (deterministic).
 *   2. DELEGATE each plan task to its agent in dependency order. An agent sees the modules earlier agents create in this same plan,
 *      may only return its own kinds of operation, and is only asked if the person holds the permissions its work needs.
 *   3. COMBINE the agents' operations into ONE plan, check it as a whole (unknown modules or fields, repeated ids) and, when it has
 *      problems, ask the agents that own the faulty operations to fix exactly those, once. Problems that remain are reported; a plan
 *      with problems is never offered for approval.
 *   4. After the person approves and the one execution layer has applied the plan and read it back, the read agents (testing,
 *      verification, analytics, reporting) run on the saved state, and their findings are combined with the real results.
 * Genius says only what the results show.
 */
export class CoreError extends Error {
  constructor(public status: number, public code: string, message: string, public details: Record<string, unknown> = {}) { super(message) }
}

export interface CoreDeps {
  /** what the person may do in this workspace (the execution layer checks again on every action) */
  permissions: readonly string[]
  /** the workspace as it is now */
  shape: WorkspaceShape
  history?: string[]
  /** the one proposal step, bound to the model; `scope` narrows it to one agent's part */
  propose: (a: { request: string; shape: WorkspaceShape; promptShape?: WorkspaceShape; history?: string[]; scope?: ProposeScope; onDropped?: (op: SchemaOp) => void }) => Promise<SchemaOp[]>
  /** the existing read-only capability agents */
  capabilities?: CapabilityAgents
  /** Discuss Only: no plan task may be delegated (guardrail), directly or through a specialist */
  discussOnly?: boolean
  /** optional semantic router: asked only when the plain reading cannot place the request on specialists with confidence */
  route?: RouteModel
  /** the graph already routed this request to planning: the planner must plan it, whatever the rule-based reading of the words says */
  changeRequested?: boolean
  /** the semantic half of the evaluator: does the plan deliver what was asked? Asked only after the deterministic checks pass */
  semanticEvaluate?: (a: { request: string; ops: SchemaOp[]; modules: WorkspaceShape['modules']; agents: string[]; idle?: { agent: string; job: string }[] }) => Promise<{ requirements: { text: string; satisfied: boolean; unsupported?: boolean; evidence?: string; problem?: string; agent?: string; opIds?: string[]; severity: 'high' | 'medium' | 'low' }[]; contradictions: string[]; unexpected: string[] } | undefined>
  /** most specialists asked at the same time within one dependency layer (default 3) */
  maxParallel?: number
}

export type TaskStatus = 'planned' | 'skipped' | 'denied' | 'blocked' | 'done' | 'failed'
export interface TaskReport { id: string; agent: AgentId; label: string; status: TaskStatus; detail: string; opIds: string[] }

export interface CorePlan {
  /** more than one agent worked on this request */
  delegated: boolean
  /** the lowest-complexity architecture chosen for this request */
  strategy: Strategy
  /** evaluator-optimizer rounds used to correct the combined plan */
  revisions: number
  /** set when the caller supplied a thread id: the checkpointed graph run this plan came from */
  threadId?: string
  /** whether this plan came from a resumed run, and why an older checkpoint was not resumed */
  run?: CoreRunInfo
  /** why this strategy, and whether the work was a fixed workflow, a dynamic agent or a mix */
  decision?: { reason: string; mode: 'workflow' | 'agent' | 'hybrid'; profile: Profile; chain: ChainTrail[] }
  /** the evaluator's last verdict on the combined plan */
  evaluation?: Evaluation
  /** the request names no objective the specialists can act on: the person is asked what they mean instead of Genius guessing */
  clarify?: string
  /** how much model work this plan took (cost control) */
  stats?: { proposals: number; routerCalls: number; parallelLayers: number; conflicts: string[] }
  tasks: CoreTask[]
  reports: TaskReport[]
  ops: SchemaOp[]
  /** read agents that run after the plan is applied */
  after: CoreTask[]
  /** problems that remain after the one repair round; non-empty means the plan must not be offered for approval */
  issues: OpIssue[]
}

const held = (deps: CoreDeps, spec: AgentSpec) => spec.permissions.every((p) => deps.permissions.includes(p))

/** the modules and fields a set of operations adds to a workspace, as later agents see them */
/** what a later agent must see of a field an earlier agent created: its type AND what it links to / its option ids (a data flow cannot be planned without them) */
const carry = (f: { id: string; label: string; type: string; relation?: { moduleId: string; cardinality?: string }; options?: Record<string, unknown>[] }) => ({ id: f.id, label: f.label, type: f.type, ...(f.relation ? { relation: { moduleId: f.relation.moduleId, ...(f.relation.cardinality ? { cardinality: f.relation.cardinality } : {}) } } : {}), ...(f.options?.length ? { options: f.options.filter((o) => typeof o.id === 'string').map((o) => ({ id: String(o.id), label: String(o.label ?? o.id) })) } : {}) })
export function withOps(shape: WorkspaceShape, ops: SchemaOp[]): WorkspaceShape {
  const modules = shape.modules.map((m) => ({ ...m, fields: [...m.fields] }))
  const objects = [...(shape.objects ?? [])]
  for (const o of ops) {
    if (o.op === 'module.create') modules.push({ id: o.module.id, name: o.module.name, fields: o.module.fields.map(carry) })
    if (o.op === 'field.add') modules.find((m) => m.id === o.moduleId)?.fields.push(carry(o.field))
    if (o.op === 'formula.create') modules.find(m => m.id === o.moduleId)?.fields.push({id:o.field.id,label:o.field.label,type:'formula'})
    if (o.op === 'form.create' && !objects.some(x=>x.kind==='form'&&x.id===o.form.id)) objects.push({kind:'form',id:o.form.id,name:o.form.name,moduleId:o.form.moduleId,fieldIds:o.form.fieldIds})
  }
  return { ...shape, modules,objects }
}

export async function planCore(request: string, deps: CoreDeps, checkOps: (ops: SchemaOp[], shape: WorkspaceShape) => OpIssue[], opts: { repairRounds?: number; /** durable state for the run (default: in memory) */ checkpointer?: BaseCheckpointSaver; threadId?: string; /** required by tenant-scoped checkpointers (the thread id must start with it) */ workspaceId?: string; cleanupOnDone?: boolean } = {}): Promise<CorePlan> {
  // 1. choose how to work: measure the request, route it when the plain reading is unsure, pick the simplest strategy (a chain: each stage is validated)
  const stats = { proposals: 0, routerCalls: 0, parallelLayers: 0, conflicts: [] as string[] }
  const counted: CoreDeps = { ...deps, propose: (a) => { stats.proposals++; return deps.propose(a) } }
  const profileOpts = { hasModules: deps.shape.modules.length > 0, discussOnly: deps.discussOnly, history: deps.history, changeRequested: deps.changeRequested }
  let routedEmpty = false
  const chain = await runChain({ tasks: decompose(request) }, [
    { name: 'profile', run: (x: { tasks: CoreTask[] }) => ({ tasks: x.tasks, profile: profileRequest(request, x.tasks, profileOpts) }) },
    {
      name: 'route',
      run: async (x: { tasks: CoreTask[]; profile: Profile }) => {
        // the model is asked only for a request that sounds like work but could not be placed; it never decides alone (verifyRoute)
        if (x.profile.confidence !== 'low' || !deps.route || deps.discussOnly || x.profile.conversational) return x
        stats.routerCalls++
        let routerFailed = false
        const answer = await deps.route({ request, specialists: specialistContracts() }).catch(() => { routerFailed = true; return [] })
        const routed = verifyRoute(request, answer, deps.permissions,x.tasks)
        // an answer with no objective means the request is vague; a router that failed says nothing, and the plain reading stands
        if (!routed && !routerFailed) routedEmpty = true
        return routed ? { tasks: routed, profile: { ...profileRequest(request, routed, profileOpts), confidence: 'high' as const }, routed: true } : x
      },
      validate: (o: { tasks: CoreTask[] }) => (o.tasks.every((t) => ROSTER.some((a) => a.id === t.agent)) ? [] : ['a task names a specialist that does not exist']),
    },
    { name: 'select', run: (x: { tasks: CoreTask[]; profile: Profile }) => ({ ...x, choice: selectStrategy(x.profile) }) },
  ])
  if (!chain.ok) throw new CoreError(500, 'strategy_failed', `Planning could not start (${chain.failedAt}). Nothing was changed.`)
  const picked = chain.output as { tasks: CoreTask[]; profile: Profile; choice: ReturnType<typeof selectStrategy> }
  const tasks = picked.tasks
  const planTasks = tasks.filter(isPlanTask)
  const after = tasks.filter(isAfterTask)
  const external = tasks.filter((t) => agentById(t.agent).mode === 'external')
  const strategy = picked.choice.strategy
  const decision = { reason: picked.choice.reason, mode: picked.choice.mode, profile: picked.profile, chain: chain.trail }
  if (planTasks.length) {
    const g = runGuardrails({ name: 'plan', readOnly: false }, { discussOnly: !!deps.discussOnly, permissions: deps.permissions })
    if (!g.ok) throw new CoreError(403, 'discuss_only', `${g.reason}. Nothing was changed.`)
  }
  const reports: TaskReport[] = []
  const say = (t: CoreTask, status: TaskStatus, detail: string, opIds: string[] = []) => { reports.push({ id: t.id, agent: t.agent, label: agentById(t.agent).label, status, detail, opIds }) }

  // an integration is checked before anything is planned for it
  for (const t of external) {
    const need = deps.capabilities?.integration?.detect(t.instruction)
    if (!need) { say(t, 'blocked', 'I could not tell which integration this needs, so nothing was planned for it.'); continue }
    const st = await deps.capabilities!.integration!.check(need)
    if (!st.connected) say(t, 'blocked', `${need.provider} is not connected (status: ${st.status}), so nothing was planned for it.`)
    else if (st.missingScopes.length) say(t, 'blocked', `${need.provider} is connected but lacks ${st.missingScopes.join(', ')}.`)
    else say(t, 'planned', `${need.provider} is connected with the permissions it needs.`)
  }

  // the model looked and found no objective in it ("make it better"): ask what is meant rather than invent changes
  if (routedEmpty && !tasks.length) return { delegated: false, strategy, revisions: 0, tasks, reports, ops: [], after: [], issues: [], decision, stats, clarify: 'I am not sure what you want me to change. Which module, field or automation do you mean, and what should it do?' }

  // a conversation needs no agents and no plan: one reply is the caller's job, nothing is proposed here (cost control)
  if (strategy === 'conversation') return { delegated: false, strategy, revisions: 0, tasks, reports, ops: [], after: [], issues: [], decision, stats }

  // one job, or a plain request: the single proposal step as it always was
  if (planTasks.length <= 1 && !after.length && !external.length) {
    if (planTasks.length === 1 && !held(deps, agentById(planTasks[0].agent))) throw new CoreError(403, 'forbidden', `You do not have permission to do this (${agentById(planTasks[0].agent).permissions.join(', ')}). Nothing was changed.`)
    const askWhole = (problems?: string[]) => counted.propose({ request, shape: deps.shape, promptShape: scopeShape(deps.shape, `${request} ${(deps.history ?? []).join(' ')}`).shape, history: deps.history, ...(problems?.length ? { scope: { agent: 'Genius', brief: 'Return the complete set of operations for the request.', allow: ROSTER.filter((a) => a.mode === 'plan').flatMap((a) => [...a.ops]), fix: problems } } : {}) })
    let ops: SchemaOp[]
    try { ops = await askWhole() } catch (e) {
      // a plan the checks refused is shown the reason and asked once more (the same rule every specialist gets)
      if (!(e instanceof Error)) throw e
      ops = await askWhole([e.message.replace(/ Nothing was changed\.$/, '')])
    }
    // A valid but empty array is not a successful mutation plan. Only for a
    // definite single planning objective, give the planner one bounded recovery
    // pass; if the desired state already exists or the target is ambiguous it
    // must still return []. All resulting operations go through the same checks.
    if(!ops.length && planTasks.length===1 && deps.changeRequested){
      ops=await askWhole(['The prior result was empty. Re-read the exact request and current workspace, resolve existing object and field IDs, and plan only the requested supported change. Return [] if it is already satisfied, ambiguous, or impossible without more information. Never invent an object or change.']).catch(()=>[] as SchemaOp[])
    }
    // one specialist, one answer: it is still judged against the request, and corrected once (bounded) when the model finds a requirement unmet
    let final = ops
    let revisions = 0
    let evaluation: Evaluation | undefined
    if (deps.semanticEvaluate && ops.length) {
      const allPlan = ROSTER.filter((a) => a.mode === 'plan').map((a) => a.id as string)
      const judge = async (xs: SchemaOp[]) => { const e: Evaluation = { passed: [], failed: [], missing: [], ok: true }; await foldSemantic(counted, request, xs, e, allPlan, () => planTasks[0]?.agent); return e }
      evaluation = await judge(ops)
      if (!evaluation.ok) {
        // each failed requirement goes to the specialist that owns it (any specialist the person may use), once
        const byOwner = new Map<AgentId, string[]>()
        for (const x of evaluation.failed) { const ag = x.agent ?? planTasks[0]?.agent; if (ag && held(deps, agentById(ag))) byOwner.set(ag, [...(byOwner.get(ag) ?? []), x.correction]) }
        const merged: SchemaOp[] = [...ops]
        const seen = new Set(ops.map((o) => o.id))
        for (const [agent, problems] of [...byOwner].slice(0, 3)) {
          const spec = agentById(agent)
          const extra = await counted.propose({ request: `${request}\n\nYour part of this request: ${planTasks.find((t) => t.agent === agent)?.instruction ?? request}`, shape: withOps(deps.shape, ops), promptShape: scopeShape(withOps(deps.shape, ops), request).shape, history: deps.history, scope: { agent: spec.label, brief: spec.brief, allow: spec.ops, fix: problems } }).catch(() => [] as SchemaOp[])
          for (const o of extra) { if (!seen.has(o.id) && !merged.some((m) => semanticKey(m) && semanticKey(m) === semanticKey(o))) { seen.add(o.id); merged.push(o) } }
        }
        if (merged.length > ops.length && !checkOps(merged, deps.shape).length) { final = merged; revisions = 1; evaluation = await judge(merged) }
      }
    }
    // deterministic requirement coverage, whether or not the semantic judge ran: one bounded repair asking only for what is uncovered
    const req = extractRequirements(request, deps.shape.modules)
    const issues: OpIssue[] = []
    if (isSchemaDesign(req)) {
      let coverage = requirementCoverage(req, final as never, deps.shape)
      if (!coverage.complete) {
        const fixed = await askWhole(coverageCorrections(coverage).map((c) => c.text)).catch(() => [] as SchemaOp[])
        const gapsOf = (c: typeof coverage) => c.counts.missing + c.counts.conflict
        // the repair may return the whole plan again or only what was missing: whichever covers more, and is consistent, is kept
        const options = [fixed, [...final.filter((o) => !fixed.some((f) => f.id === o.id)), ...fixed]].filter((xs) => xs.length && !checkOps(xs, deps.shape).length).map((xs) => ({ xs, c: requirementCoverage(req, xs as never, deps.shape) })).sort((a, b) => gapsOf(a.c) - gapsOf(b.c))
        if (options[0] && gapsOf(options[0].c) < gapsOf(coverage)) { final = options[0].xs; coverage = options[0].c; revisions++ }
      }
      evaluation = { ...(evaluation ?? { passed: [], failed: [], missing: [], ok: true }), coverage }
      const gaps = coverage.items.filter((x) => x.status === 'missing' || x.status === 'conflict')
      if (gaps.length) { evaluation.ok = false; issues.push({ code: 'plan_incomplete', message: `The plan does not yet cover ${gaps.length} requirement${gaps.length === 1 ? '' : 's'}: ${gaps.slice(0, 8).map((g) => `${g.text}${g.evidence ? ` (${g.evidence})` : ''}`).join('; ')}${gaps.length > 8 ? `; and ${gaps.length - 8} more` : ''}.` }) }
    }
    return { delegated: false, strategy, revisions, tasks, reports, ops: final, after, issues, decision, stats, ...(evaluation ? { evaluation } : {}) }
  }

  // The multi-agent part runs as a LangGraph state graph: the plan tasks are worked off one node-run at a time (one writer at a time on
  // the shared schema, in dependency order), the combined plan is checked, the owners of faulty operations repair it (bounded), and every
  // step is a checkpoint of shared state, so a run is inspectable and can be resumed with the same thread id.
  const input: CoreGraphInput = { request, deps: counted, stats, strategy, checkOps, planTasks, reports, say, repairRounds: opts.repairRounds ?? 1, checkpointer: opts.checkpointer, threadId: opts.threadId, workspaceId: opts.workspaceId, cleanupOnDone: opts.cleanupOnDone }
  let fin: Awaited<ReturnType<typeof runCoreGraph>>
  try {
    fin = await runCoreGraph(input)
  } catch (e) {
    // a checkpoint store that is down must never stop planning: the run continues in memory (and says so)
    if (!(e instanceof Error) || !/checkpoint store error|checkpoint config needs/.test(e.message)) throw e
    fin = await runCoreGraph({ ...input, checkpointer: undefined, threadId: undefined })
    fin.run.checkpointsUnavailable = true
  }
  return { delegated: true, strategy, revisions: fin.revisions, tasks, reports: fin.reports, ops: fin.ops, after, issues: fin.issues, run: fin.run, decision, evaluation: fin.evaluation, stats, ...(fin.threadId ? { threadId: fin.threadId } : {}) }
}


type SemanticVerdictLike = NonNullable<Awaited<ReturnType<NonNullable<CoreDeps['semanticEvaluate']>>>>
/**
 * The semantic half of the evaluator: asked only when the plan already passed the certain checks. Unmet requirements join the failed list
 * with the specialist that owns them (by the operations involved, else the one the model names), so the same bounded correction applies.
 */
async function foldSemantic(deps: CoreDeps, request: string, ops: SchemaOp[], evaluation: Evaluation, agents: string[], ownerByOps: (r: SemanticVerdictLike['requirements'][number]) => AgentId | undefined, byAgentOf: Record<string, SchemaOp[]> = {}): Promise<void> {
  if (!deps.semanticEvaluate) return
  const v = await deps.semanticEvaluate({ request, ops, modules: deps.shape.modules, agents, idle: evaluation.idle }).catch(() => undefined)
  if (!v) return
  evaluation.semantic = { requirements: v.requirements.map((r) => ({ text: r.text, satisfied: r.satisfied, evidence: r.evidence, problem: r.problem, severity: r.severity })), contradictions: v.contradictions, unexpected: v.unexpected }
  for (const r of v.requirements) {
    if (r.satisfied || r.severity === 'low') continue
    if (r.unsupported) { (evaluation.limitations ??= []).push(`${r.text}${r.problem ? `: ${r.problem}` : ''}`.slice(0, 300)); continue }
    const agent = ownerByOps(r) ?? (r.agent && agents.includes(r.agent) ? (r.agent as AgentId) : undefined)
    evaluation.failed.push({ id: `semantic_${evaluation.failed.length + 1}`, text: r.text, severity: r.severity, correction: `${r.problem ?? 'This requirement is not met.'} Requirement: ${r.text}`.slice(0, 600), ...(agent ? { agent } : {}) })
  }
  // operations nobody asked for are sent back to the specialist that proposed them, to be dropped
  for (const u of v.unexpected) {
    const owner = Object.entries(byAgentOf).find(([, xs]) => xs.some((o) => u.includes(o.id)))?.[0] as AgentId | undefined
    if (owner) evaluation.failed.push({ id: `unexpected_${evaluation.failed.length + 1}`, text: u.slice(0, 200), severity: 'medium', agent: owner, correction: `This was not asked for and should not be in your plan: ${u.slice(0, 300)}. Return only what the request needs.` })
  }
  evaluation.ok = !evaluation.failed.length
}

interface CoreGraphInput {
  request: string
  deps: CoreDeps
  stats: { proposals: number; routerCalls: number; parallelLayers: number; conflicts: string[] }
  strategy: Strategy
  checkOps: (ops: SchemaOp[], shape: WorkspaceShape) => OpIssue[]
  planTasks: CoreTask[]
  reports: TaskReport[]
  say: (t: CoreTask, status: TaskStatus, detail: string, opIds?: string[]) => void
  repairRounds: number
  checkpointer?: BaseCheckpointSaver
  threadId?: string
  workspaceId?: string
  cleanupOnDone?: boolean
}

/** serialisable graph state: plain records and arrays only, so any checkpointer can store it */
/**
 * Compact on purpose. The workspace schema is NOT in the state: it lives in the database and is passed in fresh on every start and resume
 * (`deps.shape`), and what earlier agents added to it is recomputed from `byAgent`. `meta` pins the run to the schema and request it was
 * started with, so a checkpoint is only resumed when it is still valid.
 */
export interface RunMeta { runId: string; schemaVersion: string; requestHash: string; workspaceId?: string; status: 'running' | 'done' }
const CoreState = Annotation.Root({
  meta: Annotation<RunMeta>(),
  queue: Annotation<string[]>(),
  byAgent: Annotation<Record<string, SchemaOp[]>>(),
  reports: Annotation<TaskReport[]>(),
  issues: Annotation<OpIssue[]>(),
  revisions: Annotation<number>(),
  evaluation: Annotation<Evaluation | undefined>(),
  trail: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
})
type CS = typeof CoreState.State

const DUPLICATE_NOTE = "its proposal duplicated another specialist's, which was kept"
/** what an operation is ABOUT, so two specialists proposing the same thing are noticed (null: nothing to compare) */
const semanticKey = (o: SchemaOp): string | null => {
  switch (o.op) {
    case 'module.create': return `module:${o.module.id}`
    case 'field.add': return `field:${o.moduleId}.${o.field.id}`
    case 'dataflow.create': return `flow:${o.flow.source.objectId}.${o.flow.source.fieldId}>${o.flow.target.objectId}.${o.flow.target.fieldId}`
    case 'workflow.create': return `workflow:${o.workflow.moduleId}:${o.workflow.name.toLowerCase()}`
    default: return null
  }
}

/** a small stable hash (cyrb53), enough to tell two schemas or two requests apart; not a security boundary */
export const stableHash = (s: string): string => {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677) }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16)
}
/** a store that can also hand out a lease on one thread, so two workers never run the same thread at once */
export interface LeaseStore { claim(thread: string, owner: string, ttlSeconds: number, workspaceId: string): Promise<boolean>; release(thread: string, owner: string): Promise<void> }
export const isLeaseStore = (c: unknown): c is LeaseStore => !!c && typeof (c as LeaseStore).claim === 'function' && typeof (c as LeaseStore).release === 'function'
export interface CoreRunInfo { resumed: boolean; stale?: 'schema_changed' | 'request_changed'; checkpointsUnavailable?: boolean }

async function runCoreGraph(i: CoreGraphInput): Promise<{ ops: SchemaOp[]; reports: TaskReport[]; issues: OpIssue[]; revisions: number; evaluation?: Evaluation; threadId?: string; run: CoreRunInfo }> {
  const { request, deps, planTasks } = i
  const taskOf = (id: string) => planTasks.find((t) => t.id === id)!
  const combine = (byAgent: Record<string, SchemaOp[]>) => planTasks.flatMap((t) => byAgent[t.agent] ?? [])
  const label = (t: CoreTask) => agentById(t.agent).label

  const delegate = async (t: CoreTask, virtual: WorkspaceShape, fix?: string[]) => {
    const spec = agentById(t.agent)
    const dropped: SchemaOp[] = []
    const scoped = scopeShape(virtual, `${request} ${(deps.history ?? []).join(' ')}`)
    const ask = (problems?: string[]) => deps.propose({
      request: `${request}\n\nYour part of this request: ${t.instruction}`,
      shape: virtual, promptShape: scoped.shape, history: deps.history,
      scope: { agent: spec.label, brief: spec.brief, allow: spec.ops, ...(problems?.length ? { fix: problems } : {}) },
      onDropped: (o) => dropped.push(o),
    })
    // handoff: core -> specialist, with cycle and depth checks
    // hierarchical work goes core -> manager -> specialist (depth 2); anything else core -> specialist
    return handoff(i.strategy === 'hierarchical' ? ['core', MANAGER_OF[t.agent]] : ['core'], t.agent, async () => {
      let ops: SchemaOp[]
      try {
        ops = await ask(fix)
      } catch (e) {
        // an agent whose answer was refused (unknown field, unusable plan) is shown the reason and asked once more
        ops = await ask([...(fix ?? []), (e instanceof Error ? e.message : 'the plan was not usable').replace(/ Nothing was changed\.$/, '')])
      }
      return { ops, dropped }
    })
  }
  const unique = (agent: AgentId, ops: SchemaOp[], seen: Set<string>) => ops.map((o) => {
    let id = o.id
    for (let n = 2; seen.has(id); n++) id = `${o.id}_${agent}${n > 2 ? n : ''}`
    seen.add(id)
    return id === o.id ? o : ({ ...o, id } as SchemaOp)
  })

  const graph = new StateGraph(CoreState)
    // One dependency layer per run of this node (the tasks at the front of the queue that wait for the same earlier tasks). Jobs in a layer
    // do not depend on each other, so they are asked at the same time (bounded); each sees the schema as the PREVIOUS layers left it. Their
    // answers are merged in specialist order, with duplicates between them detected and dropped. Layers themselves stay in order.
    .addNode('delegate', async (s: CS) => {
      const head = taskOf(s.queue[0])
      const sameLayer = (t: CoreTask) => t.dependsOn.length === head.dependsOn.length && t.dependsOn.every((d) => head.dependsOn.includes(d))
      const layer: CoreTask[] = []
      for (const id of s.queue) { const t = taskOf(id); if (!sameLayer(t)) break; layer.push(t) }
      const rest = s.queue.slice(layer.length)
      const reports = [...s.reports]
      const trail: string[] = []
      const note = (t: CoreTask, status: TaskStatus, detail: string, opIds: string[] = []) => reports.push({ id: t.id, agent: t.agent, label: agentById(t.agent).label, status, detail, opIds })
      const base = withOps(deps.shape, combine(s.byAgent))
      const runnable: CoreTask[] = []
      for (const t of layer) {
        const spec = agentById(t.agent)
        if (!held(deps, spec)) { note(t, 'denied', `You do not have permission for this part (${spec.permissions.join(', ')}), so ${spec.label} did not plan it.`); trail.push(`${t.agent}:denied`); continue }
        const blockedBy = t.dependsOn.map((d) => reports.find((r) => r.id === d)).find((r) => r && (r.status === 'denied' || r.status === 'blocked'))
        if (blockedBy) { note(t, 'blocked', `It builds on ${blockedBy.label}, which could not plan its part.`); trail.push(`${t.agent}:blocked`); continue }
        runnable.push(t)
      }
      if (runnable.length > 1) i.stats.parallelLayers++
      const answers = await runConcurrent(runnable.map((t) => ({ name: t.id, run: () => delegate(t, base) })), Math.max(1, deps.maxParallel ?? 3))
      const seen = new Set(Object.values(s.byAgent).flat().map((o) => o.id))
      const taken = new Map<string, string>() // semantic key of an operation already accepted from another specialist in this layer
      const byAgent = { ...s.byAgent }
      for (const t of runnable) {
        const spec = agentById(t.agent)
        const ans = answers.find((x) => x.name === t.id)
        if (!ans?.ok || !ans.value) { note(t, 'failed', `${spec.label} could not produce a usable plan for its part: ${ans?.error ? ans.error.replace(/ Nothing was changed\.$/, '') : 'error'}`); trail.push(`${t.agent}:failed`); continue }
        const kept: SchemaOp[] = []
        let duplicates = 0
        for (const o of ans.value.ops) {
          const key = semanticKey(o)
          const clash = key ? taken.get(key) : undefined
          if (clash) { i.stats.conflicts.push(`${spec.label} proposed ${o.id}, which ${clash} already proposed`); trail.push(`conflict:${o.id}`); duplicates++; continue }
          if (key) taken.set(key, spec.label)
          kept.push(o)
        }
        const ops = unique(t.agent, kept, seen)
        note(t, ops.length ? 'planned' : 'skipped', ops.length ? `${ops.length} operation${ops.length === 1 ? '' : 's'}${ans.value.dropped.length ? `; ${ans.value.dropped.length} outside its job left to other agents` : ''}` : duplicates ? DUPLICATE_NOTE : 'nothing to change for this part', ops.map((o) => o.id))
        byAgent[t.agent] = ops
        trail.push(`${i.strategy === 'hierarchical' ? `${MANAGER_OF[t.agent]}>` : ''}${t.agent}:${ops.length ? 'planned' : 'skipped'}`)
      }
      return { queue: rest, reports, byAgent, trail }
    })
    // the combined plan is checked as a whole
    .addNode('check', async (s: CS) => {
      const ops = combine(s.byAgent)
      const issues = i.checkOps(ops, deps.shape)
      const excused = new Set(s.reports.filter((r) => r.status === 'denied' || r.status === 'blocked' || r.status === 'failed' || r.detail === DUPLICATE_NOTE).map((r) => r.agent))
      const evaluation = evaluatePlan(planTasks, ops, issues, s.byAgent, !!deps.semanticEvaluate, excused)
      // requirement-level coverage, independent of the semantic judge (which may not run): counts, named modules and fields, exclusions
      const req = extractRequirements(request, deps.shape.modules)
      if (isSchemaDesign(req)) {
        const coverage = requirementCoverage(req, ops as never, deps.shape)
        evaluation.coverage = coverage
        const owner = (a: 'schema' | 'struct'): AgentId => (planTasks.some((t) => t.agent === a) ? a : planTasks.some((t) => t.agent === 'schema') ? 'schema' : a)
        for (const [n, c] of coverageCorrections(coverage).entries()) evaluation.failed.push({ id: `requirement_${n}`, text: c.text.slice(0, 200), severity: 'high', agent: owner(c.agent), correction: c.text })
        if (!coverage.complete) evaluation.ok = false
      }
      // semantic judgement only when the cheap, certain checks are clean and there is something to judge (one call per check, bounded by the repair rounds)
      if (evaluation.ok && (ops.length || evaluation.idle?.length)) await foldSemantic(deps, request, ops, evaluation, ROSTER.filter((a) => a.mode === 'plan').map((a) => a.id as string), (r) => r.opIds?.map((id) => planTasks.find((t) => (s.byAgent[t.agent] ?? []).some((o) => o.id === id))?.agent).find(Boolean) as AgentId | undefined, s.byAgent)
      return { issues, evaluation, trail: ['check'] }
    })
    // evaluator-optimizer: the agents that own faulty operations correct them, once per round
    .addNode('repair', async (s: CS) => {
      // the evaluator's corrections, grouped by the agent that owns each gap (a faulty operation, or a part of the request nothing covers)
      const owners = new Map<AgentId, string[]>()
      for (const x of s.evaluation?.failed ?? []) if (x.agent) owners.set(x.agent, [...(owners.get(x.agent) ?? []), x.correction])
      // a requirement may belong to a specialist the plan did not start with: it is added as a worker (dynamic worker creation), if the person may use it
      for (const agent of owners.keys()) if (!planTasks.some((t) => t.agent === agent)) {
        if (held(deps, agentById(agent))) planTasks.push({ id: `task_${agent}`, agent, instruction: request, dependsOn: [] })
        else owners.delete(agent)
      }
      const byAgent = { ...s.byAgent }
      const reports = s.reports.map((r) => ({ ...r }))
      const seen = new Set(Object.values(byAgent).flat().map((o) => o.id))
      for (const [agent, problems] of owners) {
        const t = planTasks.find((x) => x.agent === agent)!
        const virtual = withOps(deps.shape, planTasks.filter((x) => x.agent !== agent).flatMap((x) => byAgent[x.agent] ?? []))
        try {
          const r = await delegate(t, virtual, problems)
          for (const o of byAgent[agent] ?? []) seen.delete(o.id)
          // a correction must not duplicate what another specialist already has in the plan
          const others = new Map<string, string>()
          for (const x of planTasks) if (x.agent !== agent) for (const o of byAgent[x.agent] ?? []) { const k = semanticKey(o); if (k) others.set(k, agentById(x.agent).label) }
          const fresh = r.ops.filter((o) => { const k = semanticKey(o); const c = k ? others.get(k) : undefined; if (c) i.stats.conflicts.push(`${agentById(agent).label} proposed ${o.id} again, which ${c} already proposed`); return !c })
          byAgent[agent] = unique(agent, fresh, seen)
          const rep = reports.find((x) => x.id === t.id)
          if (rep) { rep.detail += ' (corrected once after the plan was checked)'; rep.opIds = byAgent[agent].map((o) => o.id) }
        } catch { /* the problems stay and are reported */ }
      }
      return { byAgent, reports, revisions: s.revisions + 1, trail: ['repair'] }
    })
    .addNode('finish', (s: CS) => {
      let issues = s.issues
      const reports = s.reports.map((r) => ({ ...r }))
      for (const x of issues) {
        const rep = reports.find((r) => x.opId && r.opIds.includes(x.opId))
        if (rep) { rep.status = 'failed'; rep.detail = x.message }
      }
      // a part nobody could plan is a hole in the plan: it is reported as a problem, not left out silently
      for (const r of reports) if (r.status === 'failed' && !issues.some((x) => x.message === r.detail)) issues = [...issues, { code: 'agent_failed', message: r.detail }]
      // a requirement still uncovered after the bounded repairs: the plan is incomplete and is never offered as complete
      const gaps = s.evaluation?.coverage?.items.filter((x) => x.status === 'missing' || x.status === 'conflict') ?? []
      if (gaps.length) issues = [...issues, { code: 'plan_incomplete', message: `The plan does not yet cover ${gaps.length} requirement${gaps.length === 1 ? '' : 's'}: ${gaps.slice(0, 8).map((g) => `${g.text}${g.evidence ? ` (${g.evidence})` : ''}`).join('; ')}${gaps.length > 8 ? `; and ${gaps.length - 8} more` : ''}.` }]
      return { reports, issues: issues.map((x) => ({ ...x, message: x.message.slice(0, 400) })), meta: { ...s.meta, status: 'done' as const }, trail: ['finish'] }
    })
    .addEdge(START, 'delegate')
    .addConditionalEdges('delegate', (s: CS) => (s.queue.length ? 'delegate' : 'check'), { delegate: 'delegate', check: 'check' })
    .addConditionalEdges('check', (s: CS) => {
      if (!s.evaluation || s.evaluation.ok || s.revisions >= i.repairRounds) return 'finish'
      return s.evaluation?.failed.some((x) => x.agent) ? 'repair' : 'finish'
    }, { repair: 'repair', finish: 'finish' })
    .addEdge('repair', 'check')
    .addEdge('finish', END)
    .compile({ checkpointer: i.checkpointer ?? new MemorySaver() })

  const threadId = i.threadId ?? `core:${Math.random().toString(36).slice(2, 10)}`
  const cfg = { configurable: { thread_id: threadId, ...(i.workspaceId ? { workspace_id: i.workspaceId } : {}) }, recursionLimit: planTasks.length * 2 + i.repairRounds * 3 + 10 }
  const meta: RunMeta = { runId: `run_${Math.random().toString(36).slice(2, 10)}`, schemaVersion: stableHash(JSON.stringify(deps.shape)), requestHash: stableHash(request), ...(i.workspaceId ? { workspaceId: i.workspaceId } : {}), status: 'running' }
  const fresh = { meta, queue: planTasks.map((t) => t.id), byAgent: {}, reports: i.reports, issues: [], revisions: 0 }
  const owner = meta.runId
  const lease = isLeaseStore(i.checkpointer) && i.threadId && i.workspaceId ? i.checkpointer : undefined
  if (lease && !(await lease.claim(threadId, owner, 120, i.workspaceId!))) throw new CoreError(409, 'run_in_progress', 'This request is already being planned by another worker. Try again in a moment. Nothing was changed.')
  const run: CoreRunInfo = { resumed: false }
  try {
    let out: CS
    // resume only a run that was interrupted (not finished) AND was started against this same request and this same schema
    const prior = i.checkpointer && i.threadId ? await graph.getState(cfg).catch(() => undefined) : undefined
    const pm = prior?.values?.meta as RunMeta | undefined
    if (pm && pm.status === 'running' && prior!.next.length) {
      if (pm.requestHash !== meta.requestHash) run.stale = 'request_changed'
      else if (pm.schemaVersion !== meta.schemaVersion) run.stale = 'schema_changed'
    }
    if (pm && pm.status === 'running' && prior!.next.length && !run.stale) {
      run.resumed = true
      out = (await graph.invoke(null, cfg)) as CS
    } else {
      out = (await graph.invoke(fresh, cfg)) as CS
    }
    if (i.cleanupOnDone && i.checkpointer?.deleteThread && i.threadId) await i.checkpointer.deleteThread(threadId).catch(() => undefined)
    void label
    return { ops: combine(out.byAgent), reports: out.reports, issues: out.issues, revisions: out.revisions, evaluation: out.evaluation, ...(i.threadId ? { threadId } : {}), run }
  } finally {
    if (lease) await lease.release(threadId, owner).catch(() => undefined)
  }
}


/** What an applied plan and the read agents' findings add up to. Built only from results that exist. */
export interface CoreFinding { agent: AgentId; label: string; text: string; ok: boolean }

export async function finishCore(after: CoreTask[], deps: Pick<CoreDeps, 'capabilities'> & { readBack?: () => Promise<{ ok: boolean; text: string }> }): Promise<CoreFinding[]> {
  // the read agents are independent and change nothing, so they run concurrently (results keep their order)
  const results = await runConcurrent<CoreFinding>(after.map((t) => ({ name: t.id, run: async (): Promise<CoreFinding> => {
    const spec = agentById(t.agent)
    try {
      if (t.agent === 'verification' && deps.readBack) {
        const rb = await deps.readBack()
        const more = deps.capabilities ? await deps.capabilities.read('verify', t.instruction) : ''
        return { agent: t.agent, label: spec.label, ok: rb.ok, text: [rb.text, typeof more === 'string' ? more : more.text].filter(Boolean).join('\n') }
      }
      if (!deps.capabilities || !spec.capability) return { agent: t.agent, label: spec.label, ok: false, text: 'This agent is not available here.' }
      const r: CapabilityReadResult = await deps.capabilities.read(spec.capability, t.instruction)
      return { agent: t.agent, label: spec.label, ok: true, text: typeof r === 'string' ? r : r.text }
    } catch (e) {
      return { agent: t.agent, label: spec.label, ok: false, text: `Could not run: ${e instanceof Error ? e.message : 'error'}` }
    }
  } })), 3)
  const out = results.map((r) => (r.ok ? r.value! : ({ agent: 'verification', label: r.name, ok: false, text: r.error ?? 'failed' } as CoreFinding)))
  return out
}

export interface Failure { op: SchemaOp; error: string }

/**
 * Self-repair of a run that did not finish. The agents that own the failed operations are shown what went wrong and propose
 * corrected operations. The result is ONLY a proposal: it has its own approval hash, and nothing in it runs until the person approves
 * it. Operations that already succeeded are not repeated (they would be no-ops anyway: every action is idempotent).
 */
export async function planRepair(request: string, failures: Failure[], deps: CoreDeps, checkOps: (ops: SchemaOp[], shape: WorkspaceShape) => OpIssue[]): Promise<{ ops: SchemaOp[]; issues: OpIssue[] }> {
  const agentOf = (op: SchemaOp): AgentSpec => ([...ROSTER_PLAN].find((a) => a.ops.includes(op.op)) ?? agentById('schema'))
  const groups = new Map<AgentId, Failure[]>()
  for (const f of failures) groups.set(agentOf(f.op).id, [...(groups.get(agentOf(f.op).id) ?? []), f])
  const out: SchemaOp[] = []
  let virtual = deps.shape
  for (const [id, fs] of groups) {
    const spec = agentById(id)
    const ops = await deps.propose({
      request: `${request}\n\nYour part: redo ${fs.map((f) => f.op.id).join(', ')}. They failed when they were applied.`,
      shape: virtual, promptShape: scopeShape(virtual, request).shape, history: deps.history,
      scope: { agent: spec.label, brief: spec.brief, allow: spec.ops, fix: fs.map((f) => `${f.op.id} (${f.op.op}): ${f.error}`) },
    })
    out.push(...ops)
    virtual = withOps(virtual, ops)
  }
  return { ops: out, issues: checkOps(out, deps.shape) }
}
import { ROSTER } from './roster'
const ROSTER_PLAN = ROSTER.filter((a) => a.mode === 'plan')
