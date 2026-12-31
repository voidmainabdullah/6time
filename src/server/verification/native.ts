/// <reference types="node" />
import { isIP } from 'node:net'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { extractIconLinks } from '#/lib/favicon/url'

export type NativeResult = {
  status: 'verified' | 'domain_valid' | 'invalid' | 'unreachable' | 'unknown' | 'mismatch' | 'error'
  detail: string
  faviconUrl?: string
  canonicalName?: string
}
type DnsType = 'A' | 'AAAA' | 'MX'
type DnsRecord = { name: string; type: number; data: string }
type DnsResult = { state: 'ok' | 'missing' | 'unknown'; answers: DnsRecord[] }
type HttpResult = { status: number; headers: Headers; body: Uint8Array }
type PinnedTransport = (url: URL, ip: string, max: number, signal: AbortSignal) => Promise<HttpResult>
type NativeOptions = { fetchImpl?: typeof fetch; pinnedTransport?: PinnedTransport }

const BLOCKED_SUFFIX = /(?:^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa|alt)$/
const TYPE = { A: 1, AAAA: 28, MX: 15 } as const
const ROLE = new Set(['abuse', 'admin', 'billing', 'contact', 'hello', 'help', 'info', 'office', 'postmaster', 'sales', 'support', 'team', 'webmaster'])
const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com', 'yopmail.com'])
const DNS_TIMEOUT = 3500

function hostname(raw: string): string | null {
  const h = raw.toLowerCase().replace(/\.$/, '')
  if (h.length > 253 || !h.includes('.') || BLOCKED_SUFFIX.test(h) || isIP(h)) return null
  if (!/^[a-z0-9.-]+$/.test(h) || /^[0-9.]+$/.test(h)) return null
  if (h.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return null
  return h
}

function website(raw: string): URL | null {
  const input = raw.trim()
  if (!input || input.length > 2048 || /[\s\\]/.test(input)) return null
  if (input.startsWith('/') || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(input)) return null
  try {
    const u = new URL(/^[a-z][\w+.-]*:\/\//i.test(input) ? input : `https://${input}`)
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port || !hostname(u.hostname)) return null
    u.hash = ''
    // Verification is about the website, not arbitrary subpaths, forms or query secrets.
    return u
  } catch { return null }
}

/** Allow public routable IPv4 / globally routed unicast IPv6 only, including rejection of transitional address ranges. */
export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b, c] = ip.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || b === 88 && c === 99)) ||
      (a === 198 && ((b === 18 || b === 19) || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113))
  }
  if (isIP(ip) !== 6 || ip.includes('%') || ip.includes('.')) return false
  const parts = ip.toLowerCase().split(':')
  const first = Number.parseInt(parts[0] || '0', 16)
  const second = Number.parseInt(parts[1] || '0', 16)
  if (!(first >= 0x2000 && first <= 0x3fff)) return false
  // Exclude 2001::/23 protocol assignments, 2001:db8 documentation, 2002 6to4, 3fff documentation.
  return !(first === 0x2001 && (second < 0x200 || second === 0xdb8) || first === 0x2002 || first === 0x3fff)
}

async function dnsQuery(domain: string, type: DnsType, fetchImpl: typeof fetch): Promise<DnsResult> {
  try {
    const u = new URL('https://cloudflare-dns.com/dns-query')
    u.searchParams.set('name', domain)
    u.searchParams.set('type', type)
    const res = await fetchImpl(u.toString(), {
      redirect: 'manual', credentials: 'omit', headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(DNS_TIMEOUT),
    })
    if (!res.ok) return { state: 'unknown', answers: [] }
    if (Number(res.headers.get('content-length') ?? 0) > 65536) return { state: 'unknown', answers: [] }
    const reader = res.body?.getReader()
    if (!reader) return { state: 'unknown', answers: [] }
    const decoder = new TextDecoder()
    let body = '', size = 0
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > 65536) {
        await reader.cancel()
        return { state: 'unknown', answers: [] }
      }
      body += decoder.decode(part.value, { stream: true })
    }
    body += decoder.decode()
    const payload = JSON.parse(body) as { Status?: number; TC?: boolean; Answer?: unknown }
    if (payload.TC || payload.Status !== 0 && payload.Status !== 3) return { state: 'unknown', answers: [] }
    if (payload.Status === 3) return { state: 'missing', answers: [] }
    if (payload.Answer !== undefined && !Array.isArray(payload.Answer)) return { state: 'unknown', answers: [] }
    const raw = Array.isArray(payload.Answer) ? payload.Answer : []
    if (raw.length > 128) return { state: 'unknown', answers: [] }
    const records = raw.filter((r): r is DnsRecord => r !== null && typeof r === 'object' &&
      typeof (r as DnsRecord).name === 'string' && typeof (r as DnsRecord).data === 'string' && typeof (r as DnsRecord).type === 'number')
    if (records.length !== raw.length) return { state: 'unknown', answers: [] }
    const owners = new Set([domain])
    for (let pass = 0; pass < 8; pass++) {
      for (const rec of records) {
        if (rec.type !== 5 || !owners.has(rec.name.toLowerCase().replace(/\.$/, ''))) continue
        const alias = hostname(rec.data)
        if (!alias) return { state: 'unknown', answers: [] }
        owners.add(alias)
      }
    }
    return { state: 'ok', answers: records.filter(r => r.type === TYPE[type] && owners.has(r.name.toLowerCase().replace(/\.$/, ''))) }
  } catch {
    return { state: 'unknown', answers: [] }
  }
}

type AddressResult = { state: 'public' | 'blocked' | 'missing' | 'unknown'; ips: string[] }
async function addresses(domain: string, f: typeof fetch): Promise<AddressResult> {
  const answers = await Promise.all([dnsQuery(domain, 'A', f), dnsQuery(domain, 'AAAA', f)])
  const ips = [...new Set(answers.flatMap(r => r.answers.map(a => a.data.trim())))]
  if (ips.some(ip => !isPublicAddress(ip))) return { state: 'blocked', ips: [] }
  if (answers.some(a => a.state === 'unknown')) return { state: 'unknown', ips: [] }
  if (answers.some(a => a.state === 'missing') && ips.length) return { state: 'unknown', ips: [] }
  return { state: ips.length ? 'public' : 'missing', ips }
}

async function verifyEmail(input: string, f: typeof fetch): Promise<NativeResult> {
  const trimmed = input.trim()
  if (trimmed.startsWith('"') || /@\[.*\]$/.test(trimmed)) return { status: 'unknown', detail: 'Quoted local parts and literal email domains are not supported by native verification.' }
  const parts = trimmed.split('@')
  if (parts.length !== 2 || !parts[0] || !parts[1] || input.length > 254) return { status: 'invalid', detail: 'Email address syntax is invalid.' }
  const [local, rawDomain] = parts
  if (local.length > 64 || /^\.|\.$|\.\./.test(local) || /\s/.test(local)) return { status: 'invalid', detail: 'Email address syntax is invalid.' }
  if (!/^[a-zA-Z0-9!#$%&'*+\-/=?^_`{|}~.]+$/.test(local)) return { status: 'unknown', detail: 'This email uses syntax that native verification does not support.' }
  let domain: string | null = null
  try {
    // URL conversion supports internationalized DNS names but not literal email domains.
    if (!/[\s/:?#@\\%\[\]]/.test(rawDomain) && !rawDomain.endsWith('.')) domain = hostname(new URL(`https://${rawDomain}`).hostname)
  } catch { /* invalid domain */ }
  if (!domain) return { status: 'invalid', detail: 'Email domain is not a valid public DNS name.' }
  const hints = `${ROLE.has(local.toLowerCase().split('+')[0]) ? ' This is a possible role address.' : ''}${DISPOSABLE.has(domain) ? ' This domain is commonly associated with temporary inboxes.' : ''}`
  const valid = (route: string): NativeResult => ({ status: 'domain_valid', detail: `${route} Mailbox ownership and deliverability have not been verified.${hints}` })
  const mx = await dnsQuery(domain, 'MX', f)
  if (mx.state === 'missing') return { status: 'invalid', detail: 'Email domain does not exist in public DNS.' }
  if (mx.state === 'unknown') return { status: 'unknown', detail: 'Email domain DNS could not be checked. Retry later.' }
  if (mx.answers.length) {
    const routes = mx.answers.map(rec => /^(\d{1,5})\s+(\S+)$/.exec(rec.data.trim()))
    if (routes.some(r => !r || Number(r[1]) > 65535)) return { status: 'unknown', detail: 'Mail routing DNS response is malformed.' }
    const nullMx = routes.filter(r => r?.[2] === '.')
    if (nullMx.length) {
      return routes.length === 1 && Number(nullMx[0]?.[1]) === 0
        ? { status: 'invalid', detail: 'Email domain explicitly rejects incoming mail (null MX).' }
        : { status: 'unknown', detail: 'Email domain has inconsistent mail routing records.' }
    }
    const hosts = [...new Set(routes.map(r => hostname(r![2])))]
    if (hosts.some(h => !h) || hosts.length > 10) return { status: 'unknown', detail: 'Mail routing DNS response cannot be safely verified.' }
    const resolved = await Promise.all(hosts.map(h => addresses(h!, f)))
    if (resolved.some(r => r.state === 'public')) return valid('Public mail server DNS records found.')
    return { status: 'unknown', detail: 'Mail routing records exist but no reachable public mail server could be established.' }
  }
  const fallback = await addresses(domain, f)
  if (fallback.state === 'public') return valid('Public address records found; email routing may use implicit MX.')
  if (fallback.state === 'missing') return { status: 'invalid', detail: 'Domain has no public mail routing or fallback address records.' }
  return { status: 'unknown', detail: 'Public mail routing could not be safely established.' }
}

/** Node-only, explicit public-IP connection. Worker HTTP shims cannot guarantee socket pinning. */
function realNode(): boolean {
  return typeof process !== 'undefined' && process.release?.name === 'node' &&
    typeof process.versions?.v8 === 'string' && typeof navigator !== 'undefined' &&
    navigator.userAgent.startsWith('Node.js/')
}

// Requests are always sent to the approved IP, never DNS-resolved again; original hostname is used for TLS verification.
// A total deadline protects against slow bodies. Only bounded public content is held in memory.
const nodeTransport: PinnedTransport = (url, ip, max, signal) => new Promise((resolve, reject) => {
  if (!isPublicAddress(ip)) return reject(new Error('Blocked address'))
  const secure = url.protocol === 'https:'
  const request = secure ? httpsRequest : httpRequest
  const req = request({
    hostname: ip, port: secure ? 443 : 80, method: 'GET', path: url.pathname + url.search,
    agent: false, signal,
    headers: { Host: url.hostname, Accept: '*/*', 'User-Agent': 'Zedue-Verifier/1.0', 'Accept-Encoding': 'identity', Connection: 'close' },
    ...(secure ? { servername: url.hostname, rejectUnauthorized: true } : {}),
  }, res => {
    const headers = new Headers()
    for (const [key, val] of Object.entries(res.headers)) if (val !== undefined) headers.set(key, Array.isArray(val) ? val.join(', ') : val)
    const chunks: Buffer[] = []
    let size = 0
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      resolve({ status: res.statusCode ?? 0, headers, body: new Uint8Array(Buffer.concat(chunks)) })
    }
    res.on('error', reject)
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
      finish()
      res.destroy()
      return
    }
    res.on('data', (chunk: Buffer) => {
      if (size + chunk.length > max) {
        chunks.push(chunk.subarray(0, max - size))
        finish()
        res.destroy()
        return
      }
      size += chunk.length
      chunks.push(chunk)
    })
    res.on('end', finish)
  })
  req.on('error', reject)
  req.end()
})

/**
 * Cloudflare edge blocks private/loopback/internal destinations at fetch time, closing
 * the DNS-rebinding race for those targets. Enable ONLY on deployed Workers with
 * global_fetch_strictly_public enabled, never local workerd where the protection
 * does not apply. The check is a deployment opt-in, not a user-controllable flag.
 */
function deployedWorkerPublicEgress(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers' &&
    typeof process !== 'undefined' && process.env.VERIFICATION_WORKER_PUBLIC_EGRESS === '1'
}

const workerTransport: PinnedTransport = async (url, ip, max, signal) => {
  if (!isPublicAddress(ip)) throw new Error('Blocked address')
  const res = await fetch(url.toString(), {
    method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store',
    headers: { Accept: '*/*', 'User-Agent': 'Zedue-Verifier/1.0' }, signal,
  })
  const reader = res.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  if (reader) {
    if (res.status >= 300 && res.status < 400) await reader.cancel()
    else for (;;) {
      const part = await reader.read()
      if (part.done) break
      const chunk = part.value.subarray(0, max - size)
      chunks.push(chunk)
      size += chunk.length
      if (size >= max) { await reader.cancel(); break }
    }
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length }
  return { status: res.status, headers: res.headers, body }
}

type PublicResponse = { state: 'ok'; result: HttpResult; url: URL } | { state: 'blocked' | 'unknown' | 'unreachable' }
async function pinnedGet(url: URL, f: typeof fetch, transport: PinnedTransport | undefined, max: number, signal: AbortSignal, restrictOrigin?: string): Promise<PublicResponse> {
  let current = url
  for (let hops = 0; hops <= 3; hops++) {
    if (signal.aborted) return { state: 'unknown' }
    const h = hostname(current.hostname)
    if (!h) return { state: 'blocked' }
    const resolved = await addresses(h, f)
    if (resolved.state === 'blocked') return { state: 'blocked' }
    if (resolved.state === 'missing') return { state: 'unreachable' }
    if (resolved.state !== 'public' || !transport) return { state: 'unknown' }
    let result: HttpResult | undefined
    for (const ip of resolved.ips.slice(0, 2)) {
      try {
        result = await transport(current, ip, max, signal)
        break
      } catch {
        if (signal.aborted) return { state: 'unknown' }
      }
    }
    if (!result) return { state: 'unreachable' }
    if ([301, 302, 303, 307, 308].includes(result.status)) {
      try {
        const target = website(new URL(result.headers.get('location') ?? '', current).toString())
        if (!target || !result.headers.has('location') || (restrictOrigin && target.origin !== restrictOrigin)) return { state: 'blocked' }
        current = target
      } catch { return { state: 'blocked' } }
      continue
    }
    return { state: 'ok', result, url: current }
  }
  return { state: 'unknown' }
}

function rasterType(bytes: Uint8Array): string | undefined {
  const head = [...bytes.slice(0, 8)]
  if (bytes.length < 16) return undefined
  if (head.join(',') === '137,80,78,71,13,10,26,10') return 'image/png'
  if (head.slice(0, 4).join(',') === '0,0,1,0') return 'image/x-icon'
  if (head.slice(0, 3).join(',') === '255,216,255') return 'image/jpeg'
  const text = new TextDecoder().decode(bytes.slice(0, 12))
  if (text.startsWith('GIF87a') || text.startsWith('GIF89a')) return 'image/gif'
  if (text.startsWith('RIFF') && text.slice(8) === 'WEBP') return 'image/webp'
  return undefined
}

async function verifyWebsite(input: string, opts: NativeOptions): Promise<NativeResult> {
  const url = website(input)
  if (!url) return { status: 'invalid', detail: 'Website must be a public HTTP(S) domain without credentials or custom ports.' }
  // Do not send potentially sensitive CRM URL parameters to a site in a background verification.
  const base = new URL('/', url)
  const f = opts.fetchImpl ?? fetch
  const defaultDns = !opts.fetchImpl || opts.fetchImpl === fetch
  const transport = opts.pinnedTransport ?? (defaultDns && realNode() ? nodeTransport : defaultDns && deployedWorkerPublicEgress() ? workerTransport : undefined)
  const signal = AbortSignal.timeout(9000)
  const page = await pinnedGet(base, f, transport, 64 * 1024, signal)
  if (page.state === 'blocked') return { status: 'invalid', detail: 'Website resolves to an unsafe address or redirect.' }
  if (page.state === 'unknown') return { status: 'unknown', detail: 'Website HTTP health could not be safely established; safe public egress is required.' }
  if (page.state === 'unreachable') return { status: 'unreachable', detail: 'Website did not respond to a public HTTP(S) health check.' }
  if (page.state !== 'ok') return { status: 'unknown', detail: 'Website health could not be established.' }
  const { result, url: final } = page
  if (result.status < 200 || result.status >= 300) return { status: result.status === 404 || result.status >= 500 ? 'unreachable' : 'unknown', detail: `Website returned HTTP ${result.status}; public access could not be verified.` }
  const output: NativeResult = { status: 'verified', detail: `Public website responded with HTTP ${result.status}. Ownership and business identity were not verified.` }
  // Same-origin raster icons only. Return bounded embedded bytes rather than allowing a browser to fetch untrusted HTML/SVG.
  const html = /text\/html/i.test(result.headers.get('content-type') ?? '') ? new TextDecoder().decode(result.body) : ''
  const candidates = [...extractIconLinks(html, final).map(x => x.href), new URL('/favicon.ico', final).toString()]
  for (const href of [...new Set(candidates)].slice(0, 3)) {
    if (signal.aborted) break
    const icon = website(href)
    if (!icon || icon.origin !== final.origin) continue
    const loaded = await pinnedGet(icon, f, transport, 16 * 1024 + 1, signal, final.origin)
    if (loaded.state !== 'ok' || loaded.url.origin !== final.origin || loaded.result.status !== 200 || loaded.result.body.length > 16 * 1024) continue
    const type = rasterType(loaded.result.body)
    if (type) {
      output.faviconUrl = `data:${type};base64,${Buffer.from(loaded.result.body).toString('base64')}`
      break
    }
  }
  return output
}

export async function nativeVerify(input: { kind: 'email' | 'website' | 'company'; value: string }, opts: NativeOptions = {}): Promise<NativeResult> {
  if (input.kind === 'email') return verifyEmail(input.value, opts.fetchImpl ?? fetch)
  if (input.kind === 'website') return verifyWebsite(input.value, opts)
  return { status: 'unknown', detail: 'Company identity requires a connected verification provider and matching identity evidence.' }
}
