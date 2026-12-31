import { describe, expect, it, vi } from 'vitest'
import { isPublicAddress, nativeVerify } from '../src/server/verification/native'

type Answer = { name: string; type: number; data: string }
const dns = (fixture: Record<string, { Status?: number; Answer?: Answer[] }>) => vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(String(input))
  expect(url.hostname).toBe('cloudflare-dns.com')
  const body = fixture[url.searchParams.get('name') + ':' + url.searchParams.get('type')] ?? {}
  return new Response(JSON.stringify({ Status: 0, ...body }))
}) as unknown as typeof fetch
const a = (name: string, data: string): Answer => ({ name, data, type: 1 })
const mx = (name: string, data: string): Answer => ({ name, data, type: 15 })
const result = (status: number, headers: HeadersInit = {}, body = new Uint8Array()) => ({ status, headers: new Headers(headers), body })
const publicFixture = { 'company.example.org:A': { Answer: [a('company.example.org.', '8.8.8.8')] } }

describe('native verification', () => {
  it('validates mail domain only, not individual mailbox', async () => {
    const fetchImpl = dns({
      'company.example.org:MX': { Answer: [mx('company.example.org.', '10 mail.example.org.')] },
      'mail.example.org:A': { Answer: [a('mail.example.org.', '8.8.4.4')] },
    })
    const output = await nativeVerify({ kind: 'email', value: 'support@company.example.org' }, { fetchImpl })
    expect(output.status).toBe('domain_valid')
    expect(output.detail).toMatch(/Mailbox ownership and deliverability have not been verified/)
    expect(output.detail).toMatch(/role address/)
  })
  it('treats null MX as definitively invalid', async () => {
    const fetchImpl = dns({ 'example.org:MX': { Answer: [mx('example.org.', '0 .')] } })
    expect(await nativeVerify({ kind: 'email', value: 'x@example.org' }, { fetchImpl })).toMatchObject({ status: 'invalid' })
  })
  it('supports implicit MX only with public addresses', async () => {
    const fetchImpl = dns(publicFixture)
    expect(await nativeVerify({ kind: 'email', value: 'x@company.example.org' }, { fetchImpl })).toMatchObject({ status: 'domain_valid' })
  })
  it('distinguishes DNS failure and NXDOMAIN', async () => {
    const f = dns({ 'example.org:MX': { Status: 2 }, 'does-not-exist.org:MX': { Status: 3 } })
    expect(await nativeVerify({ kind: 'email', value: 'x@example.org' }, { fetchImpl: f })).toMatchObject({ status: 'unknown' })
    expect(await nativeVerify({ kind: 'email', value: 'x@does-not-exist.org' }, { fetchImpl: f })).toMatchObject({ status: 'invalid' })
  })
  it('never trusts private or special addresses', () => {
    for (const ip of ['0.0.0.0', '127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.1.1', '192.168.0.1', '192.0.2.1', '198.51.100.4', '203.0.113.4', '198.18.0.1', '255.255.255.255', '::', '::1', '::ffff:8.8.8.8', '64:ff9b::a00:1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:7f00::1', '3fff::1']) expect(isPublicAddress(ip), ip).toBe(false)
    expect(isPublicAddress('8.8.8.8')).toBe(true)
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true)
  })
  it('rejects literal IPs, local names, credentials, and non-default ports before DNS', async () => {
    const fetchImpl = dns({})
    const transport = vi.fn()
    for (const value of ['https://8.8.8.8/', 'http://2130706433/', 'http://[::1]/', 'http://local.test/', 'https://user:pass@company.example.org', 'https://company.example.org:8443']) {
      expect(await nativeVerify({ kind: 'website', value }, { fetchImpl, pinnedTransport: transport })).toMatchObject({ status: 'invalid' })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(transport).not.toHaveBeenCalled()
  })
  it('rejects redirects and mixed public/private DNS answers', async () => {
    const f = dns({ ...publicFixture, 'bad.example.org:A': { Answer: [a('bad.example.org.', '8.8.8.8'), a('bad.example.org.', '10.0.0.1')] } })
    const transport = vi.fn(async () => result(302, { location: 'https://bad.example.org/secret' }))
    const out = await nativeVerify({ kind: 'website', value: 'company.example.org' }, { fetchImpl: f, pinnedTransport: transport })
    expect(out.status).toBe('invalid')
    expect(transport).toHaveBeenCalledTimes(1)
  })
  it('pins every request and returns only small same-origin raster favicon', async () => {
    const f = dns(publicFixture)
    const icon = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,0,0,0,0,0])
    const transport = vi.fn(async (url: URL, ip: string) => {
      expect(ip).toBe('8.8.8.8')
      if (url.pathname === '/') return result(200, { 'content-type': 'text/html' }, new TextEncoder().encode('<link rel="icon" href="/favicon.png">'))
      return result(200, { 'content-type': 'image/png' }, icon)
    })
    const out = await nativeVerify({ kind: 'website', value: 'https://company.example.org/path?token=secret' }, { fetchImpl: f, pinnedTransport: transport })
    expect(out.status).toBe('verified')
    expect(out.faviconUrl).toMatch(/^data:image\/png;base64,/)
    expect(transport.mock.calls[0]?.[0].href).toBe('https://company.example.org/')
  })
  it('never uses a remote, oversized, or SVG icon', async () => {
    const f = dns(publicFixture)
    const transport = vi.fn(async (url: URL) => {
      expect(url.hostname).toBe('company.example.org')
      if (url.pathname === '/') return result(200, { 'content-type': 'text/html' }, new TextEncoder().encode('<link rel="icon" href="https://tracking.example.org/x.png"><link rel="icon" href="/evil.svg">'))
      return result(200, { 'content-type': 'image/svg+xml' }, new TextEncoder().encode('<svg onload="alert(1)"></svg>'))
    })
    const out = await nativeVerify({ kind: 'website', value: 'company.example.org' }, { fetchImpl: f, pinnedTransport: transport })
    expect(out.status).toBe('verified')
    expect(out.faviconUrl).toBeUndefined()
  })
  it('never converts injected DNS fixtures into a real outbound HTTP request', async () => {
    const out = await nativeVerify({ kind: 'website', value: 'company.example.org' }, { fetchImpl: dns(publicFixture) })
    expect(out.status).toBe('unknown')
  })
  it('native company check never invents identity evidence', async () => {
    expect(await nativeVerify({ kind: 'company', value: 'Fictional Company' })).toMatchObject({ status: 'unknown' })
  })
})
