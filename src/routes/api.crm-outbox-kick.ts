import { createFileRoute } from '@tanstack/react-router'
import { requireCrmUser } from '#/server/crm/context'
import { crmRespond } from '#/server/crm/http'
import { runOutboxDrain } from '#/server/crm/drainRun'

/**
 * The app calls this a moment after a change is saved, so data flows and webhooks run without waiting for a scheduler. Any signed-in member
 * may ask; it only does the work a scheduled drain would do, at most one pass at a time and not more than once every two seconds.
 */
let inflight: Promise<Record<string, unknown>> | null = null
let last = 0
const pass = async (): Promise<Record<string, unknown>> => {
  let claimed = 0
  let events = 0
  for (let i = 0; i < 5; i++) {
    const r = (await runOutboxDrain()) as { claimed?: number }
    claimed = r.claimed ?? 0
    events += claimed
    if (claimed < 50) break
  }
  return { ok: true, events, more: claimed >= 50 }
}

export const Route = createFileRoute('/api/crm-outbox-kick')({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) =>
        crmRespond(async () => {
          await requireCrmUser(request)
          if (inflight) return inflight
          if (Date.now() - last < 2000) return { ok: true, events: 0, throttled: true }
          inflight = pass().finally(() => { last = Date.now(); inflight = null })
          return inflight
        }),
    },
  },
})
