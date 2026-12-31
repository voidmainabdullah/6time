import { createFileRoute } from '@tanstack/react-router'
import { readServerEnv } from '#/genius/server/env'
import { crmRespond } from '#/server/crm/http'
import { runOutboxDrain } from '#/server/crm/drainRun'
import { primeRuntimeConfig } from '#/server/env'
import { ApiError, setupRequired } from '#/server/http'
import { safeEqual } from '#/server/scheduling/status'

/**
 * Drains the CRM domain-event outbox. Call it from any scheduler every minute or so with `Authorization: Bearer <CRON_SECRET>`.
 * Needs SUPABASE_SERVICE_ROLE_KEY (server only); outgoing webhooks are signed with CRM_WEBHOOK_SECRET.
 */
const run = ({ request }: { request: Request }) =>
  crmRespond(async () => {
    await primeRuntimeConfig()
    const secret = (readServerEnv().CRON_SECRET ?? '').trim()
    if (!secret) throw setupRequired(['CRON_SECRET'])
    const got = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
    if (!safeEqual(got, secret)) throw new ApiError(401, 'unauthorized', 'Send the CRON_SECRET as a bearer token.')
    return runOutboxDrain()
  })

export const Route = createFileRoute('/api/crm-outbox')({
  server: { handlers: { GET: run, POST: run } },
})
