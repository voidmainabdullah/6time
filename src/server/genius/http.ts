import { RateLimiter } from '#/genius/ai/cache'
import { adminClient } from '#/server/context'
import type { CrmCtx } from '#/server/crm/context'
import { getWallet } from '#/server/credits'
import { missingForAi } from '#/server/env'
import { ApiError, setupRequired } from '#/server/http'
import { getStorage, listFiles } from '#/server/storage'
import { buildAiDeps } from '#/server/ai/pipeline'
import type { ActionPreview, PreviewResult } from '#/genius/turn/contracts'
import { ask, previewPlan, previewTool, runPlan, runTool, type AskDeps, type DataDeps, type GeniusDataBody } from './assistant'
import type { AccountTools } from './dataTools'
import { mcpForAsk } from './mcp'
import { outreachFor } from './outreach'
import { routeProviders } from './providerRouting'
import { enabledApps, hasComposio, privateAccounts } from './composio'
import { splitRecipientReply } from './recipientEnrichment'

const limiter = new RateLimiter(30, 60_000)

/** Credits, storage and files of the verified user; only available when the server holds the service-role key. */
export function accountToolsFor(ctx: CrmCtx): AccountTools | undefined {
  if (!ctx.config.serviceRoleKey) return undefined
  const admin = adminClient(ctx.config)
  const me = { admin, userId: ctx.userId }
  return {
    creditBalance: async () => {
      const w = await getWallet(me)
      return { available: w.available, reserved: w.reserved, upcoming_expirations: w.upcoming_expirations.slice(0, 5) }
    },
    storageUsage: () => getStorage(me),
    listFiles: async () => (await listFiles(me)).slice(0, 20).map((f) => ({ name: f.file_name, size_bytes: f.size_bytes, uploaded_at: f.created_at })),
  }
}

const limit = (ctx: CrmCtx, what: string) => {
  if (!limiter.take(ctx.userId, `genius-data:${what}`)) throw new ApiError(429, 'rate_limited', 'You are sending requests too quickly. Wait a few seconds and try again.', { details: {} })
}
const depsOf = (ctx: CrmCtx): DataDeps => ({ repo: ctx.repo, userId: ctx.userId, account: accountToolsFor(ctx), outreach: outreachFor(ctx) })

/** what a tool call or a plan would change; changes nothing */
export async function previewGeniusData(ctx: CrmCtx, body: Extract<GeniusDataBody, { op: 'tool' | 'plan' }>): Promise<PreviewResult<Record<string, unknown>>> {
  limit(ctx, 'preview')
  const r = body.op === 'tool' ? await previewTool(depsOf(ctx), body.workspaceId, body.call) : await previewPlan(depsOf(ctx), body)
  return r.kind === 'blocked' ? { kind: 'blocked', output: { ...r.output } } : r
}

/**
 * One direct tool call, an approved plan, or a question for the model. `approved` is the preview the turn verified a token for: without it
 * a write only describes itself. `propose` signs the changes the model suggests.
 */
export async function handleGeniusData(ctx: CrmCtx, body: GeniusDataBody, o: { approved?: ActionPreview; propose?: AskDeps['propose']; proposePlan?: AskDeps['proposePlan'];proposeExternal?:AskDeps['proposeExternal'];continuation?:AskDeps['continuation'];recipientScope?:AskDeps['recipientScope'];personal?:boolean } = {}): Promise<Record<string, unknown>> {
  limit(ctx, body.op)
  const deps = depsOf(ctx)
  switch (body.op) {
    case 'tool':
      return runTool(deps, body.workspaceId, body.call, o.approved)
    case 'plan':
      return { ...(await runPlan(deps, body, o.approved)) }
    case 'ask': {
      const ws = o.personal ? (await ctx.repo.listWorkspaces()).find(w => w.id === body.workspaceId) : undefined
      const recipientReply = splitRecipientReply(body.message)
      if (recipientReply.encoded !== undefined && (body.discussOnly || body.readOnly)) return { ok: true, answer: 'Read Only is on. No recipient update or email was prepared.', steps: [], approvals: [], pending: false }
      const routeMessage = recipientReply.clean
      const providerRoute = ws?.permissions?.includes('records.read') ? await routeProviders(routeMessage, deps.outreach, async () => {
        if (!hasComposio()) return []
        const allowed = new Set(enabledApps())
        return (await privateAccounts(ctx, body.workspaceId, fetch)).filter(a => allowed.has(a.slug)).map(a => a.slug)
      }) : undefined
      const missing = missingForAi(ctx.config)
      if (missing.length) throw setupRequired(missing)
      const memory = ctx.config.serviceRoleKey && ctx.config.supabaseUrl ? buildAiDeps({ supabaseUrl: ctx.config.supabaseUrl, serviceRoleKey: ctx.config.serviceRoleKey, geminiKey: ctx.config.ai?.apiKey, userId: ctx.userId }) : undefined
      return { ok: true, ...(await ask({ ...deps, propose: o.propose, proposePlan: o.proposePlan,proposeExternal:o.proposeExternal,continuation:o.continuation, recipientScope:o.recipientScope, ai: ctx.config.ai, memory, providerRoute, mcp: providerRoute && !providerRoute.mcp.length ? undefined : await mcpForAsk(ctx,body.workspaceId,{message:o.personal?routeMessage:undefined,wanted:providerRoute?.mcp,proposeWrites:!!o.proposeExternal}) }, body)) }
    }
  }
}
