import { bearerToken, verifyAccessToken } from '#/genius/server/auth'
import { userClient } from '#/server/context'
import { missingForAuth, primeRuntimeConfig, readConfig, type ServerConfig } from '#/server/env'
import { ApiError, setupRequired } from '#/server/http'
import { CrmRepository } from './repository'

/**
 * Request context for CRM data. Fails closed: no token, a token Supabase does not accept, or an auth service that cannot be
 * reached all stop the request before any data is touched. The user id comes from Supabase's answer about the token, never from
 * the request. The repository talks to Postgres with the user's own JWT (anon key + bearer), so this path does not need, and
 * never uses, the service-role key.
 */
export interface CrmCtx {
  config: ServerConfig
  userId: string
  email?: string
  repo: CrmRepository
}

/** measures a step of the request (turnTiming.ts) */
export type Clock = <T>(name: 'config' | 'auth', p: Promise<T>) => Promise<T>

export async function requireCrmUser(request: Request, cfg?: ServerConfig, f: typeof fetch = fetch, clock: Clock = (_n, p) => p): Promise<CrmCtx> {
  // where the sign-in service is comes from the deployment only, never from the owner's stored settings (registry.ts), so the session is
  // checked while those settings are read instead of after them
  const base = cfg ?? readConfig()
  const missing = missingForAuth(base)
  if (missing.length) throw setupRequired(missing)
  const token = bearerToken(request.headers.get('authorization'))
  const [auth] = await Promise.all([clock('auth', verifyAccessToken(token, { url: base.supabaseUrl, key: base.anonKey }, f)), cfg ? undefined : clock('config', primeRuntimeConfig())])
  const config = cfg ?? readConfig()
  if (!auth.ok) {
    if (auth.reason === 'unavailable') throw new ApiError(503, 'auth_unavailable', 'Could not verify your session right now. Please try again.', { details: {} })
    throw new ApiError(401, 'unauthorized', 'Please sign in again.', { details: {} })
  }
  return { config, userId: auth.userId, email: auth.email, repo: new CrmRepository(userClient(config, token!), auth.userId) }
}
