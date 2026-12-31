import { z } from 'zod'
/** The structured decision the planner returns. The model proposes; these invariants decide what can proceed. */
const Step = z.object({ id: z.string().regex(/^[a-z0-9_]{1,40}$/), action: z.enum(['assign', 'task', 'slack', 'email', 'report', 'read']), tool: z.string().min(1).max(120), dependsOn: z.array(z.string()).max(10).default([]), retry: z.enum(['none', 'safe', 'reconcile_first']).default('reconcile_first') }).strict()
const Trigger = z.object({ source: z.enum(['webhook', 'polling', 'schedule']), object: z.string(), event: z.string(), verified: z.literal(true) }).strict()
export const Decision = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('answer'), evidenceRefs: z.array(z.string()).max(50) }).strict(),
  z.object({ kind: z.literal('inspect'), reads: z.array(z.string()).max(20), missingFacts: z.array(z.string()).max(20) }).strict(),
  z.object({ kind: z.literal('clarify'), question: z.string().min(3).max(400), options: z.array(z.string().max(120)).max(6) }).strict(),
  z.object({ kind: z.literal('propose'), scope: z.enum(['once', 'recurring', 'simulation']), trigger: Trigger.optional(), constraints: z.array(z.string()).max(30), steps: z.array(Step).min(1).max(12), requiredOutcomes: z.array(z.string()).max(12), unresolved: z.array(z.string()).max(12) }).strict(),
  z.object({ kind: z.literal('blocked'), reason: z.string().max(200), remedy: z.string().max(300) }).strict(),
])
export type Decision = z.infer<typeof Decision>
export type Verdict = { ok: true; canActivate: boolean } | { ok: false; error: string }

export function checkDecision(raw: unknown, allowedTools: ReadonlySet<string>): Verdict {
  const p = Decision.safeParse(raw)
  if (!p.success) return { ok: false, error: 'not a supported decision' }
  const d = p.data
  if (d.kind !== 'propose') return { ok: true, canActivate: false }
  const ids = new Set(d.steps.map((s) => s.id))
  if (ids.size !== d.steps.length) return { ok: false, error: 'duplicate step ids' }
  for (const s of d.steps) {
    if (!allowedTools.has(s.tool)) return { ok: false, error: `tool ${s.tool} is not an authorized binding` }
    for (const dep of s.dependsOn) if (!ids.has(dep)) return { ok: false, error: `step ${s.id} depends on a missing step` }
  }
  // cycle check
  const state = new Map<string, 1 | 2>()
  const byId = new Map(d.steps.map((s) => [s.id, s]))
  const visit = (id: string): boolean => { if (state.get(id) === 2) return false; if (state.get(id) === 1) return true; state.set(id, 1); const cyc = byId.get(id)!.dependsOn.some(visit); state.set(id, 2); return cyc }
  if (d.steps.some((s) => visit(s.id))) return { ok: false, error: 'the steps contain a cycle' }
  // nothing here authorizes a write: activation additionally needs a verified trigger, no open questions and a user approval
  const canActivate = d.scope === 'recurring' ? !!d.trigger && d.unresolved.length === 0 : false
  return { ok: true, canActivate }
}
