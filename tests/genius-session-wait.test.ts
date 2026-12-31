import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The time before a message leaves the browser, and the server's own checks: each has a limit, can be told apart from the model's time, and
 * fails in a way the person can act on. Fake timers: no test waits for real.
 */
const auth = { getSession: vi.fn(), refreshSession: vi.fn(), signOut: vi.fn(async () => ({})), onAuthStateChange: vi.fn() }
vi.mock('@supabase/supabase-js', async (orig) => ({ ...(await orig<object>()), createClient: () => ({ auth }) }))
vi.mock('#/genius/supabaseConfig', async (orig) => ({ ...(await orig<object>()), getSupabaseConfig: () => ({ configured: true, url: 'https://x.supabase.co', anonKey: 'k', missing: [] }) }))

const inSec = (s: number, token = `t${s}`) => ({ access_token: token, expires_at: Math.floor(Date.now() / 1000) + s, user: { id: 'u1' } })
const never = () => new Promise<never>(() => undefined)
const mem = new Map<string, string>()
const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) }
let emit: (e: string, s: unknown) => void
async function signedIn(session: unknown) {
  auth.getSession.mockResolvedValue({ data: { session } })
  auth.onAuthStateChange.mockImplementation((f: typeof emit) => { emit = f })
  const m = await import('#/genius/auth/authStore')
  await m.useAuthStore.getState().init()
  emit('INITIAL_SESSION', session)
  auth.getSession.mockClear()
  return m
}
const line = (o: object) => new TextEncoder().encode(`${JSON.stringify(o)}\n`)
const answer = () => new Response(new ReadableStream({ start(c) { for (const e of [{ t: 'received', took: { auth: 120, config: 40, ready: 130, n: 1 } }, { t: 'route', intent: 'CHAT', ms: 1 }, { t: 'delta', text: 'Hi' }, { t: 'done', data: {} }]) c.enqueue(line(e)); c.close() } }))

beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }); mem.clear()
  Object.values(auth).forEach((f) => f.mockReset())
  auth.signOut.mockResolvedValue({})
  vi.stubGlobal('window', { localStorage: storage, sessionStorage: storage, location: { assign: vi.fn(), origin: 'https://x' } })
  vi.stubGlobal('localStorage', storage)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('the token for a message', () => {
  it('a valid one is used at once, even while supabase-js is stuck renewing', async () => {
    const m = await signedIn(inSec(3600, 'good'))
    auth.getSession.mockImplementation(never)
    await expect(m.sessionToken()).resolves.toBe('good')
    expect(auth.getSession).not.toHaveBeenCalled()
  })
  it('one about to expire is used while a renewal runs behind it, and the renewed one afterwards', async () => {
    const m = await signedIn(inSec(60, 'old'))
    auth.getSession.mockResolvedValue({ data: { session: inSec(3600, 'new') } })
    await expect(m.sessionToken()).resolves.toBe('old')
    expect(auth.getSession).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(m.sessionToken()).resolves.toBe('new')
  })
  it('an expired one waits for the renewal, but not beyond the limit (it was up to 30 s)', async () => {
    const m = await signedIn(inSec(-10, 'dead'))
    auth.getSession.mockImplementation(never)
    const got = m.sessionToken().then(() => 'token', (e: Error) => e.message)
    await vi.advanceTimersByTimeAsync(m.SESSION_WAIT_MS)
    await expect(got).resolves.toMatch(/did not answer/)
  })
  it('is forgotten when the session ends', async () => {
    const m = await signedIn(inSec(3600, 'good'))
    emit('SIGNED_OUT', null)
    auth.getSession.mockResolvedValue({ data: { session: null } })
    await expect(m.sessionToken()).resolves.toBeUndefined()
  })
})

describe('a refused token', () => {
  const refused = () => vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":false,"code":"unauthorized"}', { status: 401 })))
  it('a sign-in service that cannot be reached is a retryable failure and never signs the person out', async () => {
    await signedIn(inSec(3600)); refused()
    auth.refreshSession.mockResolvedValue({ data: { session: null }, error: { name: 'AuthRetryableFetchError', status: 0 } })
    const { apiStream } = await import('#/lib/api')
    await expect(apiStream('/api/genius/turn', {})).rejects.toMatchObject({ code: 'auth_unavailable' })
    expect(auth.signOut).not.toHaveBeenCalled()
  })
  it('a session that is really over signs out, as before', async () => {
    await signedIn(inSec(3600)); refused()
    auth.refreshSession.mockResolvedValue({ data: { session: null }, error: { name: 'AuthApiError', status: 400 } })
    const { apiStream } = await import('#/lib/api')
    await expect(apiStream('/api/genius/turn', {})).rejects.toMatchObject({ status: 401 })
    expect(auth.signOut).toHaveBeenCalledTimes(1)
  })
})

describe('a turn says where its time went', () => {
  it('a 6 s renewal is counted as sign-in, not as the model or the server, and is reported once with the next turn as numbers only', async () => {
    await signedIn(inSec(-10))
    auth.getSession.mockImplementation(() => new Promise((r) => setTimeout(() => r({ data: { session: inSec(3600, 'secret-token') } }), 6000)))
    const f = vi.fn(async (_u: string, _i: RequestInit) => answer())
    vi.stubGlobal('fetch', f)
    const { turnStream } = await import('#/genius/service/turnClient')
    const { slowPart } = await import('#/genius/service/turnTimings')
    const seen: string[] = []
    const run = turnStream('studio', 'ws1', 'my private message', {}, { onSent: () => seen.push('sent'), onReceived: () => seen.push('received'), onDelta: () => seen.push('text') })
    await vi.advanceTimersByTimeAsync(5900)
    expect(seen).toEqual([]) // nothing left the browser yet, and nothing claims it did
    await vi.advanceTimersByTimeAsync(200)
    const r = await run
    expect(seen).toEqual(['sent', 'received', 'text'])
    expect(r.timings.session).toBeGreaterThanOrEqual(6000)
    expect(r.timings.wait).toBeLessThan(100)
    expect(r.timings.server).toMatchObject({ auth: 120, n: 1 })
    expect(slowPart(r.timings)).toBe('6.0s was renewing your sign-in')
    await turnStream('studio', 'ws1', 'next')
    await turnStream('studio', 'ws1', 'and next')
    const headers = f.mock.calls.map((c) => (c[1].headers as Record<string, string>)['x-genius-timings'])
    expect(headers[0]).toBeUndefined(); expect(headers[2]).toBeUndefined()
    expect(headers[1]).toMatch(/^[0-9a-f]{32}(;[a-z]+=\d+)+$/)
    expect(headers[1]).not.toMatch(/private|secret/)
    const { parseClientTimings } = await import('#/server/genius/turnTiming')
    expect(parseClientTimings(headers[1])).toMatchObject({ trace: r.traceId, at: { tries: 1 } })
  })
  it('a sign-in service that never answers ends in a visible, retryable failure within the retry budget, after visible retries', async () => {
    await signedIn(inSec(-10))
    auth.getSession.mockImplementation(never)
    const f = vi.fn(); vi.stubGlobal('fetch', f)
    const { turnStream } = await import('#/genius/service/turnClient')
    const retries: number[] = []
    const t0 = Date.now()
    const got = turnStream('studio', 'ws1', 'hello', {}, { onRetry: (n) => retries.push(n) }).then(() => null, (e: { code: string }) => ({ code: e.code, after: Date.now() - t0 }))
    await vi.advanceTimersByTimeAsync(60_000)
    const end = (await got)!
    expect(end.code).toBe('auth_unavailable')
    expect(end.after).toBeLessThan(18_000)
    expect(retries).toEqual([2])
    expect(f).not.toHaveBeenCalled()
  })
})

describe('the server side of the session check', () => {
  const JWT = `${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`
  const hang = (_u: unknown, i?: RequestInit) => new Promise<Response>((_r, no) => i!.signal!.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError'))))
  it('a check that hangs is tried twice, then fails closed', async () => {
    const { verifyAccessToken, AUTH_TRY_MS } = await import('#/genius/server/auth')
    const f = vi.fn(hang)
    const got = verifyAccessToken(JWT, { url: 'https://x', key: 'k' }, f as never)
    await vi.advanceTimersByTimeAsync(AUTH_TRY_MS * 2)
    await expect(got).resolves.toEqual({ ok: false, reason: 'unavailable' })
    expect(f).toHaveBeenCalledTimes(2)
  })
  it('a refused token is refused at once, with no second try', async () => {
    const { verifyAccessToken } = await import('#/genius/server/auth')
    const f = vi.fn(async () => new Response('{}', { status: 401 }))
    await expect(verifyAccessToken(JWT, { url: 'https://x', key: 'k' }, f as never)).resolves.toEqual({ ok: false, reason: 'rejected' })
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('reading the stored settings never holds a request longer than its limit, and a dead read is not waited on again', async () => {
    const { primeRuntimeConfig, setRuntimeConfigLoader, currentSnapshot } = await import('#/server/config/runtime')
    setRuntimeConfigLoader(never)
    const first = primeRuntimeConfig().then(() => 'on')
    await vi.advanceTimersByTimeAsync(3000)
    await expect(first).resolves.toBe('on')
    await vi.advanceTimersByTimeAsync(10)
    setRuntimeConfigLoader(async () => ({ loadedAt: Date.now(), values: { A: '1' }, active: {}, unreadable: {} }))
    await primeRuntimeConfig()
    expect(currentSnapshot()?.values).toEqual({ A: '1' })
    setRuntimeConfigLoader(null)
  })
})

describe('the timing line accepts numbers under known names and nothing else', () => {
  it.each([['', null], ['not-a-trace;first=1', null], [`${'a'.repeat(32)};evil=<script>;text=hello`, null], ['x'.repeat(400), null]])('%s', async (h, want) => {
    const { parseClientTimings } = await import('#/server/genius/turnTiming')
    expect(parseClientTimings(h)).toBe(want)
  })
})
