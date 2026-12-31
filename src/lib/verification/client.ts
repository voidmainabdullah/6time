import { api } from '#/lib/api'
import { useAuthStore } from '#/genius/auth/authStore'
import type { Field, Module } from '#/types'

export type VerificationKind = 'email' | 'website' | 'company'
export type VerificationProvider = 'zedue' | 'hunter' | 'zerobounce' | 'apollo' | 'linkedin'
export type VerificationStatus = 'verified' | 'domain_valid' | 'invalid' | 'unreachable' | 'unknown' | 'mismatch' | 'error' | 'pending' | 'unchecked'
export interface VerificationItem {
  recordId: string
  fieldId: string
  value: string
  kind: VerificationKind
  provider: VerificationProvider
  status: VerificationStatus
  detail: string
  checkedAt?: string
  faviconUrl?: string
  canonicalName?: string
}
export interface VerificationSettings {
  settings: {kind: VerificationKind; provider: VerificationProvider; automatic: boolean; reconfirmRequired?: boolean }[]
  providers: {kind: VerificationKind; provider: VerificationProvider; connected: boolean}[]
  canManageSettings?: boolean
  canVerify?: boolean
  dailyPaidLimit?: number
}
export interface VerificationTarget { workspaceId: string; recordId: string; fieldId: string }
export const VERIFICATION_ROUTE = '/api/crm/verification'

export const PROVIDER_LABEL: Record<VerificationProvider, string> = {
  zedue: 'Zedue AI', hunter: 'Hunter', zerobounce: 'ZeroBounce', apollo: 'Apollo', linkedin: 'LinkedIn',
}
export const PROVIDERS: Record<VerificationKind, VerificationProvider[]> = {
  email: ['zedue', 'hunter', 'zerobounce', 'apollo'],
  website: ['zedue'],
  company: ['zedue', 'linkedin'],
}
export function verificationKind(field: Field, module: Module): VerificationKind | undefined {
  if (field.sensitive || field.calculated || field.formulaSpec) return
  if (field.type === 'email' || field.type === 'website') return field.type
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (['shortText','longText'].includes(field.type) && (
    [field.name, field.label].some(s => ['company', 'companyname', 'organization', 'organizationname', 'organisation', 'organisationname', 'businessname'].includes(norm(s))) ||
    norm(field.label) === 'name' && ['company','companies','organizations','organisations','businesses','accounts'].includes(norm(module.name))
  )) return 'company'
}
export function itemForValue(item: VerificationItem | undefined, target: VerificationTarget, value: unknown, kind: VerificationKind): VerificationItem | undefined {
  return item && item.recordId === target.recordId && item.fieldId === target.fieldId && item.kind === kind && typeof value === 'string' && item.value === value.trim() ? item : undefined
}
export function isVerified(item: VerificationItem | undefined): boolean {
  // The native email verifier only establishes DNS/domain validity.
  return item?.status === 'verified' && (
    item.kind === 'website' && item.provider === 'zedue' ||
    item.kind === 'company' && item.provider === 'linkedin' ||
    item.kind === 'email' && ['hunter','zerobounce','apollo'].includes(item.provider)
  )
}

type Waiter = { target: VerificationTarget; resolve: (item: VerificationItem | undefined) => void; reject: (error: unknown) => void }
const batches = new Map<string, Waiter[]>()
/** Visible rows are grouped into bounded status batches, never one request per cell.
 * No retained PII cache survives a permission / session change; the server reauthorizes every batch. */
export function queueVerificationStatus(userId: string, target: VerificationTarget): Promise<VerificationItem | undefined> {
  const scope = JSON.stringify([userId, target.workspaceId])
  return new Promise((resolve, reject) => {
    const queued = batches.get(scope)
    const waiter = { target, resolve, reject }
    if (queued) queued.push(waiter)
    else {
      batches.set(scope, [waiter])
      setTimeout(() => void flush(scope, userId, target.workspaceId), 16)
    }
  })
}
async function flush(scope: string, userId: string, workspaceId: string) {
  const waiters = batches.get(scope) ?? []
  batches.delete(scope)
  const unique = new Map<string, { recordId: string; fieldId: string }>()
  const key = (t: {recordId: string; fieldId: string}) => JSON.stringify([t.recordId, t.fieldId])
  for (const {target: {recordId, fieldId}} of waiters) unique.set(key({recordId, fieldId}), {recordId, fieldId})
  const items = [...unique.values()]
  const current = () => useAuthStore.getState().userId === userId && useAuthStore.getState().status === 'signedIn'
  const result = new Map<string, VerificationItem>()
  try {
    for (let i = 0; i < items.length; i += 50) {
      if (!current()) throw new Error('Your session changed. Please reload.')
      const body = {op: 'status', workspaceId, items: items.slice(i, i + 50)}
      const response = await api<{items: VerificationItem[]}>(VERIFICATION_ROUTE, {body})
      for (const item of response.items) if (unique.has(key(item))) result.set(key(item), item)
    }
    if (!current()) throw new Error('Your session changed. Please reload.')
    for (const waiter of waiters) waiter.resolve(result.get(key(waiter.target)))
  } catch (e) {
    for (const waiter of waiters) waiter.reject(e)
  }
}
export const fetchVerificationSettings = (workspaceId: string) =>
  api<VerificationSettings>(VERIFICATION_ROUTE, {body: {op: 'settings', workspaceId}})
export const updateVerificationSettings = (workspaceId: string, kind: VerificationKind, provider: VerificationProvider, automatic: boolean) =>
  api<VerificationSettings>(VERIFICATION_ROUTE, {body: {op: 'updateSettings', workspaceId, kind, provider, automatic}})
export const verifyField = ({workspaceId, recordId, fieldId}: VerificationTarget, provider: VerificationProvider) =>
  api<{item: VerificationItem}>(VERIFICATION_ROUTE, {body: {op: 'verify', workspaceId, recordId, fieldId, provider}})

const listeners = new Map<string, Set<() => void>>()
const eventKey = (userId: string, target: VerificationTarget) => JSON.stringify([userId, target.workspaceId, target.recordId, target.fieldId])
const workspaceKey = (userId: string, workspaceId: string) => JSON.stringify([userId, workspaceId])
function watch(key: string, callback: () => void) {
  const set = listeners.get(key) ?? new Set()
  set.add(callback)
  listeners.set(key, set)
  return () => {set.delete(callback); if (!set.size) listeners.delete(key)}
}
export function watchVerification(userId: string, target: VerificationTarget, callback: () => void) {
  const offRecord = watch(eventKey(userId,target),callback)
  const offWorkspace = watch(workspaceKey(userId,target.workspaceId),callback)
  return () => {offRecord();offWorkspace()}
}
export function refreshVerification(userId: string, target: VerificationTarget) {
  listeners.get(eventKey(userId,target))?.forEach(fn => fn())
}
export function refreshWorkspaceVerification(userId: string, workspaceId: string) {
  listeners.get(workspaceKey(userId,workspaceId))?.forEach(fn => fn())
}

/** Never render arbitrary provider URLs or raw SVG. The native server returns bounded raster icon bytes. */
export function verifiedFavicon(item: VerificationItem | undefined): string | undefined {
  if (!item || item.kind !== 'website' || !isVerified(item) || item.provider !== 'zedue') return
  const src = item.faviconUrl
  if (!src || src.length > 24_600) return
  const match = /^data:image\/(png|x-icon|vnd\.microsoft\.icon|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(src)
  if (!match) return
  try {
    const b = atob(match[2])
    const sig = (...numbers: number[]) => numbers.every((n,i) => b.charCodeAt(i) === n)
    const type = match[1]
    const matches = type === 'png' ? sig(137,80,78,71,13,10,26,10)
      : type === 'jpeg' ? sig(255,216,255)
      : type === 'gif' ? /^GIF8[79]a/.test(b)
      : type === 'webp' ? b.startsWith('RIFF') && b.slice(8,12) === 'WEBP'
      : sig(0,0,1,0) || sig(0,0,2,0)
    if (matches && b.length >= 16) return src
  } catch { /* malformed base64 */ }
}
