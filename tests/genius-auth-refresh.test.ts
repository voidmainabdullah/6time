import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * How often the session is really renewed, counted at the network with the REAL sign-in library (nothing of supabase-js is mocked). Every
 * renewal replaces the refresh token and holds up what waits for it, so requests that need one at the same time must share it.
 */
vi.mock('#/genius/supabaseConfig', async (orig) => ({ ...(await orig<object>()), getSupabaseConfig: () => ({ configured: true, url: 'https://x.supabase.co', anonKey: 'k', missing: [] }) }))

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (n: number, exp: number) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u1', exp, n })}.c2lnbmF0dXJl`
const session = (n: number, inS: number) => { const exp = Math.floor(Date.now() / 1000) + inS; return { access_token: jwt(n, exp), refresh_token: `r${n}`, token_type: 'bearer', expires_in: inS, expires_at: exp, user: { id: 'u1', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' } } }
const KEY = 'sb-x-auth-token'
const mem = new Map<string, string>()
const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const good = new Set<string>()
let renewals = 0, tokenCall: () => Promise<Response>
const calls: string[] = []
/** our own API: refuses every token but the good one, each answer a little later than the one before (as separate server starts do) */
const net = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.includes('/auth/v1/token')) { renewals++; return tokenCall() }
  if (url.includes('/auth/v1/')) return Response.json({})
  const n = calls.push(url)
  await wait(n * 15)
  // like the real service, a renewal does not end the access tokens handed out before it
  return good.has((new Headers(init?.headers).get('authorization') ?? '').slice(7)) ? Response.json({ ok: true }) : Response.json({ ok: false, code: 'unauthorized' }, { status: 401 })
})
async function start(stored: object) {
  mem.set(KEY, JSON.stringify(stored))
  const m = await import('#/genius/auth/authStore')
  await m.useAuthStore.getState().init()
  return { ...m, ...(await import('#/lib/api')) }
}
beforeEach(() => {
  vi.resetModules(); mem.clear(); good.clear(); calls.length = 0; renewals = 0
  tokenCall = async () => { await wait(20); const s = session(100 + renewals, 3600); good.add(s.access_token); return Response.json(s) }
  vi.stubGlobal('window', { localStorage: storage, sessionStorage: storage, location: { assign: vi.fn(), origin: 'https://x', href: 'https://x/' }, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  // the library stores the session only where there is a document
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('localStorage', storage); vi.stubGlobal('fetch', net)
})
afterEach(() => vi.unstubAllGlobals())

describe('one renewal for everything that needs it', () => {
  it('a good session is reused: many requests, no renewal', async () => {
    const s = session(1, 3600); good.add(s.access_token)
    const { api } = await start(s)
    await Promise.all(Array.from({ length: 6 }, (_, i) => api(`/api/a${i}`)))
    expect(renewals).toBe(0)
  })
  it('an expired session (a tab left idle): six requests at once share one renewal', async () => {
    // no init(): it would renew on its own first, and this is about the requests
    mem.set(KEY, JSON.stringify(session(2, -60)))
    const { api } = await import('#/lib/api')
    await Promise.all(Array.from({ length: 6 }, (_, i) => api(`/api/b${i}`)))
    expect(renewals).toBe(1)
  })
  it('six requests whose token is refused one after the other share one renewal: the later ones use the token the first one got', async () => {
    const { api } = await start(session(1, 3600)) // looks valid here, the server refuses it
    await Promise.all(Array.from({ length: 6 }, (_, i) => api(`/api/c${i}`)))
    expect(renewals).toBe(1)
  })
  it('a token refused again after a renewal is a refusal: it is not renewed in a circle', async () => {
    const { api } = await start(session(1, 3600))
    tokenCall = async () => Response.json(session(100 + renewals, 3600))
    await expect(api('/api/d')).rejects.toMatchObject({ status: 401 })
    expect(renewals).toBe(1)
  })
  it('the library takes no browser-wide lock, so another tab cannot hold a message up', async () => {
    const request = vi.fn()
    vi.stubGlobal('navigator', { locks: { request } })
    const s = session(1, 3600); good.add(s.access_token)
    const { api } = await start(s)
    await api('/api/e')
    expect(request).not.toHaveBeenCalled()
  })
})
