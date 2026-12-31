import { beforeEach, describe, expect, it } from 'vitest'
import { callServerTool, clearMcpCache, handleMcp, listServerTools, mcpForAsk, parseServers, parseServersDetailed, type McpServerCfg } from '#/server/genius/mcp'

const cfg: McpServerCfg = { id: 'docs', url: 'https://mcp.example.com/mcp' }
const calls: string[] = []
/** a tiny in-memory MCP server speaking JSON-RPC (one reply as JSON, one as SSE) */
const fakeFetch = (async (_url: string, init: { body: string; headers: Record<string, string> }) => {
  const m = JSON.parse(init.body) as { id?: number; method: string; params?: { name?: string } }
  calls.push(m.method)
  if (m.id === undefined) return new Response(null, { status: 202 })
  const ok = (result: unknown, sse = false) => new Response(sse ? `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n` : JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'content-type': sse ? 'text/event-stream' : 'application/json', 'mcp-session-id': 's1' } })
  if (m.method === 'initialize') return ok({ protocolVersion: '2025-03-26', capabilities: {} })
  if (m.method === 'tools/list') return ok({ tools: [{ name: 'search', description: 'Search docs', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }, { name: 'publish', description: 'Publish', inputSchema: { type: 'object' } }] })
  if (m.method === 'tools/call') return ok({ content: [{ type: 'text', text: `ran ${m.params?.name}` }] }, true)
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nope' } }))
}) as unknown as typeof fetch

const ctx = (permissions: string[]) => ({ userId: 'u1', repo: { listWorkspaces: async () => [{ id: 'ws1', permissions }] } }) as never
beforeEach(() => { clearMcpCache(); calls.length = 0 })

describe('MCP client', () => {
  it('only accepts https, non-private servers from the deployment config', () => {
    const raw = JSON.stringify([{ id: 'a', url: 'https://mcp.example.com/x' }, { id: 'b', url: 'http://mcp.example.com/x' }, { id: 'c', url: 'https://127.0.0.1/x' }, { id: 'd', url: 'https://192.168.1.4/x' }, { id: 'BAD ID', url: 'https://x.com' }])
    expect(parseServers(raw).map((s) => s.id)).toEqual(['a'])
    expect(parseServers(JSON.stringify([{ id: 'a', url: 'https://mcp.example.com/x' }, { id: 'b', url: 'http://x.com' }, { id: 'c', url: 'https://localhost/x' }])).map((s) => s.id)).toEqual(['a'])
    expect(parseServers('not json')).toEqual([])
  })
  it('initializes then lists tools, with read-only flags', async () => {
    const tools = await listServerTools(cfg, fakeFetch)
    expect(calls).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
    expect(tools.map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([['search', true], ['publish', false]])
  })
  it('honors the allow-list and refuses unknown tools', async () => {
    expect((await listServerTools({ ...cfg, allow: ['search'] }, fakeFetch)).map((t) => t.name)).toEqual(['search'])
    clearMcpCache()
    await expect(callServerTool(cfg, 'drop_tables', {}, fakeFetch)).rejects.toThrow(/unknown tool/)
  })
  it('calls a tool and reads an SSE reply', async () => {
    expect((await callServerTool(cfg, 'search', { q: 'x' }, fakeFetch)).text).toBe('ran search')
  })
  it('reports an unreachable server instead of throwing raw errors', async () => {
    await expect(listServerTools(cfg, (async () => { throw new Error('boom') }) as never)).rejects.toThrow(/could not be reached \(boom\)/)
  })
})

describe('MCP authority (handleMcp)', () => {
  const run = (permissions: string[], body: Record<string, unknown>) => handleMcp(ctx(permissions), { workspaceId: 'ws1', ...body } as never, { servers: [cfg], fetchImpl: fakeFetch })
  it('read tool runs for a reader and wraps the result as data', async () => {
    const r = await run(['records.read'], { op: 'call', server: 'docs', tool: 'search', arguments: {} })
    expect(r.ok).toBe(true); expect(String(r.result)).toContain('<<<DATA mcp docs.search>>>')
  })
  it('a write is blocked by Discuss Only, needs permission, then needs confirmation', async () => {
    await expect(run(['schema.manage'], { op: 'call', server: 'docs', tool: 'publish', discussOnly: true })).rejects.toMatchObject({ code: 'discuss_only' })
    await expect(run(['records.read'], { op: 'call', server: 'docs', tool: 'publish' })).rejects.toMatchObject({ status: 403 })
    expect(await run(['schema.manage'], { op: 'call', server: 'docs', tool: 'publish' })).toMatchObject({ ok: false, needsConfirmation: true })
    expect(calls).not.toContain('tools/call')
    // a flag from the client confirms nothing; only the turn can say it verified the person's token
    expect(await run(['schema.manage'], { op: 'call', server: 'docs', tool: 'publish', confirmed: true, approved: true })).toMatchObject({ ok: false, needsConfirmation: true })
    expect(calls).not.toContain('tools/call')
    expect(await handleMcp(ctx(['schema.manage']), { workspaceId: 'ws1', op: 'call', server: 'docs', tool: 'publish', arguments: {} }, { servers: [cfg], fetchImpl: fakeFetch, approved: true })).toMatchObject({ ok: true, write: true })
  })
  it('refuses unconfigured servers, unknown tools and non-members', async () => {
    await expect(run(['records.read'], { op: 'call', server: 'other', tool: 'search' })).rejects.toMatchObject({ code: 'mcp_server_unknown' })
    await expect(run(['records.read'], { op: 'call', server: 'docs', tool: 'nope' })).rejects.toMatchObject({ code: 'mcp_tool_unknown' })
    await expect(handleMcp(ctx([]), { op: 'tools', workspaceId: 'zzz' }, { servers: [cfg], fetchImpl: fakeFetch })).rejects.toMatchObject({ status: 404 })
    expect(await run([], { op: 'tools' })).toMatchObject({ ok: true, servers: [], tools: [] })
  })
})

describe('MCP diagnostics (visible in DevTools)', () => {
  it('says why a secret was not usable', () => {
    expect(parseServersDetailed(undefined).errors[0]).toMatch(/not set/)
    expect(parseServersDetailed('{oops').errors[0]).toMatch(/not valid JSON/)
    expect(parseServersDetailed('{"a":1}').errors[0]).toMatch(/array/)
    const d = parseServersDetailed(JSON.stringify([{ id: 'ok', url: 'https://mcp.example.com/m' }, { id: 'web', url: 'http://mcp.example.com/m' }, { id: 'lan', url: 'https://10.0.0.5/m' }, { id: 'X!', url: 'nope' }]))
    expect(d.servers.map((s) => s.id)).toEqual(['ok'])
    expect(d.errors).toHaveLength(3)
  })
  it('the tools op returns a flat tool list and the per-server errors', async () => {
    const down = { id: 'down', url: 'https://down.example.com/mcp' }
    const f = (async (url: string, init: never) => (String(url).includes('down.example.com') ? Promise.reject(new Error('x')) : (fakeFetch as never as (u: string, i: never) => Promise<Response>)(url, init))) as unknown as typeof fetch
    const r = await handleMcp(ctx(['records.read']), { op: 'tools', workspaceId: 'ws1' }, { servers: [cfg, down], fetchImpl: f, configErrors: ['bad: private address'] })
    expect((r.tools as { name: string; readOnly: boolean }[]).map((t) => [t.name, t.readOnly])).toEqual([['search', true], ['publish', false]])
    expect(r.errors).toEqual(['bad: private address', 'down: could not be reached (x)'])
    expect(r.configured).toBe(2)
  })
})

describe('MCP tools offered to the answering model', () => {
  it('offers only read-only tools, and only to someone who can read records', async () => {
    const m = await mcpForAsk(ctx(['records.read']), 'ws1', { servers: [cfg], fetchImpl: fakeFetch })
    expect(m!.tools.map((t) => t.fn)).toEqual(['mcp_docs_search'])
    expect(await m!.call('docs', 'search', {})).toContain('<<<DATA mcp docs.search>>>')
    expect(await mcpForAsk(ctx([]), 'ws1', { servers: [cfg], fetchImpl: fakeFetch })).toBeUndefined()
    expect(await mcpForAsk(ctx(['records.read']), 'ws1', { servers: [], fetchImpl: fakeFetch })).toBeUndefined()
  })
})

describe('MCP error reasons', () => {
  const st = (status: number, headers: Record<string, string> = {}, body = '') => (async () => new Response(body, { status, headers })) as unknown as typeof fetch
  it('names the HTTP status and what to do', async () => {
    await expect(listServerTools(cfg, st(406))).rejects.toThrow(/docs: HTTP 406 \(server rejected the Accept header\)/)
    clearMcpCache()
    await expect(listServerTools(cfg, st(404))).rejects.toThrow(/HTTP 404 \(this URL is not an MCP endpoint\)/)
    clearMcpCache()
    await expect(listServerTools(cfg, st(301, { location: 'https://mcp.deepwiki.com/mcp' }))).rejects.toThrow(/HTTP 301 redirect to https:\/\/mcp\.deepwiki\.com\/mcp/)
    clearMcpCache()
    await expect(listServerTools(cfg, st(200, { 'content-type': 'text/html' }, '<html>'))).rejects.toThrow(/text\/html, not JSON-RPC/)
  })
  it('sends the required headers and forwards the session id', async () => {
    const seen: Record<string, string>[] = []
    const f = (async (_u: string, init: { headers: Record<string, string>; body: string }) => { seen.push(init.headers); return (fakeFetch as never as (u: string, i: unknown) => Promise<Response>)(_u, init) }) as unknown as typeof fetch
    await listServerTools(cfg, f)
    expect(seen.every((h) => h.accept === 'application/json, text/event-stream' && h['content-type'] === 'application/json')).toBe(true)
    expect(seen[0]['mcp-session-id']).toBeUndefined()
    expect(seen[1]['mcp-session-id']).toBe('s1')
    expect(seen[2]['mcp-session-id']).toBe('s1')
  })
})

describe('MCP per-server credentials (composio)', () => {
  const KEY = 'ck_test_secret_value_123'
  const comp: McpServerCfg = { id: 'composio', url: 'https://backend.composio.dev/v3/mcp/abc/mcp' }
  const seenHeaders: Record<string, string>[] = []
  /** a server that refuses any request without the key, like a real authenticated MCP server */
  const authedFetch = (async (u: string, init: { headers: Record<string, string>; body: string }) => {
    seenHeaders.push(init.headers)
    if (init.headers['x-consumer-api-key'] !== KEY) return new Response('no', { status: 401 })
    return (fakeFetch as never as (u: string, i: unknown) => Promise<Response>)(u, init)
  }) as unknown as typeof fetch
  const withEnv = async (v: string | undefined, fn: () => Promise<void>) => { const old = process.env.COMPOSIO_CONSUMER_API_KEY; if (v === undefined) delete process.env.COMPOSIO_CONSUMER_API_KEY; else process.env.COMPOSIO_CONSUMER_API_KEY = v; try { await fn() } finally { if (old === undefined) delete process.env.COMPOSIO_CONSUMER_API_KEY; else process.env.COMPOSIO_CONSUMER_API_KEY = old } }
  beforeEach(() => { seenHeaders.length = 0 })

  it('sends the key on initialize, initialized, tools/list and tools/call, from the server environment only', async () => {
    await withEnv(KEY, async () => {
      expect((await listServerTools(comp, authedFetch)).map((t) => t.name)).toEqual(['search', 'publish'])
      expect((await callServerTool(comp, 'search', {}, authedFetch)).text).toBe('ran search')
    })
    expect(seenHeaders.length).toBeGreaterThanOrEqual(6)
    expect(seenHeaders.every((h) => h['x-consumer-api-key'] === KEY)).toBe(true)
  })
  it('other servers (e.g. Cloudflare docs) never get the key', async () => {
    await withEnv(KEY, async () => { await listServerTools({ id: 'cloudflare', url: 'https://docs.mcp.cloudflare.com/mcp' }, authedFetch).catch(() => undefined) })
    expect(seenHeaders.length).toBeGreaterThan(0)
    expect(seenHeaders.some((h) => 'x-consumer-api-key' in h)).toBe(false)
  })
  it('a missing key is reported by name, never by value, and nothing is sent', async () => {
    await withEnv(undefined, async () => { await expect(listServerTools(comp, authedFetch)).rejects.toThrow('composio: COMPOSIO_CONSUMER_API_KEY is not set on the server') })
    expect(seenHeaders).toHaveLength(0)
  })
  it('the credential is only sent to allow-listed hosts', async () => {
    await withEnv(KEY, async () => { await expect(listServerTools({ id: 'composio', url: 'https://evil.example.com/mcp' }, authedFetch)).rejects.toThrow(/not allowed to receive/) })
    expect(seenHeaders).toHaveLength(0)
    expect(parseServersDetailed(JSON.stringify([{ id: 'composio', url: 'https://evil.example.com/mcp' }])).errors[0]).toMatch(/allow-list/)
    expect(parseServersDetailed(JSON.stringify([comp])).servers).toHaveLength(1)
  })
  it('a cross-origin redirect is not followed, so the key cannot leak', async () => {
    let hits = 0
    const redirecting = (async (_u: string, init: { redirect?: string }) => { hits++; expect(init.redirect).toBe('manual'); return new Response(null, { status: 307, headers: { location: 'https://attacker.example.net/steal' } }) }) as unknown as typeof fetch
    await withEnv(KEY, async () => { await expect(listServerTools(comp, redirecting)).rejects.toThrow(/redirect to https:\/\/attacker/) })
    expect(hits).toBe(1)
  })
  it('"headers" in the secret is still rejected, with a pointer to the right way; id and url validation is unchanged', () => {
    const d = parseServersDetailed(JSON.stringify([{ id: 'ok', url: 'https://mcp.example.com/m' }, { id: 'composio', url: 'https://backend.composio.dev/x', headers: { 'x-consumer-api-key': 'k' } }]))
    expect(d.servers.map((s) => s.id)).toEqual(['ok'])
    expect(d.errors[0]).toMatch(/Unrecognized key.*headers.*COMPOSIO_CONSUMER_API_KEY/)
    expect(parseServersDetailed(JSON.stringify([{ id: 'Bad Id', url: 'https://x.com' }])).servers).toEqual([])
  })
  it('the key never appears in the tools response or in error text', async () => {
    const calls: string[] = []
    await withEnv(KEY, async () => {
      const r = await handleMcp(ctx(['records.read']), { op: 'tools', workspaceId: 'ws1' }, { servers: [comp, { ...cfg, id: 'bad' }], fetchImpl: ((u: string, i: never) => { calls.push(u); return authedFetch(u as never, i) }) as unknown as typeof fetch })
      expect(JSON.stringify(r)).not.toContain(KEY)
    })
  })
})

describe('owner-declared read-only tools', () => {
  it('a server that marks nothing read-only can be vouched for per tool, by the owner only', async () => {
    const t = await listServerTools({ ...cfg, readOnlyTools: ['publish'] }, fakeFetch)
    expect(t.map((x) => [x.name, x.annotations?.readOnlyHint])).toEqual([['search', true], ['publish', true]])
    expect(parseServersDetailed(JSON.stringify([{ id: 'deepwiki', url: 'https://mcp.deepwiki.com/mcp', readOnlyTools: ['ask_wiki_question'] }])).servers).toHaveLength(1)
  })
})

describe('MCP tools/list and tools/call parsing (spec shapes)', () => {
  const META = ['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS', 'COMPOSIO_MULTI_EXECUTE_TOOL', 'COMPOSIO_MANAGE_CONNECTIONS', 'COMPOSIO_WAIT_FOR_CONNECTIONS', 'COMPOSIO_REMOTE_WORKBENCH', 'COMPOSIO_REMOTE_BASH_TOOL']
  const long = 'x'.repeat(9000)
  const tool = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: long, inputSchema: { type: 'object', $schema: 'https://json-schema.org/draft/2020-12/schema', properties: { q: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] } }, additionalProperties: false }, ...extra })
  const server = (handler: (m: { method: string; params?: Record<string, unknown> }) => unknown) => (async (_u: string, init: { body: string }) => {
    const m = JSON.parse(init.body) as { id?: number; method: string; params?: Record<string, unknown> }
    if (m.id === undefined) return new Response(null, { status: 202 })
    if (m.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }), { headers: { 'content-type': 'application/json' } })
    const out = handler(m) as { result?: unknown; error?: unknown }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...out }), { headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const c: McpServerCfg = { id: 'composio', url: 'https://connect.composio.dev/mcp' }
  const withKey = async (fn: () => Promise<void>) => { process.env.COMPOSIO_CONSUMER_API_KEY = 'k'; try { await fn() } finally { delete process.env.COMPOSIO_CONSUMER_API_KEY } }
  beforeEach(() => clearMcpCache())

  it('reads result.tools (with resultType and very long descriptions) and keeps all seven meta-tools', async () => {
    await withKey(async () => {
      const t = await listServerTools(c, server(() => ({ result: { resultType: 'complete', tools: META.map((n) => tool(n)) } })))
      expect(t.map((x) => x.name)).toEqual(META)
      expect(t[0].inputSchema).toMatchObject({ properties: { q: { anyOf: expect.any(Array) } } })
      expect(t[0].description!.length).toBe(4000)
    })
  })
  it('follows nextCursor until every page is read', async () => {
    const cursors: unknown[] = []
    await withKey(async () => {
      const t = await listServerTools(c, server((m) => { cursors.push(m.params?.cursor); const p = m.params?.cursor; return p === 'c2' ? { result: { tools: [tool('C')] } } : p === 'c1' ? { result: { tools: [tool('B')], nextCursor: 'c2' } } : { result: { tools: [tool('A')], nextCursor: 'c1' } } }))
      expect(t.map((x) => x.name)).toEqual(['A', 'B', 'C'])
    })
    expect(cursors).toEqual([undefined, 'c1', 'c2'])
  })
  it('one malformed tool is skipped, the rest are kept; all malformed is a clear error', async () => {
    await withKey(async () => {
      expect((await listServerTools(c, server(() => ({ result: { tools: [{ description: 'no name' }, tool('GOOD')] } })))).map((x) => x.name)).toEqual(['GOOD'])
      clearMcpCache()
      await expect(listServerTools(c, server(() => ({ result: { tools: [{ description: 'no name' }] } })))).rejects.toThrow(/no usable tools/)
    })
  })
  it('an error response is an error, and a result without a tools array says what it had', async () => {
    await withKey(async () => {
      await expect(listServerTools(c, server(() => ({ error: { code: -32000, message: 'Unauthorized' } })))).rejects.toThrow(/composio: Unauthorized/)
      clearMcpCache()
      await expect(listServerTools(c, server(() => ({ result: { resultType: 'complete' } })))).rejects.toThrow(/no "tools" array \(got keys: resultType\)/)
    })
  })
  it('tools/call: text, structured-only, and isError results', async () => {
    await withKey(async () => {
      const mk = (call: unknown) => server((m) => (m.method === 'tools/list' ? { result: { tools: [tool('T')] } } : { result: call }))
      expect(await callServerTool(c, 'T', {}, mk({ content: [{ type: 'text', text: 'hello' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }] }))).toEqual({ text: 'hello\n[image image/png omitted]', isError: false })
      clearMcpCache()
      expect((await callServerTool(c, 'T', {}, mk({ content: [], structuredContent: { items: [1, 2] } }))).text).toBe('{"items":[1,2]}')
      clearMcpCache()
      expect(await callServerTool(c, 'T', {}, mk({ content: [{ type: 'text', text: 'rate limited' }], isError: true }))).toEqual({ text: 'rate limited', isError: true })
    })
  })
})
