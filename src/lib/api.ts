import { getSupabase, isSupabaseConfigured, renewSession, SessionWaitError, sessionToken } from '#/genius/auth/authStore'

/** Error from one of our /api routes. `code` is the stable machine code from the server (see server/http.ts). */
export class ApiFailure extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public data: Record<string, any> = {},
  ) {
    super(message)
  }
  get setupRequired() { return this.code === 'setup_required' || this.code === 'ai_not_configured' }
}

const FRIENDLY: Record<string, string> = {
  unauthorized: 'Your session has ended. Please sign in again.',
  forbidden: 'You do not have access to that.',
  feature_unavailable: 'That feature is not included in your plan.',
  insufficient_credits: 'You do not have enough credits for that.',
  quota_exceeded: 'You have run out of storage space.',
  limit_reached: 'You have reached the limit for your plan.',
  rate_limited: 'Too many requests. Wait a few seconds and try again.',
}

/** sends once; after a 401, renews the session and sends once more. Only a session that is really over signs the person out: a sign-in service that cannot be reached does not. */
async function withSession(send: (token: string | undefined) => Promise<Response>, onRefused?: () => void): Promise<Response> {
  try {
    const token = await sessionToken()
    const res = await send(token)
    if (res.status !== 401 || !isSupabaseConfigured()) return res
    onRefused?.()
    const s = await renewSession(token)
    if (s === 'renewed') return await send(await sessionToken())
    if (s === 'unavailable') throw new SessionWaitError()
    void getSupabase().auth.signOut()
    return res
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    if (e instanceof SessionWaitError) throw new ApiFailure(503, 'auth_unavailable', 'Could not verify your session right now. Please try again.')
    throw new ApiFailure(0, 'network', 'Could not reach the server. Check your connection and try again.')
  }
}

/** Authenticated JSON call. Refreshes an expired token once; if the session is really gone, signs the user out (they see "session expired"). */
export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; form?: FormData; signal?: AbortSignal } = {}): Promise<T> {
  const send = async (token: string | undefined) => {
    const headers: Record<string, string> = {}
    if (token) headers.authorization = `Bearer ${token}`
    let body: BodyInit | undefined
    if (opts.form) body = opts.form
    else if (opts.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(opts.body)
    }
    // never serve an account / owner / credits response from the browser HTTP cache: a saved change must show on the next read
    return fetch(path, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body, signal: opts.signal, cache: 'no-store' })
  }
  const res = await withSession(send)
  let data: Record<string, any> = {}
  try {
    data = await res.json()
  } catch {
    /* non-JSON body */
  }
  if (!res.ok || data.ok === false) {
    const code = String(data.code ?? (res.status === 401 ? 'unauthorized' : res.status === 403 ? 'forbidden' : 'error'))
    throw new ApiFailure(res.status, code, String(data.message ?? FRIENDLY[code] ?? 'Something went wrong. Please try again.'), data)
  }
  return data as T
}

/**
 * Authenticated POST whose answer is READ AS IT ARRIVES (newline-delimited JSON events). Same sign-in handling as `api`: an expired token
 * is refreshed once. Returns the live Response; a non-2xx answer is turned into the usual ApiFailure before any body is read.
 */
export async function apiStream(path: string, body: unknown, signal?: AbortSignal, o: { headers?: Record<string, string>; /** the session is ready and the request leaves the browser now */ onSent?: () => void; /** the server refused the token: it is renewed and the request sent once more */ onRefused?: () => void } = {}): Promise<Response> {
  const res = await withSession(async (token) => {
    // pressing Stop while the session was being renewed: nothing is sent
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
    const headers: Record<string, string> = { ...o.headers, 'content-type': 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    o.onSent?.()
    return fetch(path, { method: 'POST', headers, body: JSON.stringify(body), signal, cache: 'no-store' })
  }, o.onRefused)
  if (!res.ok) {
    let data: Record<string, any> = {}
    try { data = await res.json() } catch { /* non-JSON body */ }
    const code = String(data.code ?? (res.status === 401 ? 'unauthorized' : res.status === 403 ? 'forbidden' : 'error'))
    throw new ApiFailure(res.status, code, String(data.message ?? FRIENDLY[code] ?? 'Something went wrong. Please try again.'), data)
  }
  return res
}

/** Public (no auth) JSON call, e.g. the pricing page. */
export async function publicApi<T = any>(path: string, opts: { signal?: AbortSignal } = {}): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, { cache: 'no-store', signal: opts.signal })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new ApiFailure(0, 'network', 'Could not reach the server. Check your connection and try again.')
  }
  let data: Record<string, any> = {}
  try {
    data = await res.json()
  } catch {
    /* ignore */
  }
  if (!res.ok || data.ok === false) throw new ApiFailure(res.status, String(data.code ?? 'error'), String(data.message ?? 'Something went wrong. Please try again.'), data)
  return data as T
}

export const errorMessage = (e: unknown) => (e instanceof ApiFailure ? e.message : e instanceof Error ? e.message : 'Something went wrong.')

/** what kind of failure it was, so the message, the retry policy and the diagnostics fit it */
export type FailureKind =
  | 'network' | 'interrupted' | 'session_expired' | 'forbidden' | 'not_found' | 'route_missing' | 'rate_limited' | 'server' | 'transient'
  | 'setup_required' | 'auth_unavailable' | 'ai_provider' | 'timeout' | 'database' | 'validation' | 'conflict' | 'unknown'

export interface FailureInfo {
  kind: FailureKind
  /** HTTP status (0: no answer reached the browser) */
  status: number
  /** the stable machine code, for diagnostics */
  code: string
  /** what to tell the person: plain words, no internals, no secrets */
  message: string
  /** a manual "Try again" can help */
  retryable: boolean
  /** safe to repeat automatically (with the same request id) before anything was shown */
  autoRetry: boolean
  traceId?: string
  turnId?: string
  requestId?: string
}

/** a few words for the activity rail, next to the step that stopped */
export const FAILURE_SHORT: Record<FailureKind, string> = {
  network: 'could not reach the server', interrupted: 'connection dropped', session_expired: 'session expired', forbidden: 'not allowed', not_found: 'not found',
  route_missing: 'service route missing', rate_limited: 'rate limited', server: 'server error', transient: 'server temporarily unavailable', setup_required: 'setup required',
  auth_unavailable: 'sign-in service unavailable', ai_provider: 'AI model unavailable', timeout: 'timed out', database: 'database error', validation: 'request not accepted',
  conflict: 'still in progress', unknown: 'failed',
}

const SETUP_CODES = new Set(['setup_required', 'ai_not_configured', 'database_not_ready', 'signing_not_configured'])
const AI_CODES = new Set(['ai_provider_error', 'ai_unavailable', 'ai_busy', 'ai_rejected', 'ai_truncated', 'provider_error'])
const DB_CODES = new Set(['db_error', 'db_timeout', 'storage_error', 'run_store_error', 'approval_store_unavailable'])
const VALIDATION_CODES = new Set(['validation_failed', 'bad_request', 'proposal_invalid', 'plan_invalid', 'no_plan', 'too_large', 'unknown_capability', 'needs_clarification'])
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)

/**
 * One reading of any error from a Genius request. 401, 403, 404, 429, 5xx, a dropped stream, setup, auth and provider failures are
 * told apart; the machine code and trace id are kept for the details view. Only connection-level failures repeat on their own.
 */
export function classifyFailure(e: unknown): FailureInfo {
  if (!(e instanceof ApiFailure)) return { kind: 'unknown', status: 0, code: 'client_error', message: 'Something went wrong in the app. Nothing was changed.', retryable: true, autoRetry: false }
  const d = e.data ?? {}
  const ids = { traceId: str(d.traceId) ?? str(d.details?.traceId), turnId: str(d.turnId) ?? str(d.details?.turnId), requestId: str(d.requestId) }
  const info = (kind: FailureKind, message: string, retryable: boolean, autoRetry = false): FailureInfo => ({ kind, status: e.status, code: e.code, message, retryable, autoRetry, ...ids })
  const { status, code } = e
  if (code === 'stream_truncated' || code === 'stream_stalled') return info('interrupted', 'The connection dropped before the answer was complete.', true, true)
  if (code === 'ai_interrupted') return info('interrupted', 'The answer was cut off before it was finished. Nothing was changed.', true)
  if (SETUP_CODES.has(code)) return info('setup_required', 'Genius is not fully set up on the server yet, so this could not run. An administrator needs to finish the configuration. Nothing was changed.', false)
  if (code === 'auth_unavailable') return info('auth_unavailable', 'Your session could not be verified just now (the sign-in service did not answer). Nothing was changed.', true, true)
  if (status === 0) return info('network', 'Could not reach the server. Check your connection. Nothing was changed.', true, true)
  if (status === 401) return info('session_expired', 'Your session has expired. Sign in again, then send this once more. Nothing was changed.', false)
  if (status === 403) return info('forbidden', code === 'policy_denied' && e.message ? `${e.message.replace(/[.\s]+$/, '')}. Nothing was changed.` : 'You do not have permission to do this in this workspace. Nothing was changed.', false)
  if (code === 'ai_timeout' || code === 'deadline_exceeded') return info('timeout', code === 'ai_timeout' ? 'The AI model took too long to answer. Nothing was changed.' : 'This took too long and was stopped before it finished. Nothing further will run for it.', true)
  if (AI_CODES.has(code)) return info('ai_provider', 'The AI model could not answer right now. Nothing was changed.', true)
  if (DB_CODES.has(code)) return info('database', 'The database did not respond as expected, so this could not finish. Nothing was changed.', true)
  if (status === 429) return info('rate_limited', 'Too many requests in a short time. Wait a few seconds, then try again.', true)
  if (status === 404) return code === 'error' || code === 'not_found' ? info('route_missing', 'The Genius service was not found on the server (it may be updating). Try again in a minute.', true) : info('not_found', e.message || 'That could not be found.', false)
  if (status === 409) return info('conflict', code === 'turn_in_progress' ? 'This request is still being processed. Try again in a moment to see its result.' : e.message || 'This conflicts with a change made meanwhile.', code === 'turn_in_progress')
  if (code === 'verification_failed') return info('server', 'The change ran but could not be confirmed by reading it back. Check History before trying again.', false)
  if (status === 400 || status === 422 || VALIDATION_CODES.has(code)) return info('validation', e.message || 'That request could not be understood.', false)
  if (status === 502 || status === 503 || status === 504) return info('transient', 'The server is temporarily unavailable. Nothing was changed.', true, status !== 504)
  if (status >= 500) return info('server', 'Something went wrong on the server. Nothing was changed.', true)
  return info('unknown', e.message || 'Something went wrong. Nothing was changed.', e.data?.retryable === true)
}
