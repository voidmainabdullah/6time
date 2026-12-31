import { z } from 'zod'
import { apps } from '#/genius/integrations'
import { readServerEnv } from '#/genius/server/env'
import { RateLimiter } from '#/genius/ai/cache'
import type { CrmCtx } from '#/server/crm/context'
import { ApiError } from '#/server/http'
import {directTool} from './externalPolicy'
import { removalContract } from './removalContracts'
import type { McpServerCfg } from './mcp'
import { adminClient } from '#/server/context'
import { beginConnectReturn, cancelConnectReturn, connectReturnStore, resumeConnectReturn, type ConnectReturnStore } from './connectReturn'
const base = 'https://backend.composio.dev/api/v3.1'
const slug = z.string().regex(/^[a-z0-9_]{1,70}$/)
const opaque = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/)
const limit = new RateLimiter(24, 60_000)
const err = (message: string) => new ApiError(502, 'connection_failed', message)
export const hasComposio = () => !!readServerEnv().COMPOSIO_API_KEY?.trim()
export function enabledApps() {
  const selection = readServerEnv().COMPOSIO_TOOLKITS?.trim().toLowerCase()
  const names = selection?.split(',').map((t) => t.trim())
  return apps.filter((a) => !selection || selection === '*' || names?.includes(a.slug)).map((a) => a.slug)
}
export async function fingerprint(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}
export async function ownerId(ctx: CrmCtx, ws: string) {
  return 'zedue_' + (await fingerprint(JSON.stringify([ctx.config.supabaseUrl, ws, ctx.userId]))).slice(0, 40)
}
/** Composio's own explanation, with anything that looks like a credential removed. */
const clean = (v: string) => v.replace(/\b(ak|sk|ck|lt)_[A-Za-z0-9_-]{6,}/g, '[hidden]').slice(0, 300)
function httpProblem(status: number, detail: string) {
  if (status === 401) return 'Composio rejected the API key. Check COMPOSIO_API_KEY on the server.'
  if (status === 403) return 'The Composio API key is not allowed to do this. Check its permissions in Composio. ' + detail
  if (status === 429) return 'Composio is rate limiting requests. Wait a minute and try again.'
  if (status >= 500) return 'Composio is having trouble (HTTP ' + status + '). Try again shortly.'
  return 'Composio refused the request (HTTP ' + status + '). ' + (detail || 'Check the app configuration in Composio.')
}
async function api<T>(f: typeof fetch, path: string, schema: z.ZodType<T>, method = 'GET', body?: unknown): Promise<T> {
  const key = readServerEnv().COMPOSIO_API_KEY?.trim()
  if (!key) throw new ApiError(503, 'setup_required', 'Set COMPOSIO_API_KEY on the server.')
  // log the route only: no query string (user ids), headers or bodies
  const route = method + ' ' + path.split('?')[0].replace(/\/(trs|ca)_[^/]+/g, '/:id')
  const fail = (why: string, message: string) => {
    console.error('[composio]', route, why)
    return err(message)
  }
  let res: Response
  try {
    res = await f(base + path, {
      method,
      // the Workers runtime rejects redirect: 'error' before sending anything, so redirects are refused below
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error'
    throw fail(
      name + ': ' + clean(e instanceof Error ? e.message : String(e)),
      name === 'TimeoutError' || name === 'AbortError'
        ? 'Composio did not answer within 12 seconds. Refresh before trying again.'
        : 'The server could not reach Composio. Refresh before trying again.',
    )
  }
  if (res.status >= 300 && res.status < 400)
    throw fail('HTTP ' + res.status, 'Composio answered with a redirect, which was not followed.')
  let json: unknown
  try {
    json = res.status === 204 ? {} : await res.json()
  } catch {
    if (res.ok) throw fail('HTTP ' + res.status + ' non-JSON', 'Composio sent a response that is not JSON.')
  }
  if (!res.ok) {
    const e = (json as { error?: { message?: unknown; slug?: unknown; request_id?: unknown } } | undefined)?.error
    const detail = typeof e?.message === 'string' ? clean(e.message) : ''
    throw fail(
      ['HTTP ' + res.status, e?.slug, e?.request_id, detail].filter(Boolean).join(' '),
      httpProblem(res.status, detail),
    )
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success)
    throw fail(
      'unexpected fields: ' + parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')).join(', '),
      'Composio sent a response this app does not understand. Nothing was confirmed.',
    )
  return parsed.data
}
const accounts = z.object({
  items: z.array(
    z.object({
      id: opaque,
      user_id: z.string().nullish(),
      status: z.string(),
      is_disabled: z.boolean().nullish(),
      toolkit: z.object({ slug: z.string() }),
      auth_config: z.object({ id: opaque.optional(), is_disabled: z.boolean().optional() }).nullish(),
    }),
  ),
  next_cursor: z.string().nullish(),
})
type Account = { slug: string; id: string; server: string; status: string; authConfig?: string }
/** every private account this person has in this workspace, whatever its state */
async function ownAccounts(ctx: CrmCtx, ws: string, f: typeof fetch): Promise<Account[]> {
  const owner = await ownerId(ctx, ws)
  const params = new URLSearchParams({ user_ids: owner, account_type: 'PRIVATE', limit: '100' })
  const out = new Map<string, Account>()
  for (let page = 0; page < 10; page++) {
    const data = await api(f, '/connected_accounts?' + params, accounts)
    for (const a of data.items) {
      const name = a.toolkit.slug.toLowerCase()
      if (a.user_id !== owner || !slug.safeParse(name).success) continue
      const server = 'cp_' + (await fingerprint(JSON.stringify([owner, name, a.id]))).slice(0, 26)
      const status = a.is_disabled || a.auth_config?.is_disabled ? 'DISABLED' : a.status
      out.set(server, { server, slug: name, id: a.id, status, authConfig: a.auth_config?.id })
    }
    if (!data.next_cursor) return [...out.values()]
    params.set('cursor', data.next_cursor)
  }
  throw err('Cannot verify the full account list. No tool was selected.')
}
/** only accounts that can run tools */
export async function privateAccounts(ctx: CrmCtx, ws: string, f: typeof fetch): Promise<Account[]> {
  return (await ownAccounts(ctx, ws, f)).filter((a) => a.status === 'ACTIVE')
}
const authConfigs = z.object({
  items: z.array(
    z.object({
      id: opaque,
      status: z.string().nullish(),
      is_composio_managed: z.boolean().nullish(),
      toolkit: z.object({ slug: z.string() }),
    }),
  ),
  next_cursor: z.string().nullish(),
})
async function listAuthConfigs(f: typeof fetch, name?: string) {
  const params = new URLSearchParams({ limit: '100', ...(name ? { toolkit_slug: name } : {}) })
  const out: z.infer<typeof authConfigs>['items'] = []
  for (let page = 0; page < 10; page++) {
    const data = await api(f, '/auth_configs?' + params, authConfigs)
    out.push(...data.items.filter((c) => c.status !== 'DISABLED'))
    if (!data.next_cursor) break
    params.set('cursor', data.next_cursor)
  }
  return out
}
function envAuthConfig(name: string) {
  const configs = readServerEnv().COMPOSIO_AUTH_CONFIGS?.trim()
  if (!configs) return undefined
  try {
    return z.record(slug, opaque).parse(JSON.parse(configs))[name]
  } catch {
    throw new ApiError(503, 'setup_required', 'Check COMPOSIO_AUTH_CONFIGS on the server, or leave it empty.')
  }
}
const toolkitPage = z.object({
  items: z.array(
    z.object({
      slug: z.string(),
      no_auth: z.boolean().nullish(),
      auth_schemes: z.array(z.string()).nullish(),
      composio_managed_auth_schemes: z.array(z.string()).nullish(),
    }),
  ),
  next_cursor: z.string().nullish(),
})
export type Availability = 'ready' | 'needs_setup' | 'unavailable'
/** which toolkits Composio can connect with nothing more to set up; the provider list changes rarely */
const roadmapCustomAuth=new Set(['adobe_acrobat_sign','gainsight_mcp'])
const toolkitCache = new WeakMap<typeof fetch, { at: number; key: string; ready: Map<string, boolean> }>()
async function providerToolkits(f: typeof fetch) {
  const key = await fingerprint(readServerEnv().COMPOSIO_API_KEY ?? '')
  const hit = toolkitCache.get(f)
  if (hit && hit.key === key && Date.now() - hit.at < 3_600_000) return hit.ready
  const ready = new Map<string, boolean>()
  const params = new URLSearchParams({ limit: '1000' })
  for (let page = 0; ; page++) {
    if (page === 10) throw err('The Composio toolkit list is longer than expected.')
    const data = await api(f, '/toolkits?' + params, toolkitPage)
    for (const t of data.items)
      // checked against the live API: Composio creates the auth config itself for managed OAuth, API key and basic auth
      ready.set(
        t.slug,
        !!t.no_auth ||
          !!t.composio_managed_auth_schemes?.length ||
          !!t.auth_schemes?.some((x) => x === 'API_KEY' || x === 'BASIC' || (t.slug==='otter_ai_mcp'&&x==='DCR_OAUTH')),
      )
    if (!data.next_cursor) break
    params.set('cursor', data.next_cursor)
  }
  toolkitCache.set(f, { at: Date.now(), key, ready })
  return ready
}
async function availability(f: typeof fetch, enabled: string[]): Promise<Record<string, Availability> | null> {
  try {
    const [ready, configs] = await Promise.all([providerToolkits(f), listAuthConfigs(f)])
    const configured = new Set(configs.map((c) => c.toolkit.slug.toLowerCase()))
    const customReady=(name:string)=>{const matching=configs.filter(c=>c.toolkit.slug.toLowerCase()===name&&c.is_composio_managed===false);const chosen=envAuthConfig(name);return chosen?matching.some(c=>c.id===chosen):matching.length===1}
    return Object.fromEntries(
      enabled.map((name) => [
        name,
        !ready.has(name)
          ? 'unavailable'
          : (roadmapCustomAuth.has(name)?customReady(name):ready.get(name) || configured.has(name) || envAuthConfig(name))
            ? 'ready'
            : 'needs_setup',
      ]),
    )
  } catch (e) {
    console.error('[composio] availability check failed', e instanceof Error ? e.message : '')
    return null
  }
}
async function session(owner: string, name: string, f: typeof fetch, account?: Account) {
  // a pinned account keeps the auth config it was created with; a new connection uses the admin's one if there is one
  let auth = account ? account.authConfig : envAuthConfig(name)
  if(!account&&roadmapCustomAuth.has(name)){
    const configs=(await listAuthConfigs(f,name)).filter(c=>c.toolkit.slug.toLowerCase()===name&&c.is_composio_managed===false)
    if(auth?!configs.some(c=>c.id===auth):configs.length!==1)throw new ApiError(503,'setup_required','Configure one matching custom OAuth app in Composio and select it by ID if multiple configurations exist.')
    auth=auth??configs[0].id
  }
  if (!auth && !account) {
    const found = await listAuthConfigs(f, name)
    const mine = found.filter((c) => c.toolkit.slug.toLowerCase() === name)
    auth = (mine.find((c) => !c.is_composio_managed) ?? mine[0])?.id
  }
  return api(
    f,
    '/tool_router/session',
    z.object({ session_id: opaque, mcp: z.object({ url: z.string().url() }) }),
    'POST',
    {
      user_id: owner,
      toolkits: { enable: [name] },
      ...(auth ? { auth_configs: { [name]: auth } } : {}),
      ...(account ? { connected_accounts: { [name]: [account.id] }, preload: { tools: 'all' } } : {}),
      manage_connections: { enable: !account },
      instant: false,
      workbench: { enable: false },
      proxy_execute: { enable: false },
    },
  )
}
export function validEndpoint(url: string) {
  const u = new URL(url)
  return (
    u.protocol === 'https:' &&
    !u.username &&
    !u.password &&
    !u.port &&
    ['app.composio.dev', 'backend.composio.dev', 'mcp.composio.dev', 'connect.composio.dev'].includes(u.hostname)
  )
}
async function serverFor(owner: string, a: Account, f: typeof fetch): Promise<McpServerCfg> {
  const { mcp } = await session(owner, a.slug, f, a)
  if (!validEndpoint(mcp.url)) throw err('Unexpected Composio endpoint.')
  return { id: a.server, url: mcp.url, toolkit: a.slug }
}
// Internal use after membership checks. Always bind the exact account on reapproval.
export async function composioServers(ctx: CrmCtx, ws: string, f: typeof fetch, wanted: string[], server?: string) {
  if (!hasComposio() || (!wanted.length && !server)) return []
  const allowed = enabledApps()
  const all = (await privateAccounts(ctx, ws, f)).filter((a) => allowed.includes(a.slug))
  const selected = all.filter((a) => (server ? a.server === server : wanted.includes(a.slug)))
  if (selected.length > 4) throw err('Use at most four connected apps in one message.')
  if (!server && wanted.some((n) => selected.filter((a) => a.slug === n).length > 1))
    throw err('More than one account is connected. Disconnect extra accounts first.')
  const missing = wanted.filter((n) => !selected.some((a) => a.slug === n))
  if (!server && missing.length)
    throw new ApiError(
      409,
      'not_connected',
      'Connect or reconnect ' + missing.join(', ') + ' in Integrations → Genius MCP first. Nothing was changed.',
    )
  const owner = await ownerId(ctx, ws)
  return Promise.all(selected.map((a) => serverFor(owner, a, f)))
}
export const ConnectBody = z
  .object({
    workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
    op: z.enum(['list', 'status', 'connect', 'disconnect', 'test', 'inventory', 'resume', 'cancel_resume']),
    slug: slug.optional(),
    server: opaque.optional(),
    /** the account id Composio appends to the callback address; only ever checked against this person's own accounts */
    returned: opaque.optional(),
    /** the chat request waiting for this connection: saved on the server before authorization, never put in the address */
    continuation: z.object({ threadId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), message: z.string().min(1).max(4000), revision: z.number().int().min(0).max(1_000_000).optional() }).strict().optional(),
    /** return to this chat only; a callback never authorizes or resubmits any user request */
    chatReturn: z.object({ threadId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional() }).strict().optional(),
    /** the opaque single-use reference from the callback address */
    resume: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
    discussOnly: z.boolean().optional(),
  })
  .strict()
export async function connections(ctx: CrmCtx, b: z.infer<typeof ConnectBody>, f: typeof fetch = fetch, origin?: string | null, returns: ConnectReturnStore = connectReturnStore(ctx.config, () => adminClient(ctx.config))) {
  const ws = (await ctx.repo.listWorkspaces()).find((w) => w.id === b.workspaceId)
  if (!ws?.permissions?.includes('records.read')) throw new ApiError(403, 'forbidden', 'Workspace access required.')
  if (!limit.take(ctx.userId, 'composio:' + b.op))
    throw new ApiError(429, 'rate_limited', 'Wait a minute and try again.')
  const enabled = enabledApps()
  if (b.op === 'resume' || b.op === 'cancel_resume') {
    if (!b.resume) throw new ApiError(400, 'bad_request', 'There is nothing to resume.')
    const who = { userId: ctx.userId, workspaceId: ws.id }
    if (b.op === 'cancel_resume') { await cancelConnectReturn(returns, b.resume, who); return { status: 'cancelled' } }
    return resumeConnectReturn(returns, b.resume, { ...who, discussOnly: b.discussOnly }, async () => (hasComposio() ? (await ownAccounts(ctx, ws.id, f)).filter((a) => enabled.includes(a.slug)) : []))
  }
  // Lightweight, read-only status for all visible chat cards. No app catalogue,
  // tool discovery, link creation, or provider action is necessary to confirm a connection.
  if (b.op === 'status') {
    if (!hasComposio()) return { configured: false, enabled, accounts: [] }
    const linked = await ownAccounts(ctx, ws.id, f)
    return { configured: true, enabled, accounts: linked.filter(a => enabled.includes(a.slug)).map(({ slug, status }) => ({ slug, status })) }
  }
  if (b.op === 'list') {
    if (!hasComposio()) return { configured: false, enabled, accounts: [], availability: null, returned: null }
    const [linked, available] = await Promise.all([ownAccounts(ctx, ws.id, f), availability(f, enabled)])
    const back = linked.find((a) => a.id === b.returned)
    return {
      configured: true,
      enabled,
      availability: available,
      accounts: linked.map(({ server, slug, status }) => ({ server, slug, status })),
      returned: back ? { slug: back.slug, status: back.status } : null,
    }
  }
  if (b.op === 'connect') {
    const name = b.slug
    if (!name || !enabled.includes(name)) throw new ApiError(400, 'unsupported', 'This toolkit is unavailable.')
    const site = readServerEnv().SITE_URL?.trim().replace(/^["']|["']$/g, "")
    if (!site || !site.startsWith('https://') || !URL.canParse(site))
      throw new ApiError(503, 'setup_required', 'Set SITE_URL to the public HTTPS site address.')
    if (origin && origin !== new URL(site).origin)
      throw new ApiError(
        409,
        'site_url_mismatch',
        'SITE_URL is ' + new URL(site).origin + ' but you are signed in on ' + origin + '. Set SITE_URL to this address.',
      )
    if(roadmapCustomAuth.has(name)||name==='otter_ai_mcp'){const state=await availability(f,[name]);if(state?.[name]!=='ready')throw new ApiError(503,'setup_required','This connector requires the documented provider authentication configuration before starting sign-in.')}
    const existing = (await ownAccounts(ctx, ws.id, f)).filter((a) => a.slug === name)
    if (existing.some((a) => a.status === 'ACTIVE'))
      throw new ApiError(409, 'already_connected', 'This app is already connected. Disconnect it to switch accounts.')
    // clear dead attempts so reconnecting does not pile up accounts
    for (const a of existing.filter((a) => a.status === 'FAILED' || a.status === 'EXPIRED'))
      await api(f, '/connected_accounts/' + a.id, z.unknown(), 'DELETE')
    const s = await session(await ownerId(ctx, ws.id), name, f)
    // New chat cards return to their original conversation without storing a
    // runnable prompt. Keep old token callbacks compatible for in-flight upgrades.
    const back = !b.chatReturn && b.continuation && !b.discussOnly ? await beginConnectReturn(returns, { workspaceId: ws.id, userId: ctx.userId, threadId: b.continuation.threadId, provider: name, message: b.continuation.message, revision: b.continuation.revision ?? 0 }) : undefined
    const returnPath = b.chatReturn
      ? '/genius?' + new URLSearchParams({ w: ws.id, ...(b.chatReturn.threadId ? { chat: b.chatReturn.threadId } : {}), connection: name }).toString()
      : back?.path ?? '/integrations?tab=genius'
    const link = await api(
      f,
      '/tool_router/session/' + s.session_id + '/link',
      z.object({ redirect_url: z.string().url() }),
      'POST',
      {
        toolkit: name,
        callback_url: new URL(returnPath, site).href,
        experimental: { account_type: 'PRIVATE' },
      },
    )
    if (!validEndpoint(link.redirect_url)) throw err('Unexpected authorization address.')
    return { redirect: link.redirect_url }
  }
  const a = (await ownAccounts(ctx, ws.id, f)).find((a) => a.server === b.server)
  if (!a) throw new ApiError(404, 'not_connected', 'This connection is no longer available.')
  if (b.op === 'disconnect') {
    const r = await api(f, '/connected_accounts/' + a.id, z.object({ success: z.boolean().optional() }), 'DELETE')
    if (r.success === false) throw err('Composio did not confirm the disconnect. Refresh to check.')
    return { ok: true }
  }
  if (a.status !== 'ACTIVE') throw new ApiError(409, 'not_connected', 'Reconnect this account first.')
  if (!enabled.includes(a.slug)) throw new ApiError(403, 'forbidden', 'Toolkit disabled by administrator.')
  const { listServerTools, McpError, modelCompatibleTool } = await import('./mcp')
  try {
    const tools = await listServerTools(await serverFor(await ownerId(ctx, ws.id), a, f), f, Date.now(), true,b.op==='inventory')
    return { tools: tools.map((t) => {
      const read=t.annotations?.readOnlyHint===true
      if(b.op==='inventory'&&!directTool(a.slug,t.name))return {name:t.name,read:false,status:'blocked',description:t.description?.slice(0,500)}
      const removal=removalContract(t.name)
      const restriction=!read&&!ws.permissions?.includes('schema.manage')?'Requires permission to manage external actions':!read&&removal&&!ws.permissions?.includes(removal.permission)?(removal.effect==='restore'?'Requires restore permission':removal.effect==='permanent_delete'?'Requires permanent deletion permission':'Requires removal permission'):undefined
      const status=!modelCompatibleTool(t)?'unsupported_schema':restriction?'restricted':read?'read':'approval'
      return {name:t.name,read,status,...(status==='restricted'&&restriction?{restriction}:{}),description:t.description?.slice(0,500)}
    }) }
  } catch (e) {
    if (e instanceof McpError) throw err('Could not load tools. ' + clean(e.message))
    throw e
  }
}
