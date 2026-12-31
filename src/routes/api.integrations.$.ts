import { createFileRoute } from '@tanstack/react-router'
import { requireUser } from '#/server/context'
import { requireCrmUser } from '#/server/crm/context'
import { connections,ConnectBody } from '#/server/genius/composio'
import { respond,readJson } from '#/server/http'
import { handleIntegrations } from '#/server/integrations/api'
import { handleOAuthCallback } from '#/server/integrations/oauth'

/**
 * /api/integrations/<path>: the integration framework, WhatsApp, email, automations and support tickets.
 * Every path requires a verified session, except the OAuth callback (the provider redirects the browser there; the one-time
 * `state` it carries identifies the user and is checked server-side).
 */
const clean = (s?: string) => (s ?? '').replace(/^\/+|\/+$/g, '')
const run = (method: string) => ({ request, params }: { request: Request; params: { _splat?: string } }) => {
  const path = clean(params._splat)
  if(path==='genius' && method==='POST') return respond(async()=>connections(await requireCrmUser(request),await readJson(request,v=>ConnectBody.parse(v)),fetch,request.headers.get('origin')))
  const cb = /^oauth\/callback\/([a-z][a-z0-9_]{1,40})$/.exec(path)
  if (cb && method === 'GET') return respond(() => handleOAuthCallback(request, cb[1]))
  return respond(async () => handleIntegrations(await requireUser(request), method, path, request))
}

export const Route = createFileRoute('/api/integrations/$')({
  server: { handlers: { GET: run('GET'), POST: run('POST'), DELETE: run('DELETE') } },
})
