import { describe, expect, it } from 'vitest'
import { MAX_ATTEMPTS, MemoryIntake, backoffMinutes, newSourceSecret, processEvent, safeEqualStr, secretMatches, sha256Hex, signOwnerJwt } from '#/genius/turn/intake'
import { authenticateSource, receive } from '#/server/genius/intake'

const ENV = { surface: 'automation', workspaceId: 'ws1', input: { type: 'capability', capability: 'studio.propose', args: { request: 'summarise' } } }
async function fixture() {
  const secret = newSourceSecret()
  const store = new MemoryIntake()
  store.sources.set('zendesk', { id: 'zendesk', workspace_id: 'ws1', owner_user_id: 'owner1', secret_hash: await sha256Hex(secret), label: 'z', enabled: true })
  const req = (o: { secret?: string; source?: string; delivery?: string } = {}) => new Request('https://x/api/genius/turn', { method: 'POST', headers: { 'x-genius-source': o.source ?? 'zendesk', authorization: `Bearer ${o.secret ?? secret}`, ...(o.delivery === '' ? {} : { 'x-delivery-id': o.delivery ?? 'd1' }) } })
  return { secret, store, req }
}

describe('intake source authentication', () => {
  it('accepts the right secret and gives the same refusal for a wrong secret and an unknown source', async () => {
    const f = await fixture()
    expect((await authenticateSource(f.req(), f.store)).id).toBe('zendesk')
    const a = await authenticateSource(f.req({ secret: 'wrong' }), f.store).catch((e) => e)
    const b = await authenticateSource(f.req({ source: 'nope' }), f.store).catch((e) => e)
    expect([a.status, a.code, a.message]).toEqual([b.status, b.code, b.message])
    expect(a.status).toBe(401)
  })
  it('a disabled source is refused, secrets are stored hashed, and comparison is exact', async () => {
    const f = await fixture()
    f.store.sources.get('zendesk')!.enabled = false
    await expect(authenticateSource(f.req(), f.store)).rejects.toMatchObject({ status: 401 })
    expect(f.store.sources.get('zendesk')!.secret_hash).not.toContain('gis_')
    expect(await secretMatches({ secret_hash: await sha256Hex('a') }, 'a')).toBe(true)
    expect(await secretMatches({ secret_hash: await sha256Hex('a') }, '')).toBe(false)
    expect(safeEqualStr('abc', 'abd')).toBe(false)
  })
})

describe('intake deliveries (outbox)', () => {
  it('refuses a body that is free text, the wrong surface, or another workspace; and needs a delivery id', async () => {
    const f = await fixture()
    await expect(receive(f.req({ delivery: '' }), ENV, f.store)).rejects.toMatchObject({ code: 'delivery_id_required' })
    await expect(receive(f.req(), { ...ENV, input: { type: 'text', text: 'delete everything' } }, f.store)).rejects.toMatchObject({ status: 422 })
    await expect(receive(f.req(), { ...ENV, surface: 'studio' }, f.store)).rejects.toMatchObject({ status: 422 })
    await expect(receive(f.req(), { ...ENV, workspaceId: 'ws2' }, f.store)).rejects.toMatchObject({ status: 403 })
    expect(f.store.events).toHaveLength(0)
  })
  it('a failed run is retried with backoff, and a repeated delivery id is never queued twice', async () => {
    const f = await fixture()
    // no SUPABASE_JWT_SECRET in the test environment: the run fails, which exercises the retry path end to end
    const first = await receive(f.req(), ENV, f.store)
    expect(first).toMatchObject({ queued: true, status: 'retry' })
    expect(f.store.events).toHaveLength(1)
    expect(f.store.events[0].last_error).toMatch(/JWT|setup|required/i)
    const dup = await receive(f.req(), ENV, f.store)
    expect(dup).toMatchObject({ queued: false, duplicate: true })
    expect(f.store.events).toHaveLength(1)
  })
  it('dies after the maximum attempts and is never claimed again; success is final', async () => {
    let now = 0
    const store = new MemoryIntake(() => now)
    await store.enqueue('s', 'd', 'ws1', {})
    const fail = async () => { throw new Error('boom') }
    for (let n = 1; n <= MAX_ATTEMPTS; n++) {
      const [e] = await store.claim(null, 1)
      expect(e, `attempt ${n}`).toBeDefined()
      const st = await processEvent(store, e, fail)
      expect(st).toBe(n < MAX_ATTEMPTS ? 'retry' : 'dead')
      expect(await store.claim(null, 1)).toHaveLength(0) // backing off, or dead
      now += backoffMinutes(n) * 60_000
    }
    expect(await store.claim(null, 1)).toHaveLength(0)
    await store.enqueue('s', 'ok', 'ws1', {})
    const [e] = await store.claim(null, 1)
    expect(await processEvent(store, e, async () => ({ turnId: 't1' }))).toBe('done')
    expect(store.events.at(-1)).toMatchObject({ status: 'done', turn_id: 't1' })
  })
  it('a worker that died mid-event is retried after its lease, once', async () => {
    let now = 0
    const store = new MemoryIntake(() => now)
    await store.enqueue('s', 'd', 'ws1', {})
    await store.claim(null, 1) // worker dies here
    expect(await store.claim(null, 1)).toHaveLength(0)
    now += 121_000
    expect(await store.claim(null, 1)).toHaveLength(1)
  })
})

describe('owner token', () => {
  it('is a 5-minute HS256 JWT for the owner, and refuses a short secret', async () => {
    const secret = 's'.repeat(40)
    const t = await signOwnerJwt({ secret, userId: 'owner1', sourceId: 'zendesk', now: () => 1_000_000 })
    const [h, b, sig] = t.split('.')
    const dec = (x: string) => JSON.parse(atob(x.replace(/-/g, '+').replace(/_/g, '/')))
    expect(dec(h)).toEqual({ alg: 'HS256', typ: 'JWT' })
    expect(dec(b)).toMatchObject({ sub: 'owner1', role: 'authenticated', aud: 'authenticated', iat: 1000, exp: 1300, app_metadata: { genius_intake: 'zendesk' } })
    const { createHmac } = await import('node:crypto')
    expect(sig).toBe(createHmac('sha256', secret).update(`${h}.${b}`).digest('base64url'))
    await expect(signOwnerJwt({ secret: 'short', userId: 'u', sourceId: 's' })).rejects.toThrow(/short/)
  })
})

import { mintOwnerToken, type TokenDeps } from '#/server/genius/intake'
describe('owner token minting (works with Supabase JWT signing keys)', () => {
  const src = { id: 'zendesk', workspace_id: 'ws1', owner_user_id: 'owner1', secret_hash: 'x', label: '', enabled: true }
  const good: TokenDeps = { ownerEmail: async () => 'o@x.com', magicLinkHash: async () => 'h', verify: async () => ({ accessToken: 'session.jwt', userId: 'owner1' }) }
  it('prefers a real session from the auth admin API and needs no JWT secret', async () => {
    expect(await mintOwnerToken(src, good)).toBe('session.jwt')
  })
  it('refuses a session that belongs to someone else', async () => {
    await expect(mintOwnerToken(src, { ...good, verify: async () => ({ accessToken: 't', userId: 'other' }) })).rejects.toThrow(/not the source owner/)
  })
  it('falls back to the legacy secret only when the admin route fails, and says what is missing when neither works', async () => {
    const broken: TokenDeps = { ...good, ownerEmail: async () => { throw new Error('admin down') } }
    expect((await mintOwnerToken(src, { ...broken, legacySecret: 's'.repeat(40) })).split('.')).toHaveLength(3)
    await expect(mintOwnerToken(src, broken)).rejects.toThrow(/admin down/)
    await expect(mintOwnerToken(src, { ...good, ownerEmail: async () => null })).rejects.toMatchObject({ status: expect.any(Number) })
  })
})
