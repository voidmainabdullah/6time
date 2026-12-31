import { readServerEnv } from '#/genius/server/env'
import { adminClient, userClient } from '#/server/context'
import { drainOutbox, type Webhook } from '#/server/crm/outbox'
import { CrmRepository } from '#/server/crm/repository'
import { dataflowOutboxHook, retryDataflows } from '#/server/dataflow/outbox'
import { drainVerification } from '#/server/verification/service'
import { mintUserJwt } from '#/server/execution/wiring'
import { primeRuntimeConfig, readConfig } from '#/server/env'

/**
 * One pass over the CRM event outbox: data flows run first (as the member who activated each one), then webhooks. Both the scheduled call
 * (/api/crm-outbox, bearer CRON_SECRET) and the signed-in kick (/api/crm-outbox-kick, sent by the app after a change) use it, so a data
 * flow does not wait for a scheduler this hosting does not run.
 */
export async function runOutboxDrain() {
    await primeRuntimeConfig()
    const env = readServerEnv()
    const admin = adminClient(readConfig())
    const webhooksFor = async (workspaceId: string): Promise<Webhook[]> => {
      const { data } = await admin.from('workspaces').select('settings').eq('id', workspaceId).maybeSingle()
      const hooks = (data?.settings as { webhooks?: unknown } | undefined)?.webhooks
      return Array.isArray(hooks) ? hooks.filter((h): h is Webhook => !!h && typeof (h as Webhook).url === 'string').slice(0, 10) : []
    }
    // data flows run before webhooks, as the member who activated each flow (needs SUPABASE_JWT_SECRET to act as them)
    const config = readConfig()
    const jwtSecret = (env.SUPABASE_JWT_SECRET ?? '').trim()
    const flowDeps = jwtSecret ? { admin, repoFor: async (userId: string) => new CrmRepository(userClient(config, await mintUserJwt(jwtSecret, userId))) } : null
    const beforeDeliver = flowDeps ? dataflowOutboxHook(flowDeps) : async (e: { workspaceId: string; type: string }) => {
      if (e.type !== 'record.created' && e.type !== 'record.updated') return { ok: true }
      const { data } = await admin.rpc('crm_dataflow_active', { p_workspace: e.workspaceId })
      // active flows cannot run without acting as their activator: keep the event for a retry instead of dropping the flows
      return Array.isArray(data) && data.length ? { ok: false, reason: 'SUPABASE_JWT_SECRET is not set; data flows cannot run' } : { ok: true }
    }
    const verificationRun = drainVerification(admin, config).catch(() => ({ unavailable: true }))
    try {
    const result = await drainOutbox(admin, { worker: `worker-${crypto.randomUUID().slice(0, 8)}`, signingSecret: (env.CRM_WEBHOOK_SECRET ?? '').trim() || undefined, webhooksFor, beforeDeliver })
    const retried = flowDeps ? await retryDataflows(flowDeps) : []
    const verification = await verificationRun
    return { ok: true, ...result, verification, dataflowRetries: retried.map((r) => ({ flowId: r.flowId, status: r.status, attempts: r.attempts })) }
    } finally { await verificationRun }
}
