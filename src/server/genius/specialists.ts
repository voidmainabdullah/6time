import { z } from 'zod'
import type { CapabilityAgents, ReadCapability } from '#/genius/plan/capabilities'
import { RateLimiter } from '#/genius/ai/cache'
import type { CrmCtx } from '#/server/crm/context'
import { ApiError } from '#/server/http'

/**
 * The read specialists as server-side tools for the router's ReAct loop (agent-as-tool). They are the same read-only capability
 * agents Genius Core already uses after a plan is applied; here the browser router can consult them while it decides.
 * Read only: the agents run over a repository that refuses every write, and the caller needs records.read.
 */
export const SPECIALISTS = [
  { id: 'analytics', capability: 'analytics' as ReadCapability, description: 'Computes figures from the workspace data (totals, counts, breakdowns).' },
  { id: 'report', capability: 'report' as ReadCapability, description: 'Writes a short report from the workspace data.' },
  { id: 'verify', capability: 'verify' as ReadCapability, description: 'Checks the data flows against the current schema and recent runs.' },
] as const
export type SpecialistId = (typeof SPECIALISTS)[number]['id']

export const SpecialistBody = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list'), workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) }).strict(),
  z.object({ op: z.literal('run'), workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), id: z.enum(['analytics', 'report', 'verify']), task: z.string().trim().min(1).max(2000), chain: z.array(z.string().max(30)).max(5).optional() }).strict(),
])
export type SpecialistBody = z.infer<typeof SpecialistBody>

const limiter = new RateLimiter(20, 60_000)

export async function handleSpecialists(ctx: CrmCtx, body: SpecialistBody, agents: (workspaceId: string) => CapabilityAgents): Promise<Record<string, unknown>> {
  if (!limiter.take(ctx.userId, `genius-specialist:${body.op}`)) throw new ApiError(429, 'rate_limited', 'You are sending requests too quickly. Wait a few seconds and try again.', { details: {} })
  const ws = (await ctx.repo.listWorkspaces()).find((w) => w.id === body.workspaceId)
  if (!ws) throw new ApiError(404, 'workspace_not_found', 'That workspace does not exist or you are not a member.', { details: {} })
  if (!ws.permissions?.includes('records.read')) {
    if (body.op === 'list') return { ok: true, specialists: [] }
    throw new ApiError(403, 'forbidden', 'You do not have permission to read this workspace.', { details: {} })
  }
  if (body.op === 'list') return { ok: true, specialists: SPECIALISTS.map((s) => ({ id: s.id, description: s.description })) }
  // the chain a manager sends is only checked for loops here; this endpoint never delegates further
  if (body.chain?.includes(body.id)) throw new ApiError(422, 'circular_delegation', `circular delegation: ${[...body.chain, body.id].join(' -> ')}`, { details: {} })
  const spec = SPECIALISTS.find((s) => s.id === body.id)!
  const r = await agents(body.workspaceId).read(spec.capability, body.task)
  return { ok: true, id: spec.id, text: typeof r === 'string' ? r : r.text }
}
