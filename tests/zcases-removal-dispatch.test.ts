import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { connections, ownerId, composioServers } from '#/server/genius/composio'
import { clearMcpCache, handleMcp, mcpForAsk, previewMcp } from '#/server/genius/mcp'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { MemoryIdempotency } from '#/genius/turn/idempotency'

/** A disposable HubSpot double: archive one contact through the real signed MCP path, then read it back independently. */
const ws = 'removalfixture'
let owner = '', perms: string[] = [], sent: { name: string; args: unknown }[] = [], archived = new Set<string>()
const ctx = { userId: 'removalfixture', config: { supabaseUrl: 'https://unit.example.org', serviceRoleKey: 'synthetic-only' }, repo: { listWorkspaces: async () => [{ id: ws, permissions: perms }] } } as unknown as CrmCtx
const rpc = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
const idSchema = (k: string) => ({ type: 'object', required: [k], additionalProperties: false, properties: { [k]: { type: 'string' } } })
const fake: typeof fetch = async (input, init) => {
  const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : {}
  if (url.includes('genius_mcp_receipts')) return new Response(null, { status: 201 })
  if (url.includes('connected_accounts?')) return Response.json({ items: [{ user_id: owner, id: 'ca_hub', status: 'ACTIVE', toolkit: { slug: 'hubspot' } }] })
  if (url.endsWith('/session')) return Response.json({ session_id: 'trs_test', mcp: { url: 'https://mcp.composio.dev/fixture' } })
  if (body.method === 'initialize') return rpc({})
  if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (body.method === 'tools/list') return rpc({ tools: [
    { name: 'HUBSPOT_GET_CONTACT', inputSchema: idSchema('contactId'), annotations: { readOnlyHint: true } },
    { name: 'HUBSPOT_ARCHIVE_CONTACT', inputSchema: idSchema('contactId') },
    { name: 'HUBSPOT_ARCHIVE_CONTACTS', inputSchema: { type: 'object' } },
    { name: 'HUBSPOT_DELETE_CONTACT_GDPR', inputSchema: idSchema('objectId') },
  ] })
  if (body.method === 'tools/call') {
    const { name, arguments: args } = body.params
    sent.push({ name, args })
    if (name === 'HUBSPOT_ARCHIVE_CONTACT') { archived.add(args.contactId); return rpc({ structuredContent: { successful: true, data: { id: args.contactId } }, content: [] }) }
    if (name === 'HUBSPOT_GET_CONTACT') return rpc({ structuredContent: { successful: true, data: { id: args.contactId, archived: archived.has(args.contactId) } }, content: [] })
  }
  throw Error('Unexpected network')
}
beforeEach(async () => { vi.stubEnv('COMPOSIO_API_KEY', 'synthetic-only'); vi.stubEnv('COMPOSIO_TOOLKITS', 'hubspot'); vi.stubGlobal('fetch', fake); clearMcpCache(); owner = await ownerId(ctx, ws); perms = [...ROLE_PERMISSIONS.owner]; sent = []; archived = new Set() })
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); clearMcpCache() })

describe('HubSpot archive through the signed approval path (simulated provider)', () => {
  it('inventory and chat both mark a removal as restricted when the caller lacks its required permission',async()=>{
    perms=perms.filter(p=>p!=='records.delete')
    const [server]=await composioServers(ctx,ws,fake,['hubspot'])
    const inv=await connections(ctx,{op:'inventory',workspaceId:ws,server:server.id},fake)
    expect(inv).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:'HUBSPOT_ARCHIVE_CONTACT',status:'restricted',restriction:'Requires removal permission'})])})
    const a=await mcpForAsk(ctx,ws,{wanted:['hubspot'],message:'archive a contact',proposeWrites:true,fetchImpl:fake})
    expect((a?.tools??[]).some(t=>t.tool==='HUBSPOT_ARCHIVE_CONTACT')).toBe(false)
    expect((await a?.search?.('HUBSPOT_ARCHIVE_CONTACT')??[])).toEqual([])
    expect(sent).toEqual([])
  })
  it('Z33: one named contact is previewed as a reversible archive, approved once, dispatched once, and verified by an independent read', async () => {
    const m = await mcpForAsk(ctx, ws, { message: 'HubSpot se Ali ka contact delete kar do', proposeWrites: true })
    const tools = m!.tools.map((t) => t.tool)
    expect(tools).toContain('HUBSPOT_ARCHIVE_CONTACT')
    expect(tools).not.toContain('HUBSPOT_ARCHIVE_CONTACTS')
    expect(tools).not.toContain('HUBSPOT_DELETE_CONTACT_GDPR')
    const server = m!.tools[0].server
    const op = { op: 'call' as const, workspaceId: ws, server, tool: 'HUBSPOT_ARCHIVE_CONTACT', arguments: { contactId: '51' } }
    const p = await previewMcp(ctx, op)
    if (p.kind !== 'approve') throw Error('expected an approval card')
    expect(p.preview.items[0]).toMatchObject({ destructive: true })
    expect(p.preview.items[0].changes.slice(0, 2).map((c) => c.after)).toEqual(['Archive', 'Yes'])
    expect(sent).toEqual([])
    const authority = new ConfirmationAuthority({ secret: 'synthetic-signature-never-real-123456', store: new MemoryIdempotency() })
    const binding = { principalId: ctx.userId, workspaceId: ws, capability: 'mcp.call', args: { server, tool: op.tool, arguments: op.arguments } }
    const card = await authority.issue({ ...binding, preview: p.preview })
    // a changed target or another person cannot use this approval
    await expect(authority.verify(card.token, { ...binding, args: { ...binding.args, arguments: { contactId: '52' } } })).rejects.toBeTruthy()
    await expect(authority.verify(card.token, { ...binding, principalId: 'someone-else' })).rejects.toBeTruthy()
    const claims = await authority.verify(card.token, binding)
    await authority.consume(claims, 'removal-1')
    // the same approval cannot be redeemed twice
    await expect(authority.consume(claims, 'removal-1')).rejects.toBeTruthy()
    expect(await handleMcp(ctx, op, { approved: true, approvalId: claims.jti, approvedContract: p.preview.toolContract })).toMatchObject({ ok: true, write: true })
    expect(sent.map((s) => s.name)).toEqual(['HUBSPOT_ARCHIVE_CONTACT'])
    expect(await m!.call(server, 'HUBSPOT_GET_CONTACT', { contactId: '51' })).toContain('"archived":true')
  })
  it('refuses before dispatch: no delete right, Discuss Only, a broad selector, and permanent deletion that is not configured', async () => {
    const m = await mcpForAsk(ctx, ws, { message: '@hubspot archive contact 51', proposeWrites: true })
    const server = m!.tools[0].server
    const op = { op: 'call' as const, workspaceId: ws, server, tool: 'HUBSPOT_ARCHIVE_CONTACT', arguments: { contactId: '51' } }
    await expect(handleMcp(ctx, { ...op, discussOnly: true })).rejects.toMatchObject({ code: 'discuss_only' })
    await expect(handleMcp(ctx, { ...op, arguments: { contactId: '51', filter: 'all' } })).rejects.toMatchObject({ code: 'needs_clarification' })
    await expect(handleMcp(ctx, { ...op, tool: 'HUBSPOT_ARCHIVE_CONTACTS', arguments: {} })).rejects.toBeTruthy()
    await expect(handleMcp(ctx, { ...op, tool: 'HUBSPOT_DELETE_CONTACT_GDPR', arguments: { objectId: '51' } })).rejects.toBeTruthy()
    perms = perms.filter((p) => p !== 'records.delete')
    await expect(handleMcp(ctx, op, { approved: true, approvalId: 'x' })).rejects.toMatchObject({ code: 'forbidden' })
    perms = [...ROLE_PERMISSIONS.member]
    await expect(handleMcp(ctx, op)).rejects.toMatchObject({ code: 'forbidden' })
    expect(sent).toEqual([])
  })
})
