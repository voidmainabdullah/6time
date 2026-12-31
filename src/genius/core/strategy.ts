import { classifyTurn } from '#/genius/intelligence/conversationGate'
import type { Strategy } from '#/genius/agent/patterns'
import { agentsForClause, clausesOf, isAfterTask, isPlanTask, type CoreTask } from './decompose'
import { agentById, ROSTER, type AgentId } from './roster'

/**
 * How Genius decides HOW to work on a request, before any agent is asked. The aim is the simplest thing that works (workflow before agent,
 * one agent before many, no model call that adds nothing):
 *   profileRequest  measures the request: how many jobs, domains, dependencies, how risky, how sure the plain reading is
 *   selectStrategy  picks conversation | single_agent | sequential | parallel | orchestrator_workers | hierarchical, as a fixed workflow or a dynamic agent
 *   routeAgents     for requests the plain reading cannot place with confidence, asks the model which specialists apply (against their real
 *                   contracts), and keeps only an answer the code can verify
 *   evaluatePlan    the evaluator of the evaluator-optimizer loop: structured, requirement by requirement
 */
export interface Profile {
  /** nothing to change or compute: answered in one reply, no agents */
  conversational: boolean
  turnKind: string
  /** jobs the request names (plan tasks) */
  planTasks: number
  readTasks: number
  /** distinct kinds of work involved */
  domains: number
  /** how many tasks wait for another's output */
  dependencies: number
  /** estimated operations: enumerated items plus one per job */
  operations: number
  risk: 'low' | 'medium' | 'high'
  /** read-only jobs that do not depend on each other */
  independentReads: number
  /** the plain reading placed every part of the request on a specialist */
  confidence: 'high' | 'low'
  mutating: boolean
}

/** a verb-like word at the start of a segment (English, Roman Urdu, Hinglish): used ONLY to notice that one sentence may hold several jobs, never to decide which */
const SEGMENT_VERB = /\b(create|add|show|find|check|fix|analy[sz]e|connect|configure|build|make|delete|remove|update|verify|test|report|sync|import|set ?up|link|map)\b|\b(karo|kardo|kr ?do|banao|bnao|bana ?do|dikhao|dhundo|dekho|kar ?do|laga ?do|jodo)\b/i
const SEGMENT_SPLIT = /\s*(?:,|;|\band\b|\baur\b|\bplus\b|\balso\b|\bthen\b|\bphir\b)\s+/i
/** does a clause seem to hold more jobs than the plain reading placed on specialists? (then the model is asked, once) */
export function holdsUnplacedJobs(clause: string, placed: number): boolean {
  const segments = clause.split(SEGMENT_SPLIT).filter((x) => SEGMENT_VERB.test(x))
  return segments.length >= 2 && placed < segments.length
}
const ITEM = /^\s*(?:[-*•]|\d+[.)])\s+\S/
const HIGH_RISK = /\b(delete|remove|drop|activate|turn on|enable|send|publish|migrate|import)\b|\b(hata|mita|delete kar|chalu kar|on kar)\b|(حذف|ہٹا|آن کر)/i

export function profileRequest(request: string, tasks: CoreTask[], opts: { hasModules?: boolean; discussOnly?: boolean; history?: string[]; /** the caller already decided this is a change (the graph routed it to planning, possibly after the model read it as an instruction the rule-based gate missed) */ changeRequested?: boolean } = {}): Profile {
  const turn = classifyTurn(request, { hasModules: opts.hasModules ?? true, discussOnly: opts.discussOnly, history: opts.history })
  const plan = tasks.filter(isPlanTask)
  const read = tasks.filter((t) => !isPlanTask(t))
  // read-only jobs (testing, verification, analytics, reports) all read the saved state and never each other's output: only planning jobs depend on one another
  const dependencies = plan.reduce((n, t) => n + t.dependsOn.length, 0)
  const items = request.split('\n').filter((l) => ITEM.test(l)).length
  const clauses = clausesOf(request)
  const unplaced = clauses.filter((c) => !agentsForClause(c).length).length
  // the conversation-first gate decides whether anything is to be changed: a word like "automation" in a question does not make it work
  const mutating = turn.mutating || !!opts.changeRequested
  const readsIndependent = read.length
  const conversational = !mutating && !opts.changeRequested && ['conversation', 'question', 'brainstorm', 'followup'].includes(turn.kind)
  // low confidence: it sounds like work but no specialist was placed, or most clauses name no job at all
  const multi = clauses.some((c) => holdsUnplacedJobs(c, agentsForClause(c).length))
  const confidence: Profile['confidence'] = (mutating && !plan.length) || (clauses.length > 1 && unplaced / clauses.length >= 0.5 && mutating) || (multi && (mutating || read.length > 0 || plan.length > 0)) ? 'low' : 'high'
  return {
    conversational, turnKind: turn.kind, planTasks: plan.length, readTasks: read.length,
    domains: new Set(tasks.map((t) => t.agent)).size,
    dependencies, operations: plan.length + items,
    risk: HIGH_RISK.test(request) ? 'high' : plan.length > 2 || items >= 6 ? 'medium' : 'low',
    independentReads: readsIndependent, confidence, mutating,
  }
}

export interface StrategyChoice { strategy: Strategy; mode: 'workflow' | 'agent' | 'hybrid'; reason: string }

/** the simplest strategy that fits the profile */
export function selectStrategy(p: Profile): StrategyChoice {
  if (p.conversational) return { strategy: 'conversation', mode: 'workflow', reason: 'nothing to change or compute: one reply, no agents' }
  if (!p.mutating && p.readTasks >= 2 && p.independentReads >= 2 && p.dependencies === 0) return { strategy: 'parallel', mode: 'workflow', reason: `${p.independentReads} read-only jobs that do not depend on each other` }
  if (!p.mutating && p.readTasks <= 1) return { strategy: 'single_agent', mode: 'workflow', reason: 'one read-only job' }
  if (p.confidence === 'low') return { strategy: p.operations > 6 ? 'orchestrator_workers' : 'single_agent', mode: 'agent', reason: 'the request could not be placed on specialists with confidence: the model routes it, the code verifies' }
  if (p.planTasks <= 1 && p.operations <= 3 && p.readTasks === 0) return { strategy: 'single_agent', mode: 'workflow', reason: 'one specialist job' }
  if (p.domains >= 4 && (p.risk !== 'low' || p.operations > 8)) return { strategy: 'hierarchical', mode: 'hybrid', reason: `${p.domains} kinds of work with ${p.risk} risk: managers over specialists` }
  if (p.operations > 12 || (p.operations > 8 && p.dependencies > 0)) return { strategy: 'orchestrator_workers', mode: 'hybrid', reason: `${p.operations} operations: the work is divided into batches` }
  if (p.dependencies === 0 && p.planTasks >= 2) return { strategy: 'parallel', mode: 'workflow', reason: 'independent jobs' }
  return { strategy: 'sequential', mode: 'workflow', reason: 'jobs build on each other: fixed order' }
}

// ---- semantic routing -------------------------------------------------------------------------------------------------------------

/** what each plan specialist can do, in terms of its contract (operations it may return, permissions it needs) */
/** the manager each specialist reports to when the work is organised as a hierarchy */
export const MANAGER_OF: Record<AgentId, string> = {
  schema: 'builder_manager', struct: 'builder_manager', data: 'builder_manager',
  dataflow: 'automation_manager', automation: 'automation_manager', integration: 'integration_manager',
  testing: 'qa_manager', verification: 'qa_manager', analytics: 'analytics_manager', reporting: 'analytics_manager',
}
export const specialistContracts = () => ROSTER.map((a) => ({ id: a.id, mode: a.mode, brief: a.brief, ops: [...a.ops], permissions: [...a.permissions] }))
export type RouteModel = (a: { request: string; specialists: ReturnType<typeof specialistContracts> }) => Promise<{ agent: string; instruction?: string }[]>

/**
 * The model's answer is a SUGGESTION: only specialists that exist, that the person may use, are kept, in roster order, each with the
 * part of the request it should do. Anything else is dropped. Returns undefined when nothing usable remains (the plain reading stands).
 */
export function verifyRoute(request: string, answer: { agent: string; instruction?: string }[], permissions: readonly string[], required:readonly CoreTask[]=[]): CoreTask[] | undefined {
  const known = new Set<string>(ROSTER.map((a) => a.id))
  const byAgent = new Map<AgentId, string>()
  for (const r of answer.slice(0, 12)) {
    if (!known.has(r.agent)) continue
    const spec = agentById(r.agent as AgentId)
    if (!spec.permissions.every((p) => permissions.includes(p))) continue
    const candidate = r.instruction?.trim()
    const part = candidate && request.includes(candidate) ? candidate : required.find(t=>t.agent===spec.id)?.instruction ?? request
    const prior=byAgent.get(spec.id)
    byAgent.set(spec.id,prior&&prior!==part?`${prior}\n${part}`:part)
  }
  if (!byAgent.size) return undefined
  // A low-confidence model may refine routing, but cannot silently omit deterministic requirements already found in a compound request.
  if(required.length>1)for(const task of required){
    if(!agentById(task.agent).permissions.every(p=>permissions.includes(p)))continue
    const proposed=byAgent.get(task.agent)
    if(!proposed)byAgent.set(task.agent,task.instruction)
    else if(!proposed.includes(task.instruction))byAgent.set(task.agent,`${task.instruction}\n${proposed}`)
  }
  const ordered = [...byAgent.keys()].sort((a, b) => agentById(a).rank - agentById(b).rank)
  const ranks = [...new Set(ordered.map((a) => agentById(a).rank))]
  return ordered.map((agent) => {
    const rank = agentById(agent).rank
    const before = ranks[ranks.indexOf(rank) - 1]
    return { id: `task_${agent}`, agent, instruction: byAgent.get(agent)!, dependsOn: before === undefined ? [] : ordered.filter((x) => agentById(x).rank === before).map((x) => `task_${x}`) }
  })
}

// ---- evaluator ---------------------------------------------------------------------------------------------------------------------

export interface Criterion { id: string; text: string }
export interface Evaluation {
  passed: Criterion[]
  failed: (Criterion & { severity: 'high' | 'medium' | 'low'; correction: string; agent?: AgentId })[]
  /** components the request asks for that no operation provides */
  missing: string[]
  ok: boolean
  /** specialists that returned nothing while a model is judging coverage: the model decides whether that is a gap */
  idle?: { agent: string; job: string }[]
  /** parts of the request this app cannot do at all: told to the person, never retried */
  limitations?: string[]
  /** deterministic requirement-by-requirement coverage of a design request (counts, named modules and fields, exclusions) */
  coverage?: import('#/genius/build/requirements').Coverage
  /** the model's judgement of whether the operations deliver what was asked (advice; present only when it ran) */
  semantic?: { requirements: { text: string; satisfied: boolean; evidence?: string; problem?: string; severity: string }[]; contradictions: string[]; unexpected: string[] }
}
interface EvalOp { id: string; op: string }

/**
 * Judges a combined plan against what was ASKED, not against what an agent says it did. Every job in the request must have produced
 * operations of its specialist's kind, and the plan must pass the structural checks. The corrections name the agent that owns each gap.
 */
export function evaluatePlan(tasks: CoreTask[], ops: EvalOp[], issues: { opId?: string; message: string }[], byAgent: Record<string, EvalOp[]>, /** when a model judges semantics, an idle specialist is a question for it (the workspace may already satisfy the job), not an automatic failure */ deferCoverage = false, /** specialists that were not asked or could not answer (no permission, blocked, failed): their gap is already reported, not asked again */ excused: ReadonlySet<string> = new Set()): Evaluation {
  const passed: Criterion[] = []
  const failed: Evaluation['failed'] = []
  const missing: string[] = []
  const idle: { agent: string; job: string }[] = []
  for (const t of tasks.filter(isPlanTask)) {
    if (excused.has(t.agent)) continue
    const spec = agentById(t.agent)
    const mine = (byAgent[t.agent] ?? []).filter((o) => spec.ops.includes(o.op))
    const c = { id: `covers_${t.agent}`, text: `${spec.label} provides ${spec.ops.join(' / ')} for: ${t.instruction.slice(0, 120)}` }
    if (mine.length) passed.push(c)
    else if (deferCoverage) { idle.push({ agent: t.agent, job: t.instruction }); missing.push(spec.ops.join(' / ')) }
    else {
      missing.push(spec.ops.join(' / '))
      failed.push({ ...c, severity: 'high', agent: t.agent, correction: `The request asks for this part but you returned no operations. Return the ${spec.ops.join(' / ')} operations that do: ${t.instruction.slice(0, 300)}` })
    }
  }
  const structural = { id: 'plan_is_consistent', text: 'every reference in the plan points at something that exists' }
  if (!issues.length) passed.push(structural)
  for (const i of issues) {
    const owner = tasks.find((t) => (byAgent[t.agent] ?? []).some((o) => o.id === i.opId))
    failed.push({ id: `issue_${i.opId ?? 'plan'}`, text: i.message.slice(0, 200), severity: 'high', correction: i.message.replace(/ Nothing was changed\.$/, ''), ...(owner ? { agent: owner.agent } : {}) })
  }
  void ops; void isAfterTask
  return { passed, failed, missing, ok: !failed.length, ...(idle.length ? { idle } : {}) }
}
