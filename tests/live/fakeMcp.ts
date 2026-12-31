/** A tool server inside this process at https://tools.example.com/mcp: `find` only reads, `publish` changes something, `broken` always fails. */
export const FAKE_MCP = 'https://tools.example.com/mcp'
export const ran: string[] = []
export function fakeMcp(init?: RequestInit): Response {
  const m = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } }
  if (m.id === undefined) return new Response(null, { status: 202 })
  const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } })
  if (m.method === 'initialize') return ok({ protocolVersion: '2025-03-26', capabilities: {} })
  if (m.method === 'tools/list') return ok({ tools: [
    { name: 'find', description: 'Find a document', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    { name: 'publish', description: 'Publish a document', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
    { name: 'broken', description: 'Fails', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] })
  if (m.method !== 'tools/call') return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no such method' } }))
  if (m.params?.name === 'broken') return ok({ isError: true, content: [{ type: 'text', text: 'out of order' }] })
  ran.push(`${m.params?.name}:${JSON.stringify(m.params?.arguments ?? {})}`)
  return ok({ content: [{ type: 'text', text: `did ${m.params?.name}` }] })
}
