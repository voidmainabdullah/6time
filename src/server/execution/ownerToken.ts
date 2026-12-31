import { createClient } from '@supabase/supabase-js'
import { readServerEnv } from '#/genius/server/env'
import { JWT_TTL_SECONDS, signOwnerJwt } from '#/genius/turn/intake'
import { adminClient } from '#/server/context'
import type { ServerConfig } from '#/server/env'
import { setupRequired } from '#/server/http'

export interface TokenDeps {
  /** the owner's email, from the auth admin API */
  ownerEmail(userId: string): Promise<string | null>
  /** a one-time token hash for that email (no email is sent) */
  magicLinkHash(email: string): Promise<string | null>
  /** exchanges the hash for a session signed by the project's CURRENT key; returns the access token and whose it is */
  verify(hash: string): Promise<{ accessToken: string; userId: string } | null>
  /** legacy fallback: an HS256 secret that still verifies on projects that have not revoked it */
  legacySecret?: string
}

/**
 * A short-lived token for the OWNER, so the database keeps enforcing that owner's own permissions. Preferred: a real session from the
 * auth admin API (works with Supabase's new JWT signing keys, needs no JWT secret). Fallback: a token signed with the legacy secret.
 */
export async function mintOwnerToken(source: { id: string; owner_user_id: string }, d: TokenDeps): Promise<string> {
  try {
    const email = await d.ownerEmail(source.owner_user_id)
    const hash = email ? await d.magicLinkHash(email) : null
    const session = hash ? await d.verify(hash) : null
    if (session) {
      if (session.userId !== source.owner_user_id) throw new Error('minted session is not the source owner')
      return session.accessToken
    }
  } catch (e) {
    if (!d.legacySecret) throw e
  }
  if (!d.legacySecret) throw setupRequired(['SUPABASE_SERVICE_ROLE_KEY'])
  return signOwnerJwt({ secret: d.legacySecret, userId: source.owner_user_id, sourceId: source.id })
}


export function liveTokenDeps(config: ServerConfig): TokenDeps {
  const admin = adminClient(config)
  const plain = () => createClient(config.supabaseUrl, config.anonKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })
  return {
    legacySecret: (readServerEnv().SUPABASE_JWT_SECRET ?? '').trim() || undefined,
    ownerEmail: async (id) => (await admin.auth.admin.getUserById(id)).data.user?.email ?? null,
    magicLinkHash: async (email) => (await admin.auth.admin.generateLink({ type: 'magiclink', email })).data.properties?.hashed_token ?? null,
    verify: async (hash) => {
      const r = await plain().auth.verifyOtp({ token_hash: hash, type: 'magiclink' })
      return r.data.session && r.data.user ? { accessToken: r.data.session.access_token, userId: r.data.user.id } : null
    },
  }
}
export { JWT_TTL_SECONDS }
