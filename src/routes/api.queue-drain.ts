import { createFileRoute } from '@tanstack/react-router'
import { readServerEnv } from '#/genius/server/env'
import { activeProvider, getAdapter } from '#/server/billing'
import { adminClient } from '#/server/context'
import { crmRespond } from '#/server/crm/http'
import { primeRuntimeConfig, readConfig } from '#/server/env'
import { ApiError, setupRequired } from '#/server/http'
import { safeEqual } from '#/server/scheduling/status'

/** Server-only PGMQ consumer. Call from a scheduler with `Authorization: Bearer <CRON_SECRET>`. Browsers get 401. */
const run = ({ request }: { request: Request }) =>
  crmRespond(async () => {
    await primeRuntimeConfig()
    const env = readServerEnv()
    const secret = (env.CRON_SECRET ?? '').trim()
    if (!secret) throw setupRequired(['CRON_SECRET'])
    const got = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
    if (!safeEqual(got, secret)) throw new ApiError(401, 'unauthorized', 'Send the CRON_SECRET as a bearer token.')
    // loaded here and not at the top: every other route shares this route tree and none of them needs the background workers
    const [{ billingEventHandler }, { drain }, { tickAgents }, { recoverAll }, { drainIntake, intakeStore }] = await Promise.all([import('#/server/execution/handlers'), import('#/server/execution/queue'), import('#/server/genius/agents'), import('#/server/genius/recovery'), import('#/server/genius/intake')])
    const admin = adminClient(readConfig())
    const adapter = getAdapter(activeProvider(env))
    // a billing problem is reported, but only after the schedules, deliveries and agents had their turn: they do not depend on it
    let billing: unknown
    const result = adapter ? await drain(admin, { 'billing.event': billingEventHandler(admin, adapter) }).catch((e: unknown) => { billing = e; return {} }) : {}
    if (!adapter) billing = new ApiError(503, 'billing_not_configured', 'Unknown BILLING_PROVIDER.')
    const depth = await admin.rpc('zedue_queue_depth')
    // retention for Genius graph checkpoints: older than 2 days, or beyond the newest 20 per thread
    const pruned = await admin.rpc('zedue_ckpt_prune', { p_max_age: '48 hours', p_keep: 20 })
    const recovery = await recoverAll(intakeStore()).catch(() => null) // unified recovery: deadlines, dead workers, due schedules
    // after the schedules, so what became due is run by this pass and not by the next one
    const intake = await drainIntake().catch(() => null) // scheduled deliveries, and webhook deliveries that are due for a retry
    const agents = await tickAgents().catch(() => null) // supervisor pass: wake, deliver, heartbeat, restart, quarantine
    const salesRules = await import('#/server/genius/salesRuleRuntime').then(m=>m.tickSalesRules()).catch(()=>null)
    const files = await import('#/server/genius/chatFiles').then((m) => m.sweepFiles(admin)).catch(() => null) // unfinished uploads and objects of deleted files
    if (billing) throw billing
    return { ok: true, ...result, intake, agents, recovery, salesRules, files, queues: depth.data ?? null, checkpointsPruned: pruned.error ? null : pruned.data }
  })

export const Route = createFileRoute('/api/queue-drain')({ server: { handlers: { GET: run, POST: run } } })
