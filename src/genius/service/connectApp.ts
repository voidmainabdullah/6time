import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useAuthStore } from '#/genius/auth/authStore'
import { apps } from '#/genius/integrations'
import { api, ApiFailure } from '#/lib/api'

/** Only unambiguous, explicit connection requests, never regular work inside an integration. */
export type ConnectionIntent = { kind: 'app'; slug: string } | { kind: 'clarify' }
const normalized = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '')
const aliases: Record<string, string[]> = {
  googlecalendar: ['gcal'], microsoft_teams: ['teams', 'ms teams'], one_drive: ['onedrive'],
  googlemeet: ['meet'], whatsapp: ['WhatsApp'], dynamics365: ['Dynamics 365'],
  outlook: ['Outlook'], excel: ['Excel'], microsoft_word: ['Word'], googlesheets: ['Sheets'],
  googledrive: ['Drive'], googlecontacts: ['Google Contacts'], zoho: ['Zoho'], cal: ['cal.com'],
}
export function connectionIntent(message: string): ConnectionIntent | null {
  // Refuse advice, negatives, conditionals and quoted/compound work requests.
  let t = message.trim().replace(/[.!?]+$/, '').trim()
  if (!t || t.includes('\n') || /\b(?:don['’]?t|do not|not|never|without|if|should|how|why|what|explain|compare|mat|nahi|nahin|nhi|disconnect|remove)\b/i.test(t)) return null
  t = t.replace(/^(?:(?:bro|bhai|yaar|please|kindly)[,\s]+)*/i, '')
  const direct = /^(?:(?:can|could|would|will) you\s+|(?:i want|i need) to\s+|(?:help me|mujhe|mery liye|mere liye)\s+)?(?:please\s+)?(?:connect|reconnect|link)\s+(?:to\s+)?(.+)$/i.exec(t)
  const reverse = /^(.+?)\s+(?:ko\s+)?(?:connect|reconnect|link)\s+(?:kar\s*(?:do|de|ke do|den|wa do)|kr\s*(?:do|de)|kardo|karde|kro|karo|krdo|krde|kr dena|please)$/i.exec(t)
  if (!direct && !reverse) return null
  const target = (direct?.[1] ?? reverse?.[1] ?? '')
    .replace(/^(?:(?:my|our|mera|meri|mere|hamara|hamari|the|mujhe)\s+)+/i, '')
    .replace(/\s+(?:to|with|in|on)\s+(?:my\s+)?(?:genius|zedue|(?:crm\s+)?workspace|crm)$/i, '')
    .replace(/\s+(?:for me|for us|please|kindly|mujhe|mere liye|kar\s*(?:do|de|ke do)|kardo|karo|krdo|kro)$/i, '')
    .replace(/\s+(?:app|account|integration)$/i, '')
    .trim()
  // Mention syntax is deliberately limited to one exact slug, including unknown mentions.
  const exactMention = /^@([a-z0-9_]+)$/i.exec(target)
  if (exactMention) {
    const app = apps.find((a) => a.slug === exactMention[1].toLowerCase())
    return app ? { kind: 'app', slug: app.slug } : { kind: 'clarify' }
  }
  const needle = normalized(target)
  const hits = needle && apps.filter((a) => [a.slug, a.name, ...(aliases[a.slug] ?? [])].some((name) => normalized(name) === needle))
  if (hits && hits.length === 1) return { kind: 'app', slug: hits[0].slug }
  // A relational CRM instruction (link Ali to Acme) is not an OAuth connection request.
  if (/\blink\b/i.test(t) && /\b(?:to|with|into|ke sath|ke saath)\b/i.test(target)) return null
  return { kind: 'clarify' }
}

export interface AppConnectAction { slug: string; workspaceId: string; /** Exact interrupted request, only for a card created by a blocked action. */ resumeMessage?: string }
/** A server-issued suggestion is metadata, never a grant to connect or execute. */
export function connectionSuggestions(error:unknown):string[]{
  if(!(error instanceof ApiFailure)||error.code!=='not_connected'||!Array.isArray(error.data?.connectSlugs))return []
  const candidates:unknown[]=error.data.connectSlugs
  return [...new Set(candidates.filter((v):v is string=>typeof v==='string'&&!!knownConnectionApp(v)))].slice(0,8)
}
export const knownConnectionApp = (slug: string) => apps.find((a) => a.slug === slug)
export const isAppConnectAction = (v: unknown): v is AppConnectAction => {
  if (!v || typeof v !== 'object') return false
  const a = v as Partial<AppConnectAction>
  return typeof a.slug === 'string' && !!knownConnectionApp(a.slug) && typeof a.workspaceId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(a.workspaceId) && (a.resumeMessage === undefined || (typeof a.resumeMessage === 'string' && !!a.resumeMessage.trim() && a.resumeMessage.length <= 4000))
}
interface Connections { configured: boolean; enabled: string[]; accounts: { slug: string; status: string }[]; availability: Record<string, 'ready' | 'needs_setup' | 'unavailable'> | null }
export type ConnectPreview = { kind: 'ready'; text: string; action: AppConnectAction } | { kind: 'connected' | 'blocked'; text: string }
export async function previewAppConnections(ws:string, slugs:string[]):Promise<ConnectPreview[]> {
  const unique=[...new Set(slugs)].filter(s=>!!knownConnectionApp(s)).slice(0,8)
  if(!unique.length)return []
  const d=await api<Connections>('/api/integrations/genius',{method:'POST',body:{workspaceId:ws,op:'list'}})
  return unique.map(slug=>connectionPreview(ws,slug,d))
}
export async function previewAppConnection(ws:string,slug:string):Promise<ConnectPreview>{
  if(!knownConnectionApp(slug))return {kind:'blocked',text:'Choose one exact supported app from Integrations → Genius MCP.'}
  return (await previewAppConnections(ws,[slug]))[0]
}
function connectionPreview(ws:string,slug:string,d:Connections):ConnectPreview {
  const app=knownConnectionApp(slug)!
  if (!d.configured) return { kind: 'blocked', text: 'App connections are not configured on this server. An administrator needs to set up Genius MCP first.' }
  if (!Array.isArray(d.enabled) || !Array.isArray(d.accounts)) return { kind: 'blocked', text: 'I could not verify app availability. Try again.' }
  if (!d.enabled.includes(slug)) return { kind: 'blocked', text: `${app.name} is not enabled for this workspace. Ask your administrator.` }
  if (d.accounts.some((a) => a.slug === slug && a.status === 'ACTIVE')) return { kind: 'connected', text: `${app.name} is already connected in this workspace. You can use it in Genius now.` }
  const available = d.availability?.[slug]
  if (available === 'unavailable') return { kind: 'blocked', text: `${app.name} is not currently available through Genius MCP.` }
  if (available === 'needs_setup') return { kind: 'blocked', text: `${app.name} needs administrator authorization setup before it can be connected.` }
  if (available !== 'ready') return { kind: 'blocked', text: `I could not verify whether ${app.name} is available to connect. Try again or check Integrations → Genius MCP.` }
  return { kind: 'ready', text: `Connect ${app.name} to this workspace. Choose Connect below to open its authorization flow. You control what access you grant. Nothing has been connected yet.`, action: { slug, workspaceId: ws } }
}

export type ResumeResult = { status: 'resumed'; threadId: string; message: string; provider: string } | { status: 'pending'; provider: string; threadId: string } | { status: 'expired' | 'used' | 'cancelled' | 'not_found' }
/** After returning from authorization: the server checks this person's fresh connection and hands back the waiting request, once. */
export const resumeAfterConnect = (workspaceId: string, resume: string, discussOnly: boolean) => api<ResumeResult>('/api/integrations/genius', { method: 'POST', body: { workspaceId, op: 'resume', resume, discussOnly } })
export const cancelResume = (workspaceId: string, resume: string) => api<{ status: string }>('/api/integrations/genius', { method: 'POST', body: { workspaceId, op: 'cancel_resume', resume } })

/** Called only by the real button. Confirm current workspace/mode again after every asynchronous read. */
export async function startAppConnection(action: AppConnectAction, allowed: () => boolean, chatReturn?: { threadId?: string }): Promise<{ redirect?: string; message: string; connected?: boolean }> {
  if (!isAppConnectAction(action) || !allowed()) return { message: 'This connection is not available in the current workspace or mode.' }
  const p = await previewAppConnection(action.workspaceId, action.slug)
  if (!allowed()) return { message: 'The workspace or mode changed. No connection was started.' }
  if (p.kind !== 'ready') return { message: p.text, ...(p.kind === 'connected' ? { connected: true } : {}) }
  try {
    const { redirect } = await api<{ redirect: string }>('/api/integrations/genius', { method: 'POST', body: { workspaceId: action.workspaceId, op: 'connect', slug: action.slug, ...(chatReturn ? { chatReturn } : {}) } })
    if (!allowed()) return { message: 'The workspace or mode changed. The authorization page was not opened.' }
    const u = new URL(redirect)
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !['app.composio.dev', 'backend.composio.dev', 'mcp.composio.dev', 'connect.composio.dev'].includes(u.hostname)) return { message: 'Unexpected authorization address. Try again from Integrations.' }
    return { redirect: u.href, message: 'Opening the secure authorization page…' }
  } catch (e) {
    // A concurrent connection may have won after the list check; the server remains authoritative.
    if (e instanceof ApiFailure && e.code === 'already_connected') return { message: `${knownConnectionApp(action.slug)!.name} is already connected in this workspace.`, connected: true }
    throw e
  }
}

/** Current account status is shared by all cards for ONE signed-in person/workspace.
 * A callback parameter is never evidence of a connection; only this authenticated
 * server read may make an old card Connected. One flight per scope also avoids
 * N catalogue/tool calls for N saved cards when a chat is restored.
 */
type StatusSnapshot = { phase: 'unknown' | 'checking' | 'verified' | 'failed'; active: ReadonlySet<string> }
const unknown: StatusSnapshot = { phase: 'unknown', active: new Set() }
type StatusScope = { snapshot: StatusSnapshot; listeners: Set<() => void>; pending?: Promise<StatusSnapshot>; stop?: () => void }
const statuses = new Map<string, StatusScope>()
const keyOf = (ws: string, user: string) => JSON.stringify([user, ws])
function scopeFor(ws: string, user: string): StatusScope {
  const key = keyOf(ws, user)
  const old = statuses.get(key)
  if (old) return old
  // Drop inactive history, never evict a scope with mounted cards or a request in flight.
  for (const [k, v] of statuses) if (statuses.size >= 24 && !v.listeners.size && !v.pending) statuses.delete(k)
  const value: StatusScope = { listeners: new Set(), snapshot: unknown }
  statuses.set(key, value)
  return value
}
function publish(scope: StatusScope, snapshot: StatusSnapshot) {
  scope.snapshot = snapshot
  scope.listeners.forEach(f => f())
}
export function refreshConnectionStatus(ws: string, user: string): Promise<StatusSnapshot> {
  const entry = scopeFor(ws, user)
  if (entry.pending) return entry.pending
  const signedIn = () => useAuthStore.getState().status === 'signedIn' && useAuthStore.getState().userId === user
  if (!signedIn()) return Promise.resolve(unknown)
  // Keep the last verified button stable during a refresh; a failed or
  // disconnected response removes it rather than claiming old state forever.
  publish(entry, { phase: 'checking', active: entry.snapshot.active })
  entry.pending = api<Pick<Connections,'configured'|'enabled'|'accounts'>>('/api/integrations/genius',{method:'POST',body:{workspaceId:ws,op:'status'}})
    .then(d => {
      if (!signedIn()) { publish(entry, unknown); return unknown }
      if (typeof d.configured !== 'boolean' || !Array.isArray(d.enabled) || !Array.isArray(d.accounts)) throw Error('Invalid connection status')
      const next: StatusSnapshot = { phase:'verified', active:new Set(d.configured ? d.accounts.filter(a=>a?.status==='ACTIVE' && d.enabled.includes(a.slug) && !!knownConnectionApp(a.slug)).map(a=>a.slug) : []) }
      publish(entry,next)
      return next
    }).catch(() => {
      const next: StatusSnapshot = { phase:'failed',active:new Set() }
      publish(entry,next); return next
    }).finally(() => { entry.pending=undefined })
  return entry.pending
}
export function useAppConnectionStatus(ws: string | undefined) {
  const user = useAuthStore(s => s.status==='signedIn' ? s.userId : undefined)
  const scope = useMemo(() => ws && user ? scopeFor(ws,user) : undefined, [ws,user])
  const subscribe = useCallback((listener: () => void) => {
    if (!scope || !ws || !user) return () => {}
    scope.listeners.add(listener)
    if (scope.listeners.size===1) {
      // A restored card or browser history return is a fresh check. On subsequent
      // tabs/focus events, verify instead of relying on stale connection state.
      const refresh=()=>{ void refreshConnectionStatus(ws,user) }
      const visible=()=>{if(document.visibilityState==='visible')refresh()}
      window.addEventListener('focus',refresh)
      window.addEventListener('pageshow',refresh)
      document.addEventListener('visibilitychange',visible)
      scope.stop=()=>{window.removeEventListener('focus',refresh);window.removeEventListener('pageshow',refresh);document.removeEventListener('visibilitychange',visible)}
      refresh()
    }
    return () => {
      scope.listeners.delete(listener)
      if (!scope.listeners.size) {scope.stop?.();scope.stop=undefined}
    }
  }, [scope,ws,user])
  const snapshot = useSyncExternalStore(subscribe,()=>scope?.snapshot??unknown,()=>unknown)
  return { ...snapshot, user, refresh:()=>ws&&user?refreshConnectionStatus(ws,user):Promise.resolve(unknown) }
}
