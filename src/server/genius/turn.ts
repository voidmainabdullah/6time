import { boundedHistoryText } from '#/genius/intelligence/promptPurifier'
import { isPlanRefusal } from '#/genius/intelligence/recovery'
import { naturalPlanRecovery, recoveryWriter } from './recoveryReply'
import { withoutPhantomApproval } from '#/genius/intelligence/claims'
import { nativeSchemaDirective } from '#/genius/intelligence/schemaIntent'
import { CrossAppContinuation,initialCrossApp,signCrossApp,checkCrossApp,acceptedCrossApp,followupState,chainComplete,completedContext } from './crossAppContinuation'
import { RecordProviderBinding } from './recordProviderBinding'
import { splitRecipientReply } from './recipientEnrichment'
import { SalesDefinition } from '#/genius/salesRule/definition'
import { understand, nextQuestion } from '#/genius/salesRule/intent'
import {mentionsIntegration} from '#/genius/integrations'
import { z } from 'zod'
import { effectOf, type Capability, type TurnEnvelope, type IntentGoal, type TurnEvent } from '#/genius/turn/contracts'
import { NewAgent, DEFAULT_LIMITS, principalIdOf, type Agent } from '#/genius/agents/contracts'
import { evaluateHealth } from '#/genius/agents/health'
import { MemoryAgents, RpcAgents, type AgentStore } from '#/genius/agents/store'
import { decide } from '#/genius/agents/supervisor'
import { DRAFT_TTL_MS, MAX_DRAFT_CHARS, MemoryDrafts, RpcDrafts, type DraftStore } from '#/genius/turn/drafts'
import { stepKey, MemoryIdempotency, RpcIdempotency, type IdempotencyStore } from '#/genius/turn/idempotency'
import { CapabilityRegistry } from '#/genius/turn/registry'
import { ExecutionManager, Permanent } from '#/genius/exec/manager'
import { JournaledCheckpointSaver, journalGraph } from '#/genius/exec/graphJournal'
import { verifyJournal } from '#/genius/exec/reducer'
import { readJournal, type ExecStore } from '#/genius/exec/store'
import type { ScheduleStore } from '#/genius/exec/schedule'
import { RpcIntake, type IntakeStore } from '#/genius/turn/intake'
import { runTurn, TurnError, type TurnDeps } from '#/genius/turn/runTurn'
import { tracerFromEnv } from '#/genius/observability/tracing'
import { toolByName } from '#/genius/tools/registry'
import { readServerEnv } from '#/genius/server/env'
import { listConnectors } from '#/lib/integrations'
import { adminClient } from '#/server/context'
import type { CrmCtx } from '#/server/crm/context'
import { missingForAi } from '#/server/env'
import { checkpointerFor, grantDeps, runtimeDeps } from '#/server/execution/wiring'
import { ApiError, setupRequired } from '#/server/http'
import { getConnection } from '#/server/integrations/store'
import { capabilityAgents, readOnlyRepo } from './capabilityAgents'
import { contextForPropose } from './contextual'
import { GeniusDataTools } from './dataTools'
import type { BaseCheckpointSaver } from '@langchain/langgraph'
import { Designs, quietly, type SavedDesign } from './designs'
import { DesignAbout, DesignState } from '#/genius/threads/designs'
import type { SchemaOp } from './schemaOps'
import { answerFromSets, captureSet, setLine, type SetAnswer } from './recordSets'
import type { RecordSet } from '#/genius/intelligence/recordSet'
import type { ToolResultLike } from '#/genius/present/contract'
import { MAX_CHANGES } from './assistant'
import { approvalStatus } from './approvalState'
import { GeniusExecuteBody, handleGeniusExecute } from './execute'
import { execManagerFor, execStoreFor, scheduleStoreFor } from './execs'
import { chatReplyCapability } from './chatLane'
import { generateBilled, generateStream } from './generate'
import { refineDraft } from './refine'
import { geminiIntentModel } from './intent'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { handleGeniusData, previewGeniusData } from './http'
import { PostgresLedger } from './ledger'
import { personalFacts } from './preferenceTurn'
import type { LedgerPort } from '#/genius/memory/memstrata'
import { memoryLabel, retrieveTurnMemory, type RetrieveInput, type TurnMemory } from '#/genius/turn/memory'
import { handleMcp, previewMcp } from './mcp'
import { geminiProposeModel, geminiRouteModel, proposeOps } from './propose'
import { SchemaOpsBody } from './schemaOps'
import { journalBehind, readOnce, type Behind } from './turnCost'
import { geminiSemanticEvaluate } from './semanticEval'
import { handleSpecialists } from './specialists'
import { TurnEnvelope as IntakeEnvelopeSchema } from '#/genius/turn/contracts'

/**
 * The domain binding of ADR-001: every legacy pipeline (Studio execution, CRM assistant, specialists, MCP) is wrapped here as a
 * capability. These are ADAPTERS: they call the existing handlers unchanged, so behaviour is preserved and parity is measurable.
 * runTurn (src/genius/turn/runTurn.ts) is the only caller; src/server/genius/turnEndpoint.ts (POST /api/genius/turn) is runTurn's only call site.
 */
const Hash = z.string().regex(/^[0-9a-f]{64}$/)
const Hist = z.array(z.string().max(6000)).max(10)

interface Snap { modules: { id: string; name: string; fields: { id: string; label: string; type: string }[] }[] }

/** everything a capability needs from the request, resolved once */
export interface BindingCtx { /** the saved conversation this turn belongs to */ chatThread?: string; /** tests: where pending approvals wait */ checkpointer?: BaseCheckpointSaver; /** the records earlier answers were about (the envelope's `focus`), and the ones this turn's own reads found */ focus?: RecordSet[]; found?: RecordSet; /** a text turn's journal is written behind its answer */ behind?: Behind; /** signs the changes crm.ask proposes; without it nothing can be proposed */ confirm?: ConfirmationAuthority; execs?: ExecStore; schedules?: ScheduleStore; intake?: IntakeStore; agents?: AgentStore; drafts?: DraftStore; ctx: CrmCtx; workspaceId: string; snapshot: Snap; /** the HTTP request: the streaming generate step reads the caller's bearer token from it */ request?: Request; /** the facts this turn already retrieved from memory (handleTurn): capabilities use these and do not query the ledger again */ memory?: string[] }

/** the turn's memory source: MemStrata in Postgres when the server holds the service key; otherwise off, with the reason */
export function memorySourceFor(ctx: CrmCtx): { ledger?: LedgerPort; disabledReason?: string } {
  if (!ctx.config.serviceRoleKey) return { disabledReason: 'SUPABASE_SERVICE_ROLE_KEY is not set on the server' }
  try { return { ledger: new PostgresLedger(adminClient(ctx.config) as never, ctx.repo) } } catch { return { disabledReason: 'memory client could not start' } }
}

export async function loadSnapshot(ctx: CrmCtx, workspaceId: string): Promise<Snap> {
  const snap = (await ctx.repo.snapshot(workspaceId)) as unknown as { modules?: Snap['modules'] }
  return { modules: snap.modules ?? [] }
}

/** the workspace permissions the DATABASE reports for this member; a non-member is refused before anything is admitted */
export async function principalFor(ctx: CrmCtx, workspaceId: string) {
  const ws = (await ctx.repo.listWorkspaces()).find((w) => w.id === workspaceId)
  if (!ws) throw new ApiError(404, 'workspace_not_found', 'That workspace does not exist or you are not a member.', { details: {} })
  return { kind: 'user' as const, id: ctx.userId, permissions: ws.permissions ?? [] }
}

/** a follow-up about records an earlier answer showed ("their emails", "the remaining total"), worked out by rules from the database as it is now */
const followUp = (b: BindingCtx, text: string): Promise<SetAnswer | null> => (b.focus?.length ? answerFromSets(new GeniusDataTools(b.ctx.repo, b.workspaceId), text, b.focus) : Promise.resolve(null))
/** remembers which records a model answer was about; never costs the person their answer */
const remember = async (b: BindingCtx, steps: readonly ToolResultLike[] | undefined) => {
  if (steps?.length) b.found = (await captureSet(new GeniusDataTools(b.ctx.repo, b.workspaceId), steps).catch(() => undefined)) ?? b.found
}

/** the graph's durable checkpointer, mirrored into the unified journal (the journal never blocks the graph) */
function journaledCheckpointer(config: CrmCtx['config'], behind?: Behind) {
  const inner = checkpointerFor(config)
  try { return new JournaledCheckpointSaver(inner, execStoreFor(config), behind) } catch { return inner }
}

export function lazyGrantDeps(e: Parameters<typeof grantDeps>[0]): ReturnType<typeof grantDeps> {
  try { return grantDeps(e) } catch (err) {
    if (!(err instanceof ApiError) || err.code !== 'setup_required') throw err
    const refuse = (): never => { throw err }
    const grants = new Proxy({} as ReturnType<typeof grantDeps>['grants'], { get: () => refuse() })
    return { grants, secret: '' }
  }
}

/** the chat lines the browser sends, as turns */
const asTurns = (history: string[]) => history.slice(-8).map((l) => { const m = /^(user|assistant)\s*:\s*([\s\S]*)$/i.exec(l); return { role: (m?.[1].toLowerCase() ?? 'user') as 'user' | 'assistant', content: boundedHistoryText(m?.[2] ?? l,4000) } })

function executeDeps(b: BindingCtx, threadId: string | undefined, discussOnly?: boolean): Parameters<typeof handleGeniusExecute>[0] {
  // an answer never changes anything; that Discuss Only is on is said only when the person switched it on
  const quiet = discussOnly ? { discussOnly: true } : { readOnly: true }
  const { ctx, workspaceId, snapshot } = b
  const env = readServerEnv()
  // Chat / read / plan turns never execute anything, so a missing EXECUTION_SIGNING_SECRET must not fail them (it used to 503 every turn).
  // Execution paths still refuse: the deferred deps throw the same setup error the moment an approval or run touches them.
  const { grants, secret } = lazyGrantDeps({ env, config: ctx.config })
  const modules = snapshot.modules
  const missing = missingForAi(ctx.config)
  const ledger = ctx.config.serviceRoleKey ? new PostgresLedger(adminClient(ctx.config) as never, ctx.repo) : undefined
  const taskId = threadId ?? 'task'
  const asSteps = (r: { steps?: { tool: string; args?: Record<string, unknown>; result?: unknown; status?: string; summary?: string }[] }) => (r.steps ?? []).map((s) => ({ tool: s.tool, args: s.args, result: s.result, status: s.status, summary: s.summary }))
  return {
    ledger, tracer: tracerFromEnv(env), execs: execManagerFor(ctx.config), atomicDefault: (env.GENIUS_ATOMIC_PLANS ?? '') === '1',
    repo: ctx.repo, userId: ctx.userId, grants, secret, hasModules: modules.length > 0, knownNames: modules.map((m) => m.name),
    answer: async (message, history) => {
      const r = (await handleGeniusData(ctx, { op: 'ask', workspaceId, message, ...(history?.length ? { history: asTurns(history) } : {}), ...quiet })) as { answer?: string; steps?: Parameters<typeof asSteps>[0]['steps'] }
      await remember(b, asSteps(r))
      return { text: String(r.answer ?? ''), steps: asSteps(r) }
    },
    converse: async (message, history) => {
      if (missing.length) return ''
      const r = (await handleGeniusData(ctx, { op: 'ask', workspaceId, message, history: asTurns(history), ...quiet })) as { answer?: string }
      return String(r.answer ?? '')
    },
    proposeScoped: (a) => {
      if (missing.length) throw setupRequired(missing)
      return contextForPropose({ request: a.request, shape: a.shape, history: a.history, agent: undefined }, b.memory ? { facts: b.memory, workspaceId, taskId } : { ledger, workspaceId, taskId }).then((c) => proposeOps({ ...a, request: c.request, history: c.history, model: geminiProposeModel(ctx.config.ai) }))
    },
    propose: async (message, history) => {
      if (missing.length) throw setupRequired(missing)
      return proposeOps({ request: message, history, shape: { modules: modules.map((m) => ({ id: m.id, name: m.name, fields: m.fields as never })) }, model: geminiProposeModel(ctx.config.ai) })
    },
    route: missing.length ? undefined : geminiRouteModel(ctx.config.ai),
    intent: missing.length ? undefined : geminiIntentModel(ctx.config.ai),
    semanticEvaluate: missing.length ? undefined : geminiSemanticEvaluate(ctx.config.ai),
    ...runtimeDeps({ env, config: ctx.config }),
    // reading and discussing need no stored graph: without the service key they answer, and only an approval says what is missing
    checkpointer: b.checkpointer ? b.checkpointer : ctx.config.serviceRoleKey ? journaledCheckpointer(ctx.config, b.behind) : undefined,
    capabilities: capabilityAgents({
      repo: ctx.repo, workspaceId,
      // the reporting/analysis agents use the data assistant over a repository that refuses every write
      answer: async (prompt) => {
        const r = (await handleGeniusData({ ...ctx, repo: readOnlyRepo(ctx.repo) }, { op: 'ask', workspaceId, message: prompt.slice(0, 4000), ...quiet })) as { answer?: string; steps?: Parameters<typeof asSteps>[0]['steps'] }
        await remember(b, asSteps(r))
        return { text: String(r.answer ?? ''), steps: asSteps(r) }
      },
      connectors: listConnectors().map((c) => ({ id: c.id, name: c.name, scopes: c.oauth?.scopes ?? [] })),
      connection: (provider) => getConnection(adminClient(ctx.config), ctx.userId, provider),
    }),
  }
}

type Out = Record<string, unknown>
const J = z.record(z.string(), z.unknown())

/** the run/status/cancel half of the old route: a run is only ever visible to the user it belongs to */
async function ownRun(b: BindingCtx, runId: string) {
  const { grants } = grantDeps({ env: readServerEnv(), config: b.ctx.config })
  const run = await grants.store.get(runId)
  if (!run || run.user_id !== b.ctx.userId) throw new ApiError(404, 'run_not_found', 'No such execution run.', { details: {} }) // never reveals other users' runs
  return { run, grants }
}

export function buildRegistry(b: BindingCtx): CapabilityRegistry {
  const { ctx, workspaceId } = b
  const r = new CapabilityRegistry()
  const None = z.object({}).strict()

  /** a graph thread's lifecycle (planned, awaiting approval, applied, failed...) goes into the unified journal; never blocks the answer */
  const journalLifecycle = async (out: Out): Promise<Out> => {
    const { lifecycle, threadId } = out
    if (typeof lifecycle !== 'string' || typeof threadId !== 'string') return out
    const note = async () => journalGraph(execStoreFor(ctx.config), { workspaceId, threadId: `${workspaceId}:${threadId}`, lifecycle, runId: typeof out.runId === 'string' ? out.runId : null })
    if (b.behind) b.behind.add(note)
    else await note().catch(() => undefined) // best effort
    return out
  }
  // ---- unfinished designs outlive their draft and their approval (designs.ts); keeping them never delays or fails the work --------
  const designs = () => new Designs(ctx.repo, workspaceId)
  const keep = async (run: (d: Designs) => Promise<unknown>) => { const go = () => quietly(() => run(designs())); if (b.behind) b.behind.add(go); else await go() }
  const keepPlan = (out: Out, request: string, more: { replaces?: readonly SchemaOp[]; objective?: string; design?: SavedDesign; threadId?: string } = {}) => {
    const { threadId, planHash, ops } = out as { threadId?: string; planHash?: string; ops?: SchemaOp[] }
    if (out.lifecycle !== 'awaiting_approval' || !threadId || !planHash || !ops?.length) return Promise.resolve()
    const { threadId: chat = b.chatThread, ...x } = more
    return keep((d) => d.keepPlan({ threadId, planHash, ops, request, expiresAt: (out.approval as { expiresAt?: string } | undefined)?.expiresAt, ...x }, chat ? { threadId: chat } : {}))
  }
  const emitIntent=(emit:(event:TurnEvent)=>void,text:string,discussOnly?:boolean)=>{
    const u=understand(text)
    const label=(kind:typeof u.tasks[number]['kind']):IntentGoal=>kind==='slack'?'message':kind
    const goals=u.tasks.filter(t=>t.effect!=='blocked'&&!(u.mode==='question'||u.mode==='simulation')||t.effect==='read').map(t=>label(t.kind))
    emit({t:'intent.understood',mode:u.mode,goals:goals.length?goals:['conversation']})
    if(u.tasks.length>1)for(const task of u.tasks)emit({t:'task.progress',taskId:task.id,label:label(task.kind),status:task.effect==='blocked'||(discussOnly||u.mode==='question'||u.mode==='simulation')&&task.effect==='write'?'blocked':'planned'})
    return u
  }
  const planLabel=(op:string):IntentGoal=>op.startsWith('dashboard.')?'dashboard':op.startsWith('records.')?'record':op.startsWith('workflow.')||op.startsWith('dataflow.')?'workflow':op.startsWith('formula.')?'calculate':'schema'
  // ---- studio.* : the Studio / Genius Core execution graph (service/run + server/genius/execute) --------------------------------
  const Propose = z.object({ request: z.string().trim().min(1).max(40000), history: Hist.optional(), writeOnly: z.boolean().optional(), discussOnly: z.boolean().optional(), fullAccess: z.boolean().optional(), threadId: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/).optional(), requirements: GeniusExecuteBody.shape.requirements, decideForMe: z.boolean().optional(), revise: GeniusExecuteBody.shape.revise }).strict()
  r.register<z.infer<typeof Propose>, Out>({
    id: 'studio.propose',
    description: 'Answer a message about the CRM design or data, or turn a request to build or change modules, fields, views, dashboards or workflows into a reviewable plan. It only plans: nothing changes until a person approves the exact plan hash.',
    input: Propose, textEntry: true, textSurfaces: ['studio', 'chat'], surfaces: ['studio', 'chat', 'automation', 'integration'], kinds: ['converse', 'read', 'schema_change', 'build', 'automate', 'compound'],
    effect: 'read', approval: 'none',
    fromText: (t) => ({ request: t.text, history: t.history, writeOnly: t.writeOnly, discussOnly: t.discussOnly, fullAccess: t.fullAccess }),
    run: async (tc, i) => {
      emitIntent(e=>tc.emit(e),i.request,i.discussOnly)
      const about = i.revise || i.requirements?.length || nativeSchemaDirective(i.request) ? null : await followUp(b, i.request)
      if (about) return { ok: true, route: 'read', lifecycle: 'applied', kind: 'read', actions: [], response: about.text, ...(about.set ? { recordSet: about.set } : {}) }
      const said = tc.context.history.length ? tc.context.history : i.history, line = setLine(b.focus ?? [])
      const body = GeniusExecuteBody.parse({ workspaceId, request: i.request, history: line ? [line, ...(said ?? []).slice(-9)] : said, writeOnly: i.writeOnly, discussOnly: i.discussOnly, fullAccess: i.fullAccess, threadId: i.threadId, requirements: i.requirements, revise: i.revise, decideForMe: i.decideForMe ?? (['automation', 'integration'].includes(tc.request.surface) || undefined) }) // nobody is there to answer questions on those surfaces: the choices are listed as assumptions
      let out:Out
      try { out=(await handleGeniusExecute(executeDeps(b,i.threadId,i.discussOnly),body)) as unknown as Out }
      catch(e){
        // Propose is read-only. The planner may refuse before it can produce a
        // real approval. On interactive surfaces that is a conversational
        // outcome; noninteractive callers still need the original machine error.
        if(!(e instanceof ApiError)||!isPlanRefusal(e.code,e.status)||!['studio','chat'].includes(tc.request.surface))throw e
        const reply=await naturalPlanRecovery({request:i.request,code:e.code,status:e.status,reason:e.message,revision:!!i.revise},missingForAi(ctx.config).length?undefined:recoveryWriter(ctx.config.ai))
        return {ok:true,route:'conversation',lifecycle:'needs_input',actions:[],...reply}
      }
      if(out.lifecycle!=='awaiting_approval'&&typeof out.response==='string')out.response=withoutPhantomApproval(out.response,false)
      await journalLifecycle(out)
      if (out.lifecycle === 'awaiting_approval') {
        const ops=Array.isArray(out.ops)?out.ops:[]
        for(const [idx,op] of ops.slice(0,32).entries())if(op&&typeof op==='object'&&typeof (op as {op?:unknown}).op==='string')tc.emit({t:'task.progress',taskId:`plan_step_${idx+1}`,label:planLabel((op as {op:string}).op),status:'planned'})
        tc.emit({ t: 'approval.required', planId: String(out.planHash ?? out.threadId ?? tc.request.turnId), effects: ['write'] })
      }
      await keepPlan(out, i.request, i.revise ? { replaces: i.revise.ops as SchemaOp[], objective: i.revise.request } : {})
      return out.route === 'read' && b.found ? { ...out, recordSet: b.found } : out
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.request]),
  })

  const Approve = z.object({ request: z.string().trim().min(1).max(40000), ops: SchemaOpsBody, planHash: Hash, atomic: z.boolean().optional() }).strict()
  r.register<z.infer<typeof Approve>, Out>({
    id: 'studio.approve',
    description: 'Apply the exact operations a person reviewed, identified by their plan hash. The server refuses anything that hashes differently, then runs and reads every change back.',
    input: Approve, surfaces: ['studio', 'chat'], kinds: ['schema_change'], effect: 'write', approval: 'planHash',
    run: async (_tc, i) => (await handleGeniusExecute(executeDeps(b, undefined), GeniusExecuteBody.parse({ workspaceId, request: i.request, ops: i.ops, planHash: i.planHash, approved: true, ...(i.atomic !== undefined ? { atomic: i.atomic } : {}) }))) as unknown as Out,
    idempotencyKey: (i) => i.planHash,
  })

  const Decide = z.object({ threadId: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/), planHash: Hash, decision: z.enum(['approve', 'reject', 'cancel', 'edit']), request: z.string().trim().min(1).max(40000).optional(), ops: SchemaOpsBody.optional(), atomic: z.boolean().optional() }).strict()
  r.register<z.infer<typeof Decide>, Out>({
    id: 'studio.decide',
    description: 'Record a person\'s decision (approve, reject, cancel or edit) on a plan that is waiting for approval, and resume the same durable graph thread.',
    input: Decide, surfaces: ['studio', 'chat'], kinds: ['schema_change'],
    effect: 'write', approval: (i) => (i.decision === 'approve' || i.decision === 'edit' ? 'planHash' : 'user'),
    run: async (_tc, i) => {
      const out = await journalLifecycle((await handleGeniusExecute(executeDeps(b, i.threadId), GeniusExecuteBody.parse({ workspaceId, request: i.request ?? 'approval decision', threadId: i.threadId, planHash: i.planHash, decision: i.decision, ...(i.ops ? { ops: i.ops } : {}), ...(i.atomic !== undefined ? { atomic: i.atomic } : {}) }))) as unknown as Out)
      const x = out as { lifecycle?: string; runId?: string; response?: string; planHash?: string; ops?: SchemaOp[]; report?: unknown; unverified?: boolean }
      const edited = i.decision === 'edit' && x.lifecycle === 'awaiting_approval'
      if (x.lifecycle) await keep((d) => d.keepOutcome({ threadId: i.threadId, planHash: x.planHash ?? i.planHash, lifecycle: x.lifecycle!, runId: x.runId, response: x.response, verified: x.lifecycle === 'applied' && !x.unverified, ...(edited && x.ops ? { ops: x.ops, newHash: x.planHash, instruction: i.request } : {}) }))
      return out
    },
    idempotencyKey: (i) => `${i.threadId}:${i.decision}:${i.planHash}`,
  })

  const PlanAt = z.object({ threadId: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/), planHash: Hash }).strict()
  r.register<z.infer<typeof PlanAt>, Out>({
    id: 'studio.approval',
    description: 'Read what became of a plan the signed-in person was asked to approve: still waiting, being applied, interrupted, applied, failed, cancelled, expired or replaced. It reads only.',
    input: PlanAt, surfaces: ['studio', 'chat'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async (_tc, i) => (await approvalStatus({ repo: ctx.repo, userId: ctx.userId, checkpointer: checkpointerFor(ctx.config) }, { workspaceId, ...i })) as unknown as Out,
    idempotencyKey: (i, req) => stepKey([req.turnId, i.threadId]),
  })

  const RunId = z.object({ runId: z.string().max(80) }).strict()
  r.register<z.infer<typeof RunId>, Out>({
    id: 'studio.status', description: 'Read the state and per-action status of an execution run that belongs to the signed-in person.',
    input: RunId, surfaces: ['studio', 'chat'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async (_tc, i) => { const { run } = await ownRun(b, i.runId); return { ok: true, run: { id: run.execution_id, state: run.state, lifecycle: run.lifecycle, provider: run.provider, actions: run.action_status } } },
    idempotencyKey: (i) => i.runId,
  })
  r.register<z.infer<typeof RunId>, Out>({
    id: 'studio.cancel', description: 'Cancel an execution run of the signed-in person: its approval is revoked first, so further actions are refused even if the runtime is slow to stop.',
    input: RunId, surfaces: ['studio', 'chat'], kinds: ['schema_change'], effect: 'write', approval: 'user',
    run: async (_tc, i) => {
      const { run, grants } = await ownRun(b, i.runId)
      const cancelled = await grants.store.cancel(i.runId)
      const provider = runtimeDeps({ env: readServerEnv(), config: ctx.config }).providers[run.provider]
      if (provider && run.provider_execution_id !== 'pending') await provider.cancel(run.provider_execution_id).catch(() => undefined)
      return { ok: true, run: cancelled } as unknown as Out
    },
    idempotencyKey: (i) => i.runId,
  })

  const Gen = J
  r.register<Out, Response>({
    id: 'studio.generate',
    description: 'Run one model step of Genius Studio (design, patch, plan, answer or route) and stream its result. It only drafts: credits are reserved first and released on failure, and nothing is applied until a person approves a plan.',
    input: Gen, surfaces: ['studio', 'chat'], kinds: ['converse', 'read', 'schema_change', 'build', 'automate', 'compound'], effect: 'read', approval: 'none',
    run: async (tc, i) => {
      if (!b.request) throw new ApiError(500, 'no_request', 'The generate step needs the HTTP request.', { details: {} })
      return generateStream(b.request, i, { turnId: tc.request.turnId })
    },
    idempotencyKey: (_i, req) => req.turnId,
  })

  // ---- chat.reply: the fast lane (chatLane.ts). No workspace, no tools, no database ---------------------------------------------
  r.register(chatReplyCapability(ctx))

  // ---- drafts: the design a person is refining lives on the server, scoped to the verified user ---------------------------------
  const drafts = () => b.drafts ?? draftsFor(ctx)
  const DraftId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
  const Save = z.object({ proposalId: DraftId, blueprint: z.unknown().refine((v) => v !== undefined && JSON.stringify(v).length <= MAX_DRAFT_CHARS, 'The draft is empty or too large.'), state: z.enum(['draft', 'validated']).default('draft'), expectedVersion: z.number().int().min(0).default(0), about: DesignAbout.optional() }).strict()
  r.register<z.infer<typeof Save>, Out>({
    id: 'studio.saveDraft',
    description: 'Store the design a person is refining on the server (versioned, expires after 30 minutes) so it can be refined there. It changes no CRM data; a stale version is refused instead of overwriting a newer draft.',
    input: Save, surfaces: ['studio', 'chat'], kinds: ['build', 'schema_change'], effect: 'write', approval: 'user',
    run: async (_tc, i) => {
      const put = await drafts().put(workspaceId, ctx.userId, i.proposalId, i.blueprint, i.state, i.expectedVersion)
      if (put.ok) await keep((d) => d.keepBlueprint(i.proposalId, i.blueprint, i.about))
      return { ...put, ttlMs: DRAFT_TTL_MS }
    },
    verify: async (_tc, i, out) => {
      if (out.ok === false) return { ok: true } // a refused stale write stored nothing: nothing to verify, the caller sees the current version
      const back = await drafts().get(workspaceId, ctx.userId, i.proposalId)
      return back && back.version === out.version ? { ok: true } : { ok: false, problem: 'The draft was not stored.' }
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.proposalId, i.expectedVersion]),
  })
  const DraftRef = z.object({ proposalId: DraftId }).strict()
  r.register<z.infer<typeof DraftRef>, Out>({
    id: 'studio.loadDraft', description: 'Read back the signed-in person\'s current draft design for a proposal, if it has not expired or been discarded.',
    input: DraftRef, surfaces: ['studio', 'chat'], kinds: ['build', 'schema_change', 'read'], effect: 'read', approval: 'none',
    run: async (_tc, i) => ({ ok: true, draft: await drafts().get(workspaceId, ctx.userId, i.proposalId) }),
    idempotencyKey: (i) => i.proposalId,
  })
  r.register<z.infer<typeof DraftRef>, Out>({
    id: 'studio.discardDraft', description: 'Discard the signed-in person\'s draft design for a proposal so it can no longer be refined or applied from the server.',
    input: DraftRef, surfaces: ['studio', 'chat'], kinds: ['build', 'schema_change'], effect: 'write', approval: 'user',
    run: async (_tc, i) => ({ ok: true, discarded: await drafts().discard(workspaceId, ctx.userId, i.proposalId) }),
    idempotencyKey: (i, req) => stepKey([req.turnId, i.proposalId]),
  })

  const Refine = z.object({ proposalId: DraftId, request: z.string().trim().min(1).max(40000), selections: z.array(z.unknown()).max(20).optional() }).strict()
  r.register<z.infer<typeof Refine>, Out>({
    id: 'studio.refine',
    description: 'Refine the design a person has open in the preview, on the server: it takes the stored draft, asks the model for a revised design, validates it with the six-stage validator, repairs it within a budget and keeps what passes. It only updates the draft; applying a design still needs approval.',
    input: Refine, surfaces: ['studio', 'chat'], kinds: ['build', 'schema_change'], effect: 'write', approval: 'user',
    run: async (tc, i) => {
      if (!b.request) throw new ApiError(500, 'no_request', 'Refine needs the HTTP request.', { details: {} })
      const draft = await drafts().get(workspaceId, ctx.userId, i.proposalId)
      // nothing stored (never synced, or expired): the caller re-sends the draft; the server never guesses a design
      if (!draft) return { ok: false, status: 'no_draft' }
      const res = await refineDraft({ workspaceId, userId: ctx.userId, request: i.request, draft: draft.blueprint, selections: i.selections, generate: (wire) => generateBilled(b.request!, wire) })
      if (res.status === 'valid') {
        const saved = await drafts().put(workspaceId, ctx.userId, i.proposalId, res.blueprint, 'validated', draft.version)
        await keep((d) => d.keepBlueprint(i.proposalId, res.blueprint, { instruction: i.request, questions: [] }))
        tc.emit({ t: 'step.verified', stepId: 'studio.refine', detail: { version: saved.version } })
        return { ok: true, ...res, draftVersion: saved.version, draftSaved: saved.ok }
      }
      if (res.status === 'question') await keep((d) => d.note(i.proposalId, { questions: (res.questions as { question?: string }[]).map((q) => String(q.question ?? '').slice(0, 600)).filter(Boolean).slice(0, 20) }))
      return { ok: res.status !== 'failed', ...res }
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.proposalId, i.request]),
  })

  // ---- saved designs: open again months later, checked against the workspace as it is, and only ever with a new approval ---------
  const DesignId = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) }).strict()
  const noDesigns = () => new ApiError(503, 'database_not_ready', 'Saved designs need a database update first (migration 1030). Nothing was changed.', { details: {} })
  const savedDesign = async (by: { id: string; revision?: number }) => {
    const d = await designs().find(by).catch((e: unknown) => { throw e instanceof ApiError && e.code === 'database_not_ready' ? noDesigns() : e })
    if (!d) throw new ApiError(404, 'design_not_found', 'There is no such saved design.', { details: {} })
    return d
  }
  /** what the approval of a saved plan is worth now. Its checkpoint is cleaned up after a while: then it is over, whatever it was */
  const approvalOfDesign = async (d: SavedDesign) => {
    if (d.kind !== 'plan' || !d.ref || !d.planHash) return { phase: 'none' as const }
    const s = await approvalStatus({ repo: ctx.repo, userId: ctx.userId, checkpointer: b.checkpointer ?? (ctx.config.serviceRoleKey ? checkpointerFor(ctx.config) : undefined) }, { workspaceId, threadId: d.ref, planHash: d.planHash })
    const last = DesignState.parse(d.state).executions.filter((e) => e.threadId === d.ref).at(-1)
    return { phase: s.phase === 'not_found' ? (last && last.lifecycle !== 'awaiting_approval' ? last.lifecycle : 'expired') : s.phase, response: s.response }
  }
  r.register<Record<string, never>, Out>({
    id: 'studio.designs', description: 'List the saved, unfinished CRM designs of the signed-in person in this workspace, newest first, with what was last carried out.',
    input: None as z.ZodType<Record<string, never>>, surfaces: ['studio', 'chat'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async () => { const rows = await designs().list(); return { ok: true, available: !!rows, designs: rows ?? [] } }, idempotencyKey: () => 'designs',
  })
  const OpenDesign = DesignId.extend({ revision: z.number().int().min(1).optional() }).strict()
  r.register<z.infer<typeof OpenDesign>, Out>({
    id: 'studio.openDesign', description: 'Open a saved design with its objective, requirements, open questions and revisions, compared with the workspace and the person\'s role as they are now. It reads only and never carries an approval with it.',
    input: OpenDesign, surfaces: ['studio', 'chat'], kinds: ['build', 'schema_change', 'read'], effect: 'read', approval: 'none',
    run: async (_tc, i) => {
      const d = await savedDesign(i)
      const [check, approval] = await Promise.all([designs().check(d), approvalOfDesign(d)])
      const { base: _b, ...design } = d
      return { ok: true, design: { ...design, state: DesignState.parse(d.state) }, check, approval, needsApproval: true }
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.id]),
  })
  const RenewDesign = DesignId.extend({ fullAccess: z.boolean().optional() }).strict()
  r.register<z.infer<typeof RenewDesign>, Out>({
    id: 'studio.renewDesign', description: 'Ask again for approval of a saved plan whose approval is over: it is checked against the workspace as it is and becomes a new plan with a new hash and expiry. Nothing is applied.',
    input: RenewDesign, surfaces: ['studio', 'chat'], kinds: ['schema_change', 'build'], effect: 'read', approval: 'none',
    run: async (tc, i) => {
      const d = await savedDesign(i)
      if (d.kind !== 'plan') throw new ApiError(422, 'not_a_plan', 'This design is opened in the preview; approval is asked when you apply it there.', { details: {} })
      const { phase } = await approvalOfDesign(d), state = DesignState.parse(d.state)
      if (phase === 'applied') throw new ApiError(409, 'already_applied', 'This plan was already applied. Nothing was changed again.', { details: {} })
      if (phase === 'awaiting_approval' || phase === 'applying' || phase === 'interrupted') throw new ApiError(409, 'approval_open', phase === 'awaiting_approval' ? 'This plan is still waiting for your approval in its chat.' : 'This plan is being applied, or was interrupted. Open its chat to see or continue it.', { details: { threadId: d.ref, planHash: d.planHash } })
      const check = await designs().check(d)
      if (check.missingPermissions.length) throw new ApiError(403, 'forbidden', 'Your role no longer allows the changes in this plan. Nothing was changed.', { details: { permissions: check.missingPermissions } })
      if (check.problems.length) throw new ApiError(422, 'plan_invalid', `The workspace changed, so this plan no longer fits: ${check.problems.slice(0, 4).join(' ')} Nothing was changed.`, { details: { ...check } })
      const request = state.objective || d.title || 'Saved plan'
      const out = (await handleGeniusExecute(executeDeps(b, undefined), GeniusExecuteBody.parse({ workspaceId, request, ops: d.content, fullAccess: i.fullAccess }))) as unknown as Out
      await journalLifecycle(out)
      if (out.lifecycle === 'awaiting_approval') tc.emit({ t: 'approval.required', planId: String(out.planHash ?? tc.request.turnId), effects: ['write'] })
      await keepPlan(out, request, { design: d, ...(d.threadId ? { threadId: d.threadId } : {}) })
      return { ...out, changes: check.changes }
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.id]),
  })
  r.register<z.infer<typeof DesignId>, Out>({
    id: 'studio.deleteDesign', description: 'Delete a saved design of the signed-in person with all its revisions. What was already built from it stays.',
    input: DesignId, surfaces: ['studio', 'chat'], kinds: ['build', 'schema_change'], effect: 'write', approval: 'user',
    run: async (_tc, i) => ({ ok: true, deleted: await designs().remove(i.id) }),
    idempotencyKey: (i, req) => stepKey([req.turnId, i.id]),
  })

  // ---- exec.* and schedule.* : the unified journal, pause/cancel/resume for any runtime, and durable schedules -------------------
  const execs = () => b.execs ?? execStoreFor(ctx.config)
  const ownExec = async (id: string) => {
    const x = await execs().get(id)
    if (!x || x.workspace_id !== workspaceId) throw new ApiError(404, 'execution_not_found', 'No such execution in this workspace.', { details: {} })
    return x
  }
  r.register<Record<string, never>, Out>({
    id: 'exec.list', description: 'List recent executions of every kind (turns, intake deliveries, agent runs, graph runs, schedule ticks, sagas) in this workspace, with their state, attempts and deadline.',
    input: None as z.ZodType<Record<string, never>>, surfaces: ['studio', 'chat'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async () => ({ ok: true, executions: await execs().list(workspaceId, 50) }), idempotencyKey: () => 'list',
  })
  const ExecRef = z.object({ executionId: z.string().min(1).max(64) }).strict()
  r.register<z.infer<typeof ExecRef>, Out>({
    id: 'exec.journal', description: 'Show one execution with its append-only journal, re-derive its state by replay, and report any disagreement between the journal and the stored state.',
    input: ExecRef, surfaces: ['studio', 'chat'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async (_tc, i) => { const x = await ownExec(i.executionId); const events = await readJournal(execs(), x.id); return { ok: true, execution: x, events, problems: verifyJournal(x, events) } },
    idempotencyKey: (i) => i.executionId,
  })
  const ExecControl = z.object({ executionId: z.string().min(1).max(64), action: z.enum(['pause', 'cancel', 'resume']) }).strict()
  r.register<z.infer<typeof ExecControl>, Out>({
    id: 'exec.control', description: 'Pause, cancel or resume any execution, whatever runtime it belongs to. A queued or paused one stops at once; a running one stops at its next checkpoint, and cancelling a saga rolls it back.',
    input: ExecControl, surfaces: ['studio', 'chat'], kinds: ['schema_change', 'automate'], effect: 'write', approval: 'user',
    run: async (_tc, i) => {
      const x = await ownExec(i.executionId)
      if (i.action === 'resume') {
        const moved = await new ExecutionManager({ store: execs() }).resume(x.id)
        if (!moved) throw new ApiError(409, 'invalid_transition', `A ${x.state} execution cannot be resumed.`, { details: {} })
        return { ok: true, state: 'queued' }
      }
      return { ok: true, state: await execs().request(x.id, i.action) }
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.executionId, i.action]),
  })
  const schedules = () => b.schedules ?? scheduleStoreFor(ctx.config)
  const NewSchedule = z.object({ id: z.string().regex(/^[a-z0-9_-]{3,40}$/), sourceId: z.string().regex(/^[a-z0-9_-]{3,40}$/), intervalSeconds: z.number().int().min(60).max(2_678_400), payload: z.unknown() }).strict()
  r.register<z.infer<typeof NewSchedule>, Out>({
    id: 'schedule.create', description: 'Create a durable schedule: a capability envelope that runs every N seconds as the system principal of an intake source you own (it can read and propose, never write). A missed period runs once, never as a burst.',
    input: NewSchedule, surfaces: ['studio', 'chat'], kinds: ['automate'], effect: 'write', approval: 'user',
    run: async (_tc, i) => {
      const env = IntakeEnvelopeSchema.safeParse(i.payload)
      if (!env.success || env.data.input.type !== 'capability' || env.data.workspaceId !== workspaceId || !['automation', 'integration'].includes(env.data.surface)) throw new ApiError(422, 'validation_failed', 'A schedule takes a capability envelope on the automation or integration surface, for this workspace.', { details: {} })
      const src = await (b.intake ?? intakeStoreFor(ctx)).source(i.sourceId)
      if (!src || src.workspace_id !== workspaceId || src.owner_user_id !== ctx.userId) throw new ApiError(403, 'forbidden', 'That intake source does not exist or is not yours in this workspace.', { details: {} })
      const s = await schedules().create({ id: i.id, workspaceId, sourceId: i.sourceId, intervalSeconds: i.intervalSeconds, payload: env.data })
      if (!s) throw new ApiError(409, 'schedule_exists', 'A schedule with that id already exists.', { details: {} })
      return { ok: true, schedule: s }
    },
    idempotencyKey: (i) => `schedule:${i.id}`,
  })
  r.register<Record<string, never>, Out>({
    id: 'schedule.list', description: 'List this workspace\'s schedules with their interval, next run and whether they are enabled.',
    input: None as z.ZodType<Record<string, never>>, surfaces: ['studio', 'chat'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async () => ({ ok: true, schedules: await schedules().list(workspaceId) }), idempotencyKey: () => 'list',
  })
  const Enable = z.object({ id: z.string().regex(/^[a-z0-9_-]{3,40}$/), enabled: z.boolean() }).strict()
  r.register<z.infer<typeof Enable>, Out>({
    id: 'schedule.enable', description: 'Turn one of this workspace\'s durable schedules on or off, so it fires or stops firing. Only a person can.',
    input: Enable, surfaces: ['studio', 'chat'], kinds: ['automate'], effect: 'write', approval: 'user',
    run: async (_tc, i) => {
      const own = (await schedules().list(workspaceId)).some((s) => s.id === i.id)
      if (!own || !(await schedules().enable(i.id, i.enabled))) throw new ApiError(404, 'schedule_not_found', 'No such schedule in this workspace.', { details: {} })
      return { ok: true, enabled: i.enabled }
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.id, i.enabled]),
  })

  // ---- agent.* : independent agent identities, inbox, health and lifecycle (people manage them; agents never write) ---------------
  const agents = () => b.agents ?? agentsFor(ctx)
  const mine = async (id: string): Promise<Agent> => {
    const a = await agents().get(id)
    if (!a || a.workspace_id !== workspaceId) throw new ApiError(404, 'agent_not_found', 'No such agent in this workspace.', { details: {} })
    return a
  }
  const AId = z.string().regex(/^[a-z0-9_-]{3,40}$/)
  r.register<z.infer<typeof NewAgent>, Out>({
    id: 'agent.create', description: 'Create an independent agent: its own identity, inbox, allow-list of capabilities and limits (turns per hour, concurrency, restarts). An agent can read and propose but never write.',
    input: NewAgent, surfaces: ['studio', 'chat'], kinds: ['schema_change', 'automate'], effect: 'write', approval: 'user',
    run: async (_tc, i) => {
      const unknown = i.allow.filter((c) => !r.get(c))
      if (unknown.length) throw new ApiError(422, 'unknown_capability', `Not a capability: ${unknown.join(', ')}.`, { details: {} })
      const a = await agents().create({ id: i.id, workspaceId, ownerUserId: ctx.userId, name: i.name, role: i.role, allow: i.allow, limits: { ...DEFAULT_LIMITS, ...i.limits } })
      if (!a) throw new ApiError(409, 'agent_exists', 'An agent with that id already exists.', { details: {} })
      return { ok: true, agent: a, principal: principalIdOf(a.id) }
    },
    idempotencyKey: (i) => `agent:${i.id}`,
  })
  r.register<Record<string, never>, Out>({
    id: 'agent.list', description: 'List this workspace\'s agents with their state, limits and last heartbeat.',
    input: None as z.ZodType<Record<string, never>>, surfaces: ['studio', 'chat'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async () => ({ ok: true, agents: await agents().list(workspaceId) }), idempotencyKey: () => 'list',
  })
  const Send = z.object({ agentId: AId, thread: z.string().max(80).default(''), kind: z.enum(['task', 'message']).default('task'), payload: z.unknown(), key: z.string().min(1).max(120) }).strict()
  r.register<z.infer<typeof Send>, Out>({
    id: 'agent.send', description: 'Put a task or message in an agent\'s inbox. The payload is a capability envelope the agent will run later as itself, limited to its allow-list. A repeated key never queues twice.',
    input: Send, surfaces: ['studio', 'chat'], kinds: ['automate', 'compound'], effect: 'write', approval: 'user',
    run: async (tc, i) => {
      const a = await mine(i.agentId)
      const env = IntakeEnvelopeSchema.safeParse(i.payload)
      if (!env.success) throw new ApiError(422, 'validation_failed', env.error.issues[0]?.message ?? 'Bad payload.', { details: {} })
      if (env.data.input.type !== 'capability') throw new ApiError(422, 'validation_failed', 'An agent takes a capability, not free text.', { details: {} })
      if (env.data.workspaceId !== workspaceId) throw new ApiError(403, 'forbidden', 'The payload addresses another workspace.', { details: {} })
      if (env.data.input.type === 'capability' && !a.allow.includes(env.data.input.capability)) throw new ApiError(403, 'forbidden', 'That agent may not use that capability.', { details: {} })
      return { ok: true, ...(await agents().send(a.id, { sender: `user:${tc.request.principal.id}`, thread: i.thread, kind: i.kind, payload: env.data, key: i.key })) }
    },
    idempotencyKey: (i) => `${i.agentId}:${i.key}`,
  })
  const AgentRef = z.object({ agentId: AId }).strict()
  r.register<z.infer<typeof AgentRef>, Out>({
    id: 'agent.status', description: 'Show one agent\'s health (heartbeat, backlog, failures), what the supervisor would do next, and its recent run history.',
    input: AgentRef, surfaces: ['studio', 'chat'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async (_tc, i) => {
      const a = await mine(i.agentId)
      const snap = (await agents().snapshots(workspaceId)).find((s) => s.agent.id === a.id)
      if (!snap) throw new ApiError(404, 'agent_not_found', 'No such agent in this workspace.', { details: {} })
      const now = Date.now()
      return { ok: true, agent: a, health: evaluateHealth(snap, now), next: decide(snap, now), counts: { queued: snap.queued, running: snap.running, runsLastHour: snap.runs_last_hour, failuresLastHour: snap.failures_last_hour, deadLetters: snap.dead_letters }, history: await agents().history(a.id, 10) }
    },
    idempotencyKey: (i) => i.agentId,
  })
  const Control = z.object({ agentId: AId, to: z.enum(['stopped', 'idle']) }).strict()
  r.register<z.infer<typeof Control>, Out>({
    id: 'agent.control', description: 'Stop an agent, or start it again (also releases one the supervisor quarantined). Only a person can do this.',
    input: Control, surfaces: ['studio', 'chat'], kinds: ['schema_change', 'automate'], effect: 'write', approval: 'user',
    run: async (_tc, i) => {
      const a = await mine(i.agentId)
      const moved = await agents().setState(a.id, a.state, i.to)
      if (!moved) throw new ApiError(409, 'invalid_transition', `An agent that is ${a.state} cannot go to ${i.to}.`, { details: {} })
      return { ok: true, from: a.state, to: i.to }
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.agentId, i.to]),
  })

  // ---- crm.* : the CRM data assistant (server/genius/assistant) ---------------------------------------------------------------
  const Ask = z.object({ message: z.string().trim().min(1).max(40000), history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) }).strict()).max(20).optional(), discussOnly: z.boolean().optional(), conversationId: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/).optional(), timezone: z.string().max(60).optional() }).strict()
  r.register<z.infer<typeof Ask>, Out>({
    id: 'crm.ask',
    description: 'Answer a question about the workspace records, or, when the message clearly asks for it, propose changes to records, an email or a meeting through the typed CRM tools. It never writes or sends: each proposal shows exactly what would happen and waits for the person to approve it.',
    // the router sends record, email and meeting instructions here from the studio and chat surfaces too; other text there stays with the planner
    input: Ask, textEntry: true, textSurfaces: ['crm'], surfaces: ['crm', 'studio', 'chat'], kinds: ['converse', 'read', 'schema_change', 'build', 'automate', 'compound'],
    effect: 'read', approval: 'none',
    fromText: (t) => ({ message: t.text, history: t.history.map((l) => { const m = /^(user|assistant)\s*:\s*([\s\S]*)$/i.exec(l); return { role: (m?.[1].toLowerCase() ?? 'user') as 'user' | 'assistant', content: boundedHistoryText(m?.[2] ?? l,4000) } }), discussOnly: t.discussOnly, timezone: t.timezone }),
    run: async (tc, i) => {
      const p = tc.request.principal
      // only a person can be asked to approve something: a system or agent principal may ask questions, never propose a change
      if (p.kind !== 'user' && !i.discussOnly) throw new TurnError(403, 'policy_denied', 'Only a person can ask for changes here. Nothing was changed.', tc.request.turnId)
      // Recurring HubSpot deal requests must never degrade into a series of one-time external actions.
      const recipientInput = splitRecipientReply(i.message)
      const sales=emitIntent(e=>tc.emit(e),recipientInput.original ?? recipientInput.clean,i.discussOnly)
      const exactRule = /^\s*(simulate\s+)?sales rule:\s*([\s\S]+)$/i.exec(i.message)
      if (exactRule) {
        if (p.kind !== 'user') throw new TurnError(403, 'policy_denied', 'Only a person can configure a recurring rule.', tc.request.turnId)
        let parsed: unknown
        try { parsed = JSON.parse(exactRule[2]) } catch { return { ok:false, answer:'The sales rule must contain valid structured JSON. Nothing changed.', steps:[] } }
        const d = SalesDefinition.safeParse(parsed)
        if (!d.success) return { ok:false, answer:'The sales rule is incomplete: '+d.error.issues.slice(0,4).map(x=>x.path.join('.')+' '+x.message).join('; '), steps:[] }
        const preview = await (await import('./salesRuleRuntime')).inspectSales(ctx, workspaceId, d.data, !!i.discussOnly || !!exactRule[1])
        if (i.discussOnly || exactRule[1]) return {ok:true, answer:'Read-only simulation. No action was sent. '+JSON.stringify(preview.items[0].changes), steps:[]}
        if (!b.confirm) throw new ApiError(503,'approval_unavailable','Signed confirmation is unavailable. Nothing changed.')
        const approval=await b.confirm.issue({principalId:p.id,workspaceId,capability:'crm.salesActivate',args:{definition:d.data},preview})
        tc.emit({t:'approval.required',planId:tc.request.turnId,effects:['write']})
        return {ok:true,answer:'Review the exact recurring rule, action bindings and expiry. It will poll only after approval and configuration.',steps:[],pending:true,approvals:[approval]}
      }
      if ((sales.mode==='recurring'||sales.mode==='simulation') && sales.provider.includes('hubspot') && /\b(deals?|leads?)\b/i.test(i.message) && sales.tasks.some(t=>t.kind!=='read'&&t.kind!=='other')) {
        const question=nextQuestion(sales,[])
        return {ok:true,answer:question??'This needs a recurring rule, not a one-time send. Confirm the exact HubSpot deal pipeline, threshold, currency, owner pool, connection, trigger and action bindings. No external action has been performed.',steps:[],pending:false,approvals:[]}
      }
      const propose: NonNullable<Parameters<typeof handleGeniusData>[2]>['propose'] = b.confirm && ((call, preview) => b.confirm!.issue({ principalId: p.id, workspaceId, capability: 'crm.tool', args: { call }, preview }))
      const proposePlan: NonNullable<Parameters<typeof handleGeniusData>[2]>['proposePlan'] = b.confirm && ((steps, preview) => b.confirm!.issue({ principalId: p.id, workspaceId, capability: 'crm.plan', args: { steps }, preview }))
      const proposeExternal:NonNullable<Parameters<typeof handleGeniusData>[2]>['proposeExternal']=b.confirm&&p.kind==='user'&&!i.discussOnly?async(server,tool,args)=>{
        const action={server,tool,arguments:args}
        const chain=initialCrossApp(recipientInput.original ?? recipientInput.clean)
        const input=chain?{...action,crossApp:await signCrossApp({principalId:p.id,workspaceId,confirm:b.confirm!},chain,action)}:action
        const check=await previewMcp(ctx,{op:'call',workspaceId,...action},chain?{requireReceipt:()=>true}:{})
        if(check.kind!=='approve')throw new TurnError(409,'plan_changed','Refresh the tool list before trying again.',tc.request.turnId)
        return b.confirm!.issue({principalId:p.id,workspaceId,capability:'mcp.call',args:input,preview:check.preview})
      }:undefined
      const about = mentionsIntegration(i.message) || recipientInput.encoded !== undefined?null:await followUp(b, i.message)
      if (about) return { ok: true, answer: about.text, steps: [], pending: false, approvals: [], ...(about.set ? { recordSet: about.set } : {}) }
      const line = setLine(b.focus ?? [])?.replace(/^assistant: /, '')
      const out = (await handleGeniusData(ctx, { op: 'ask', workspaceId, ...i, ...(line ? { history: [{ role: 'assistant' as const, content: line }, ...(i.history ?? []).slice(-11)] } : {}) }, { propose, proposePlan,proposeExternal,personal:p.kind==='user', ...(b.confirm && p.kind==='user' && !i.discussOnly ? { recipientScope: { confirm: b.confirm, threadId: tc.request.chat?.threadId ?? tc.request.threadId, turnId: tc.request.turnId } } : {}) })) as Out
      if (!(Array.isArray(out.approvals) && out.approvals.length)) { await remember(b, out.steps as ToolResultLike[]); if (b.found) out.recordSet = b.found }
      if (Array.isArray(out.approvals) && out.approvals.length) tc.emit({ t: 'approval.required', planId: tc.request.turnId, effects: ['write'] })
      return out
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.message]),
  })

  /** the server-signed confirmation from the preview; a client can only pass back what it was given (genius/turn/confirmation.ts) */
  const Confirmation = z.string().min(1).max(2000).optional()

  const SalesActivate=z.object({definition:SalesDefinition,confirmation:Confirmation}).strict()
  r.register<z.infer<typeof SalesActivate>,Out>({
    id:'crm.salesActivate',description:'Activate an explicitly inspected and user-approved recurring HubSpot sales rule with immutable bindings, limits and expiry.',
    input:SalesActivate,surfaces:['crm','studio','chat'],kinds:['automate','compound'],effect:'write',approval:'token',
    preview:async (_tc,i)=>({kind:'approve',preview:await (await import('./salesRuleRuntime')).inspectSales(ctx,workspaceId,i.definition)}),
    run:async (tc,i)=>(await import('./salesRuleRuntime')).activateSales(ctx,workspaceId,i.definition,!!tc.approved),
    idempotencyKey:(i,req)=>stepKey([req.turnId,i.definition]),
  })
  r.register<Record<string,never>,Out>({
    id:'crm.salesList',description:'List this workspace’s recurring sales rules, their current polling status and private daily reports without changing any record.',
    input:None as z.ZodType<Record<string,never>>,surfaces:['crm','studio','chat'],kinds:['read'],effect:'read',approval:'none',
    run:async()=>(await import('./salesRuleRuntime')).listSales(ctx,workspaceId),idempotencyKey:()=> 'sales-list',
  })
  const SalesStop=z.object({id:z.string().uuid(),status:z.enum(['paused','revoked'])}).strict()
  r.register<z.infer<typeof SalesStop>,Out>({
    id:'crm.salesStop',description:'Pause or revoke a recurring rule for this workspace; this control action does not call any outside app.',
    input:SalesStop,surfaces:['crm','studio','chat'],kinds:['automate'],effect:'write',approval:'user',
    run:async(_tc,i)=>(await import('./salesRuleRuntime')).stopSales(ctx,workspaceId,i.id,i.status),idempotencyKey:(i,req)=>stepKey([req.turnId,i.id,i.status]),
  })

  const Call = z.object({ name: z.string().max(60), arguments: z.union([z.string().max(20_000), J]) }).strict()
  const Tool = z.object({ call: Call, confirmation: Confirmation }).strict()
  const kindOfTool = (name: string) => (toolByName(name)?.kind === 'write' ? 'write' : 'read')
  r.register<z.infer<typeof Tool>, Out>({
    id: 'crm.tool',
    description: 'Run one typed CRM registry tool directly, without a model. Reads run at once; a write first returns what would change with a single-use confirmation, runs only when the person sends that back, and is verified by an independent read-back.',
    input: Tool, surfaces: ['crm', 'chat', 'integration', 'automation'], kinds: ['read', 'schema_change'],
    effect: (i) => (toolByName(i.call.name)?.external ? 'external' : kindOfTool(i.call.name)), approval: (i) => (kindOfTool(i.call.name) === 'write' ? 'token' : 'none'),
    preview: (_tc, i) => previewGeniusData(ctx, { op: 'tool', workspaceId, call: i.call }),
    run: async (tc, i) => (await handleGeniusData(ctx, { op: 'tool', workspaceId, call: i.call }, { approved: tc.approved })) as Out,
    idempotencyKey: (i, req) => stepKey([req.turnId, i.call]),
  })

  const Step = Call.extend({ id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/) }).strict()
  const Plan = z.object({ steps: z.array(Step).min(1).max(MAX_CHANGES).refine((s) => new Set(s.map((x) => x.id)).size === s.length, 'step ids must be unique'), confirmation: Confirmation }).strict()
  r.register<z.infer<typeof Plan>, Out>({
    id: 'crm.plan',
    description: 'Run a list of typed CRM tool calls in order, as a plan the person approved: the first call returns every change with one single-use confirmation, the second runs it. It stops at the first step that did not verifiably finish; the rest are reported as not run.',
    input: Plan, surfaces: ['crm', 'chat'], kinds: ['schema_change', 'compound'],
    effect: (i) => (i.steps.some((s) => kindOfTool(s.name) === 'write') ? 'write' : 'read'), approval: (i) => (i.steps.some((s) => kindOfTool(s.name) === 'write') ? 'token' : 'none'),
    preview: (_tc, i) => previewGeniusData(ctx, { op: 'plan', workspaceId, steps: i.steps }),
    run: async (tc, i) => (await handleGeniusData(ctx, { op: 'plan', workspaceId, steps: i.steps }, { approved: tc.approved })) as Out,
    verify: async (_tc, _i, out) => (out.verified === false && out.pending !== true ? { ok: false, problem: 'A change in the plan was not confirmed by reading it back.' } : { ok: true }),
    idempotencyKey: (i, req) => stepKey([req.turnId, i.steps]),
  })

  // ---- specialist.* and mcp.* : read specialists and the MCP client ----------------------------------------------------------
  const specialistAgents = (ws: string) => capabilityAgents({
    repo: ctx.repo, workspaceId: ws,
    answer: async (prompt) => {
      const x = (await handleGeniusData({ ...ctx, repo: readOnlyRepo(ctx.repo) }, { op: 'ask', workspaceId: ws, message: prompt.slice(0, 4000), readOnly: true })) as { answer?: string; steps?: { tool: string; args?: Record<string, unknown>; result?: unknown; status?: string; summary?: string }[] }
      return { text: String(x.answer ?? ''), steps: (x.steps ?? []).map((s) => ({ tool: s.tool, args: s.args, result: s.result, status: s.status, summary: s.summary })) }
    },
    connectors: listConnectors().map((c) => ({ id: c.id, name: c.name, scopes: c.oauth?.scopes ?? [] })),
    connection: (provider) => getConnection(adminClient(ctx.config), ctx.userId, provider),
  })
  r.register<Record<string, never>, Out>({
    id: 'specialist.list', description: 'List the read-only specialist agents (analytics, report, verify) the router may consult as tools.',
    input: None as z.ZodType<Record<string, never>>, surfaces: ['studio', 'chat', 'integration'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async () => handleSpecialists(ctx, { op: 'list', workspaceId }, specialistAgents),
    idempotencyKey: () => 'list',
  })
  const Run = z.object({ id: z.enum(['analytics', 'report', 'verify']), task: z.string().trim().min(1).max(2000), chain: z.array(z.string().max(30)).max(5).optional() }).strict()
  r.register<z.infer<typeof Run>, Out>({
    id: 'specialist.run', description: 'Run one read-only specialist (analytics, report or verify) over a repository that refuses every write, and return its answer.',
    input: Run, surfaces: ['studio', 'chat', 'integration'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async (_tc, i) => handleSpecialists(ctx, { op: 'run', workspaceId, ...i }, specialistAgents),
    idempotencyKey: (i, req) => stepKey([req.turnId, i.id, i.task]),
  })
  r.register<Record<string, never>, Out>({
    id: 'mcp.tools', description: 'List the tools of the MCP servers the deployment owner configured. A person can never point Genius at a server of their own.',
    input: None as z.ZodType<Record<string, never>>, surfaces: ['studio', 'chat', 'integration'], kinds: ['read'], effect: 'read', approval: 'none',
    run: async () => handleMcp(ctx, { op: 'tools', workspaceId }),
    idempotencyKey: () => 'tools',
  })
  const McpCall = z.object({ server: z.string().max(30), tool: z.string().max(200), arguments: J.default({}), confirmation: Confirmation, discussOnly: z.boolean().optional(), recordBinding: RecordProviderBinding.optional(), crossApp:CrossAppContinuation.optional() }).strict()
  r.register<z.infer<typeof McpCall>, Out>({
    id: 'mcp.call', description: 'Call one tool on a configured MCP server. A tool that is not marked read-only is an external write: blocked under Discuss Only, and run only after the person approved the exact inputs with a single-use confirmation.',
    input: McpCall, surfaces: ['studio', 'chat', 'integration'], kinds: ['read', 'compound'], effect: 'external', approval: 'token',
    preview: async (tc,i) => {
      const action={server:i.server,tool:i.tool,arguments:i.arguments}
      if(i.crossApp) {
        if(!b.confirm||tc.request.principal.kind!=='user'||i.recordBinding||i.discussOnly)throw new ApiError(403,'chain_not_allowed','Connected-app continuation is unavailable. Nothing was sent.')
        await checkCrossApp({principalId:tc.request.principal.id,workspaceId,confirm:b.confirm},i.crossApp,action)
      }
      return previewMcp(ctx,{op:'call',workspaceId,...action,discussOnly:i.discussOnly,recordBinding:i.recordBinding},i.crossApp?{requireReceipt:()=>true}:{})
    },
    run: async (tc,i) => {
      const action={server:i.server,tool:i.tool,arguments:i.arguments}
      const scope=b.confirm&&tc.request.principal.kind==='user'?{principalId:tc.request.principal.id,workspaceId,confirm:b.confirm}:undefined
      let state
      if(i.crossApp){
        if(!scope||!tc.approved||!tc.approvedId||i.recordBinding||i.discussOnly)throw new ApiError(403,'chain_not_allowed','Connected-app continuation requires its own approval. Nothing was sent.')
        state=await checkCrossApp(scope,i.crossApp,action,tc.approvedId)
      }
      const stepId=state?`intent_write_${state.completed.length+1}`:undefined
      if(stepId)tc.emit({t:'task.progress',taskId:stepId,label:'integration',status:'running'})
      const out=await handleMcp(ctx,{op:'call',workspaceId,...action,discussOnly:i.discussOnly,recordBinding:i.recordBinding},{approved:!!tc.approved,approvalId:tc.approvedId,approvedContract:tc.approved?.toolContract,...(state?{requireReceipt:(r:{text:string;isError:boolean})=>!!acceptedCrossApp(action,{ok:!r.isError,write:true,result:r.text})}:{})})
      if(!state||!scope)return out
      if(out.ok!==true||out.isError===true){if(stepId)tc.emit({t:'task.progress',taskId:stepId,label:'integration',status:'failed'});return out}
      const accepted=acceptedCrossApp(action,out)
      if(stepId)tc.emit({t:'task.progress',taskId:stepId,label:'integration',status:accepted?'done':'failed'})
      if(!accepted)return {...out,ok:false,isError:true,steps:[{id:'s1',status:'failed',unsure:true,error:'The provider did not return a confirmed submission identifier. Check the app before retrying; remaining steps were not prepared.'}]}
      const next=followupState(state,accepted)
      if(chainComplete(next)){
        const tasks=understand(next.original).tasks,lastWrite=tasks.reduce((last,t,i)=>t.effect==='write'?i:last,-1)
        if(tasks.slice(lastWrite+1).some(t=>t.effect==='read')){
          try{
            const follow=await handleGeniusData(ctx,{op:'ask',workspaceId,message:next.original,readOnly:true,history:[{role:'assistant',content:completedContext(next)+' The approved-write budget is exhausted. Perform only remaining requested read/verification/report steps; do not propose any more write.'}]},{personal:true,continuation:next})
            return {...out,next:{answer:`${next.completed.length} requested connected-app writes were accepted. ${typeof follow.answer==='string'?follow.answer:'No additional write was prepared.'}`,approvals:[]}}
          }catch{return {...out,next:{answer:'All requested write steps were accepted. The remaining read or report could not be verified; no further action was sent.',approvals:[]}}}
        }
        return {...out,next:{answer:`${next.completed.length} requested connected-app write steps were accepted. Review the results; no additional write was prepared.`,approvals:[]}}
      }
      try{
        const follow=await handleGeniusData(ctx,{op:'ask',workspaceId,message:next.original,history:[{role:'assistant',content:completedContext(next)}]},{personal:true,continuation:next,proposeExternal:async(server,tool,args)=>{
          const pending={server,tool,arguments:args}
          const crossApp=await signCrossApp(scope,next,pending)
          const p=await previewMcp(ctx,{op:'call',workspaceId,...pending},{requireReceipt:()=>true})
          if(p.kind!=='approve')throw new ApiError(409,'plan_changed','The next app operation is no longer available.')
          return scope.confirm.issue({principalId:scope.principalId,workspaceId,capability:'mcp.call',args:{...pending,crossApp},preview:p.preview})
        }})
        const approvals=Array.isArray(follow.approvals)?follow.approvals:[]
        const answer=typeof follow.answer==='string'?follow.answer:'Review any remaining action before approving.'
        return {...out,next:{answer:approvals.length?answer:'The accepted action is recorded. '+answer.replace(/Nothing was changed\.?/gi,'No additional action was sent.'),approvals}}
      }catch{
        return {...out,next:{answer:'The current app accepted its action. I could not safely prepare the remaining step. Check both app connections and ask for the remaining action only; nothing else was sent.',approvals:[]}}
      }
    },
    idempotencyKey: (i, req) => stepKey([req.turnId, i.server, i.tool, i.arguments, ...(i.recordBinding?[i.recordBinding]:[])]),
  })
  return r
}

/** durable when the server holds the service-role key; in-process otherwise (single instance, dev) */
export function idempotencyFor(ctx: CrmCtx): IdempotencyStore {
  return ctx.config.serviceRoleKey ? new RpcIdempotency(adminClient(ctx.config) as never) : sharedMemory
}
const sharedMemory = new MemoryIdempotency()
const sharedDrafts = new MemoryDrafts()
const sharedAgents = new MemoryAgents()
export const intakeStoreFor = (ctx: CrmCtx): IntakeStore => new RpcIntake(adminClient(ctx.config) as never)
export const agentsFor = (ctx: CrmCtx): AgentStore => (ctx.config.serviceRoleKey ? new RpcAgents(adminClient(ctx.config) as never) : sharedAgents)
export const draftsFor = (ctx: CrmCtx): DraftStore => (ctx.config.serviceRoleKey ? new RpcDrafts(adminClient(ctx.config) as never) : sharedDrafts)

/** the single server-side entry: authenticates nothing itself (the route did) but admits, routes, gates, runs and traces */
/** what a turn leaves in its execution so a retry can replay it and an interrupted one can resume: small, and never secrets */
interface TurnCheckpoint { envelope: unknown; userId: string; result?: unknown }
const MAX_STORED_RESULT = 100_000
/** a confirmation token is never written down: the envelope is stored without it, and a result that carries one is not stored (a retry previews again) */
const storable = (envelope: TurnEnvelope) => {
  const { traceparent: _t, ...stored } = envelope
  if (stored.input.type !== 'capability' || !('confirmation' in stored.input.args)) return stored
  const { confirmation: _c, ...args } = stored.input.args
  return { ...stored, input: { ...stored.input, args } }
}
const holdsToken = (out: unknown) => { const o = (out ?? {}) as { approval?: unknown; approvals?: unknown[] }; return !!o.approval || !!o.approvals?.length }

export async function handleTurn(ctx: CrmCtx, envelope: TurnEnvelope, o: Partial<Pick<TurnDeps, 'idempotency' | 'newId' | 'onEvent' | 'principal'>> & { request?: Request; execs?: ExecutionManager; /** resume an interrupted execution under its own ref */ ref?: string; /** a streamed text turn: its journal is written behind the answer, and the caller waits for it (turnCost.ts) */ behind?: Behind; /** the workspace hydration, as it happens (streamed turns show it) */ onStage?: (s: { stage: 'context'; status: 'running' | 'done' | 'failed'; detail?: string }) => void; /** tests: the memory source (default: memorySourceFor) */ memory?: Pick<RetrieveInput, 'ledger' | 'disabledReason' | 'timeoutMs'> } = {}) {
  // free text only reads and proposes: its steps share one reading of the workspace
  if (envelope.input.type === 'text') ctx = { ...ctx, repo: readOnce(ctx.repo) }
  o.onStage?.({ stage: 'context', status: 'running' })
  let principal: TurnDeps['principal']
  let snapshot: Snap
  let memory: Promise<TurnMemory> | undefined
  try {
    // membership first: nothing about the workspace, memory included, is read for someone who is not a member
    principal = o.principal ?? (await principalFor(ctx, envelope.workspaceId))
    const snap = loadSnapshot(ctx, envelope.workspaceId)
    // memory is read alongside the snapshot, for free-text turns only; it never throws and is bounded by its own timeout
    if (envelope.input.type === 'text') memory = retrieveTurnMemory({ ...(o.memory ?? memorySourceFor(ctx)), workspaceId: envelope.workspaceId, request: splitRecipientReply(envelope.input.text).clean, schema: snap, personal: () => personalFacts(ctx, envelope.workspaceId) })
    snapshot = await snap
  } catch (e) {
    o.onStage?.({ stage: 'context', status: 'failed' })
    throw e
  }
  const mem = memory ? await memory : undefined
  o.onStage?.({ stage: 'context', status: 'done', detail: `${snapshot.modules.length} module${snapshot.modules.length === 1 ? '' : 's'}${mem ? ` · ${memoryLabel(mem)}` : ''}`.slice(0, 200) })
  const idempotency = o.idempotency ?? idempotencyFor(ctx)
  const confirm = new ConfirmationAuthority({ secret: readServerEnv().EXECUTION_SIGNING_SECRET, store: idempotency })
  const registry = buildRegistry({ ctx, confirm, workspaceId: envelope.workspaceId, snapshot, request: o.request, behind: o.behind, ...(envelope.chat ? { chatThread: envelope.chat.threadId } : {}), ...(envelope.input.type === 'text' && envelope.input.focus?.length ? { focus: envelope.input.focus } : {}), ...(mem ? { memory: mem.facts } : {}) })
  const turnId = (o.newId ?? (() => crypto.randomUUID()))()
  const go = () => runTurn(envelope, { registry, principal, idempotency, confirm, tracer: tracerFromEnv(readServerEnv()), schema: snapshot, extraContext: mem?.sources, newId: () => turnId, onEvent: o.onEvent })
    .then((r) => { if (mem && mem.status !== 'ok') r.context.dropped.push(`memory:${mem.status}`); return r })
  // every turn is also an Execution: one lifecycle, one journal, a global deadline. The journal never blocks a turn: if it is down, the turn runs without it.
  let manager: ExecutionManager
  try { manager = o.execs ?? execManagerFor(ctx.config) } catch { return go() }
  if (o.behind) manager = new ExecutionManager({ store: journalBehind(manager.store, o.behind) })
  const ref0 = o.ref ?? (envelope.requestId ? `req:${envelope.workspaceId}:${principal.id}:${envelope.requestId}` : turnId)
  let attempt = 0
  for (;;) {
    const ref = attempt ? `${ref0}#${attempt}` : ref0
    let started = false
    let thrown: unknown
    let result: Awaited<ReturnType<typeof go>> | undefined
    try {
      const out = await manager.run({ workspaceId: envelope.workspaceId, kind: 'turn', ref, maxAttempts: o.ref || envelope.requestId ? 3 : 1 }, async (c) => {
        started = true
        const stored = storable(envelope)
        await c.checkpoint({ envelope: stored, userId: ctx.userId } satisfies TurnCheckpoint)
        await c.event('turn', { surface: envelope.surface, principal: principal.kind })
        // a turn that threw has an answer (the error): never retried by the manager; the caller gets the original error back
        try { result = await go() } catch (e) { thrown = e; throw new Permanent(e instanceof Error ? e.message : 'failed') }
        const json = JSON.stringify(result)
        if (json.length <= MAX_STORED_RESULT && !holdsToken(result.output)) await manager.store.checkpoint(c.id, { envelope: stored, userId: ctx.userId, result } satisfies TurnCheckpoint)
      })
      if (thrown) throw thrown
      if (out.state === 'timed_out') throw new TurnError(504, 'deadline_exceeded', 'This took too long and was stopped. Nothing further will run for it; try again.', turnId, true)
      if (result) return result
      if (out.replayed && out.state === 'succeeded') {
        // the same request, sent again after the connection dropped: hand back what that run produced instead of running (and billing) it twice
        const stored = ((await manager.store.get(out.id))?.checkpoint as TurnCheckpoint | null)?.result as Awaited<ReturnType<typeof go>> | undefined
        return stored ? { ...stored, replayed: true } : go()
      }
      if (out.replayed && envelope.requestId && attempt < 5) { attempt++; continue } // it ended badly last time: a fresh attempt under a new ref
      if (out.inProgress) throw new TurnError(409, 'turn_in_progress', 'This request is already being processed. It will be replayed when it finishes.', turnId, true)
      throw new TurnError(409, 'turn_not_run', `This turn could not run (${out.state}).`, turnId, true)
    } catch (e) {
      if (thrown || started || e instanceof TurnError) throw e
      return go() // the journal could not start: run the turn anyway
    }
  }
}

export { effectOf }
export type { Capability }
