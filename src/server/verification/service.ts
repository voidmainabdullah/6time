import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { adminClient, userClient } from '#/server/context'
import { ApiError } from '#/server/http'
import type { CrmCtx } from '#/server/crm/context'
import { CrmRepository } from '#/server/crm/repository'
import { readServerEnv } from '#/genius/server/env'
import { mintUserJwt } from '#/server/execution/wiring'
import type { ServerConfig } from '#/server/env'
import { nativeVerify, type NativeResult } from './native'
import { connectedVerificationAccounts, providerVerify, type ConnectedVerificationProvider } from './providers'

const kinds = ['email', 'website', 'company'] as const
const providerNames = ['zedue', 'hunter', 'apollo', 'zerobounce', 'linkedin'] as const
const kind = z.enum(kinds)
const provider = z.enum(providerNames)
type Kind = z.infer<typeof kind>
type Provider = z.infer<typeof provider>
const choices: Record<Kind, Provider[]> = { email: ['zedue', 'hunter', 'apollo', 'zerobounce'], website: ['zedue'], company: ['zedue', 'linkedin'] }
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/)
const item = z.object({ recordId: id, fieldId: id }).strict()
const workspace = { workspaceId: id }
export const VerificationBody = z.discriminatedUnion('op', [
  z.object({ op: z.literal('status'), ...workspace, items: z.array(item).max(100) }).strict(),
  z.object({ op: z.literal('verify'), ...workspace, ...item.shape, provider: provider.optional() }).strict(),
  z.object({ op: z.literal('settings'), ...workspace }).strict(),
  z.object({ op: z.literal('updateSettings'), ...workspace, kind, provider, automatic: z.boolean() }).strict(),
])
type Body = z.infer<typeof VerificationBody>
type Input = { kind: Kind; value: string; companyUrl?: string; moduleId: string; recordVersion: number }
type Job = { id: number; workspace_id: string; actor_id: string; record_id: string; field_id: string; kind: Kind; provider: Provider; value: string; company_url: string; account_id: string; claim_token: string }
type Setting = { kind: Kind; provider: Provider; automatic: boolean; account_id: string }
type DbResult<T> = { data: T | null; error: unknown }
function unwrap<T>(r: DbResult<T>): T {
  if (r.error) throw new ApiError(503, 'verification_unavailable', 'Verification is temporarily unavailable. Please try again.')
  return r.data as T
}
function responseSettings(prefs: Setting[], connected: {provider: ConnectedVerificationProvider; accountId: string}[], canVerify: boolean) {
  return {
    settings: kinds.map(k => {
      const pref = prefs.find(p => p.kind === k)
      const account = connected.find(a => a.provider === pref?.provider)
      return pref ? {kind: k, provider: pref.provider, automatic: pref.automatic, reconfirmRequired: !!account && account.accountId !== pref.account_id} : {kind: k, provider: 'zedue', automatic: true, reconfirmRequired: false}
    }),
    providers: kinds.flatMap(k => choices[k].map(p => ({ kind: k, provider: p, connected: p === 'zedue' || connected.some(a => a.provider === p) }))),
    canManageSettings: canVerify, canVerify, dailyPaidLimit: 25,
  }
}
async function settings(db: SupabaseClient, ctx: CrmCtx, workspaceId: string, canVerify: boolean) {
  const [prefs, connected] = await Promise.all([
    db.from('crm_verification_preferences').select('kind,provider,automatic,account_id').eq('workspace_id', workspaceId).eq('actor_id', ctx.userId),
    connectedVerificationAccounts(ctx, workspaceId),
  ])
  return responseSettings(unwrap(prefs) as Setting[], connected, canVerify)
}
async function status(db: SupabaseClient, ctx: CrmCtx, workspaceId: string, items: { recordId: string; fieldId: string }[]) {
  return unwrap(await db.rpc('crm_verification_status', { p_workspace: workspaceId, p_actor: ctx.userId, p_items: items })) as Record<string, unknown>[]
}
export async function handleVerification(ctx: CrmCtx, body: Body, db = adminClient(ctx.config)) {
  const ws = (await ctx.repo.listWorkspaces()).find(x => x.id === body.workspaceId)
  if (!ws?.permissions?.includes('records.read') || !ws.permissions.includes('schema.read')) throw new ApiError(404, 'workspace_not_found', 'Workspace not found.')
  if (body.op === 'status') return { items: await status(db, ctx, body.workspaceId, body.items) }
  if (body.op === 'settings') return settings(db, ctx, body.workspaceId, ws.permissions.includes('records.update'))
  if (!ws.permissions.includes('records.update')) throw new ApiError(403, 'forbidden', 'You need record editing permission to run or configure verification.')
  if (body.op === 'updateSettings') {
    if (!choices[body.kind].includes(body.provider)) throw new ApiError(422, 'invalid_provider', 'That provider cannot verify this field type.')
    const account = body.provider === 'zedue' ? undefined : (await connectedVerificationAccounts(ctx, body.workspaceId)).find(a => a.provider === body.provider)
    if (body.provider !== 'zedue' && !account)
      throw new ApiError(409, 'connect_required', 'Connect exactly one account for this provider first.')
    unwrap(await db.from('crm_verification_preferences').upsert({ workspace_id: body.workspaceId, actor_id: ctx.userId, kind: body.kind, provider: body.provider, account_id: account?.accountId ?? '', automatic: body.provider === 'zedue' || body.automatic, updated_at: new Date().toISOString() }, { onConflict: 'workspace_id,actor_id,kind' }))
    return settings(db, ctx, body.workspaceId, true)
  }
  const { recordId, fieldId, workspaceId } = body
  const input = unwrap(await db.rpc('crm_verification_input', { p_workspace: workspaceId, p_record: recordId, p_field: fieldId, p_actor: ctx.userId })) as Input | null
  if (!input) throw new ApiError(404, 'verification_field_unavailable', 'This field is not available for verification.')
  const jobId = unwrap(await db.rpc('crm_verification_enqueue', { p_workspace: workspaceId, p_record: recordId, p_field: fieldId, p_actor: ctx.userId, p_provider: body.provider ?? null, p_auto: false }))
  if (!jobId) throw new ApiError(409, 'verification_opt_in_required', 'Select and enable the verification provider first.')
  // Drain the specific requested job only. Duplicate requests cannot dispatch it twice.
  await drainVerification(db, ctx.config, Number(jobId), ctx)
  return { item: (await status(db, ctx, workspaceId, [{ recordId, fieldId }]))[0] }
}
type VerificationDeps = { native: typeof nativeVerify; external: typeof providerVerify }
const defaultDeps = { native: nativeVerify, external: providerVerify }
export async function drainVerification(db: SupabaseClient, config: ServerConfig, jobId?: number, requestCtx?: CrmCtx, deps: VerificationDeps = defaultDeps) {
  const jobs = unwrap(await db.rpc('crm_verification_claim', { p_limit: jobId ? 1 : 8, p_job: jobId ?? null })) as Job[]
  let finished = 0
  await Promise.all(jobs.map(async j => {
    const check = { p_id: j.id, p_token: j.claim_token }
    let result: NativeResult
    try {
      if (!unwrap(await db.rpc('crm_verification_current', check))) return
      if (j.provider === 'zedue') {
        result = await deps.native({ kind: j.kind, value: j.value })
      } else {
        const secret = (readServerEnv().SUPABASE_JWT_SECRET ?? '').trim()
        const ctx: CrmCtx | null = requestCtx?.userId === j.actor_id ? requestCtx : secret
          ? { config, userId: j.actor_id, repo: new CrmRepository(userClient(config, await mintUserJwt(secret, j.actor_id)), j.actor_id) } : null
        if (!ctx) result = { status: 'unknown', detail: 'Provider verification requires server authentication setup.' }
        else result = await deps.external(ctx, j.workspace_id, { kind: j.kind, provider: j.provider, value: j.value, companyUrl: j.company_url || undefined, accountId: j.account_id })
      }
    } catch {
      result = { status: 'error', detail: 'Verification failed safely. No duplicate provider request was sent.' }
    }
    // Persist only an allowlisted, sanitized result, not arbitrary provider details.
    const safe = { status: result.status, detail: result.detail.slice(0, 1000), ...(result.faviconUrl && result.faviconUrl.length <= 24576 && /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd.microsoft.icon);base64,[A-Za-z0-9+/=]+$/.test(result.faviconUrl) ? { faviconUrl: result.faviconUrl } : {}), ...(result.canonicalName ? { canonicalName: result.canonicalName.slice(0, 250) } : {}) }
    if (unwrap(await db.rpc('crm_verification_finish', { ...check, p_result: safe }))) finished++
  }))
  return { claimed: jobs.length, finished }
}
