import type { ToolSpec } from '#/genius/agent/react'

/**
 * Reusable multi-agent patterns for the one Genius core (no second orchestrator). Each is a small, pure, server-side helper that
 * plugs into runReAct / the roster. Adapted from: vendor agent SDKs (handoffs, guardrails, agent-as-tool), workflow-selection guidance (workflow vs
 * agent selection, evaluator-optimizer), ADK (hierarchy), orchestration guidance (sequential / concurrent), LlamaIndex (orchestrator-as-tool),
 * PydanticAI (filtered and deferred toolsets) and MCP (tool descriptors). Nothing here executes a change: writes stay proposals.
 */

// ---- workflow vs agent selection ----
export type Strategy = 'answer' | 'conversation' | 'single_agent' | 'sequential' | 'parallel' | 'orchestrator_workers' | 'hierarchical'
export function chooseStrategy(i: { actionRequested: boolean; subtasks: number; dependent: boolean }): Strategy {
  if (!i.actionRequested) return 'answer'
  if (i.subtasks <= 1) return 'single_agent'
  if (i.dependent) return i.subtasks > 4 ? 'orchestrator_workers' : 'sequential'
  return 'parallel'
}

// ---- Agent SDK guardrails + Discuss Only ----
export interface GuardCtx { discussOnly: boolean; permissions: readonly string[] }
export interface Guardrail { name: string; check: (tool: { name: string; readOnly: boolean; permission?: string }, ctx: GuardCtx) => string | null }
export const DEFAULT_GUARDRAILS: Guardrail[] = [
  { name: 'discuss-only', check: (t, c) => (c.discussOnly && !t.readOnly ? 'Discuss Only is on: changes and external actions are blocked' : null) },
  { name: 'permission', check: (t, c) => (t.permission && !c.permissions.includes(t.permission) ? `missing permission ${t.permission}` : null) },
]
export function runGuardrails(tool: { name: string; readOnly: boolean; permission?: string }, ctx: GuardCtx, rails = DEFAULT_GUARDRAILS): { ok: true } | { ok: false; guardrail: string; reason: string } {
  for (const g of rails) { const r = g.check(tool, ctx); if (r) return { ok: false, guardrail: g.name, reason: r } }
  return { ok: true }
}

// ---- PydanticAI: filtered + deferred toolsets ----
export interface CatalogTool extends ToolSpec { permission?: string; tags?: readonly string[] }
export function filterToolset(tools: readonly CatalogTool[], ctx: GuardCtx & { allow?: readonly string[] }): CatalogTool[] {
  return tools.filter((t) => (!ctx.allow || ctx.allow.includes(t.name)) && runGuardrails({ name: t.name, readOnly: t.readOnly, permission: t.permission }, ctx).ok)
}
/** Deferred discovery: the model sees only names + one-line summaries, and asks for full schemas of the few it needs. */
export const toolSummaries = (tools: readonly CatalogTool[]) => tools.map((t) => ({ name: t.name, summary: t.description.split('. ')[0].slice(0, 120) }))
export function searchTools(tools: readonly CatalogTool[], query: string, limit = 5): CatalogTool[] {
  const q = query.toLowerCase().split(/\W+/).filter(Boolean)
  return tools
    .map((t) => ({ t, s: q.reduce((n, w) => n + (`${t.name} ${t.description} ${(t.tags ?? []).join(' ')}`.toLowerCase().includes(w) ? 1 : 0), 0) }))
    .filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.t)
}

// ---- Handoffs / hierarchy (agent SDKs): bounded depth, no cycles ----
export class DelegationError extends Error {}
export function checkHandoff(chain: readonly string[], to: string, maxDepth = 3): void {
  if (chain.includes(to)) throw new DelegationError(`circular delegation: ${[...chain, to].join(' -> ')}`)
  if (chain.length >= maxDepth) throw new DelegationError(`delegation depth limit ${maxDepth} reached`)
}
export async function handoff<T>(chain: readonly string[], to: string, run: (chain: string[]) => Promise<T>, maxDepth = 3): Promise<T> {
  checkHandoff(chain, to, maxDepth)
  return run([...chain, to])
}
/** Agent-as-tool (LlamaIndex style): expose a specialist as a read-only tool the manager calls and keeps control of. */
export const agentAsTool = (spec: Pick<ToolSpec, 'name' | 'description' | 'schema'>, run: (a: any) => Promise<unknown>): ToolSpec => ({ ...spec, readOnly: true, run })

// ---- sequential and concurrent orchestration ----
export async function runSequential<I>(input: I, stages: readonly { name: string; run: (x: any) => Promise<unknown> }[]): Promise<{ ok: boolean; outputs: Record<string, unknown>; failedAt?: string; error?: string }> {
  const outputs: Record<string, unknown> = {}
  let prev: unknown = input
  for (const s of stages) {
    try { prev = await s.run(prev); outputs[s.name] = prev } catch (e) { return { ok: false, outputs, failedAt: s.name, error: e instanceof Error ? e.message : String(e) } }
  }
  return { ok: true, outputs }
}
export async function runConcurrent<T>(jobs: readonly { name: string; run: () => Promise<T> }[], limit = 3, signal?: AbortSignal) {
  const results: { name: string; ok: boolean; value?: T; error?: string }[] = new Array(jobs.length)
  let next = 0
  const worker = async () => {
    while (next < jobs.length && !signal?.aborted) {
      const i = next++
      try { results[i] = { name: jobs[i].name, ok: true, value: await jobs[i].run() } } catch (e) { results[i] = { name: jobs[i].name, ok: false, error: e instanceof Error ? e.message : String(e) } }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker))
  return results.filter(Boolean)
}

// ---- workflow vs agent selection ----
export interface Verdict { pass: boolean; issues: { severity: 'low' | 'medium' | 'high'; message: string }[] }
export async function evaluateAndOptimize<T>(o: { produce: (feedback?: Verdict) => Promise<T>; evaluate: (x: T) => Promise<Verdict>; maxRevisions?: number }) {
  const max = o.maxRevisions ?? 2
  let verdict: Verdict | undefined
  let out = await o.produce()
  for (let rev = 0; rev <= max; rev++) {
    verdict = await o.evaluate(out)
    if (verdict.pass) return { status: 'passed' as const, output: out, verdict, revisions: rev }
    if (rev === max) break
    out = await o.produce(verdict)
  }
  return { status: 'failed' as const, output: out, verdict: verdict!, revisions: max }
}

// ---- MCP: descriptors in, our permission model on top ----
export interface McpToolDescriptor { name: string; version?: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean } }
/** External MCP tools are untrusted: mutating unless the server says read-only, always behind guardrails, never auto-run as writes. */
export function mcpToCatalog(server: string, tools: readonly McpToolDescriptor[], call: (tool: string, args: unknown) => Promise<unknown>, schemaFor: (t: McpToolDescriptor) => ToolSpec['schema']): CatalogTool[] {
  return tools.map((t) => ({ name: `mcp.${server}.${t.name}`, description: t.description ?? t.name, schema: schemaFor(t), readOnly: t.annotations?.readOnlyHint === true, permission: `mcp.${server}`, tags: ['mcp', server], run: (a: unknown) => call(t.name, a) }))
}

// ---- prompt chaining: ordered stages, each output validated before the next stage may use it ----
export interface ChainStage<I = any, O = any> {
  name: string
  run: (input: I, trail: ChainTrail[]) => Promise<O> | O
  /** problems with this stage's output; an empty list lets the next stage run */
  validate?: (output: O, input: I) => string[]
  /** extra attempts when the output does not validate (default 0: fail at once) */
  retries?: number
}
export interface ChainTrail { stage: string; attempts: number; ok: boolean; problems: string[]; ms: number }
export async function runChain(input: unknown, stages: readonly ChainStage[]): Promise<{ ok: boolean; output: unknown; trail: ChainTrail[]; failedAt?: string }> {
  const trail: ChainTrail[] = []
  let cur = input
  for (const st of stages) {
    const t0 = Date.now()
    let problems: string[] = []
    let out: unknown
    let attempts = 0
    for (; attempts <= (st.retries ?? 0); attempts++) {
      try { out = await st.run(cur, trail); problems = st.validate ? st.validate(out, cur) : [] } catch (e) { problems = [e instanceof Error ? e.message : String(e)] }
      if (!problems.length) { attempts++; break }
    }
    trail.push({ stage: st.name, attempts, ok: !problems.length, problems, ms: Date.now() - t0 })
    if (problems.length) return { ok: false, output: cur, trail, failedAt: st.name }
    cur = out
  }
  return { ok: true, output: cur, trail }
}
