import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { apps, integrationNames } from '#/genius/integrations'
import { connections, ownerId, composioServers, validEndpoint } from '#/server/genius/composio'
import { clearMcpCache, handleMcp, mcpForAsk, previewMcp, listServerTools } from '#/server/genius/mcp'
import { directTool, safeRead, checkArguments } from '#/server/genius/externalPolicy'
import { ask } from '#/server/genius/assistant'
import { MemoryIdempotency } from '#/genius/turn/idempotency'
import { ConfirmationAuthority } from '#/genius/turn/confirmation'
import { buildRegistry } from '#/server/genius/turn'
import { runTurn } from '#/genius/turn/runTurn'
import type { CrmCtx } from '#/server/crm/context'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
const ws = 'ws1'
const ctx = {
  userId: 'member1',
  config: { supabaseUrl: 'https://project.example.org', serviceRoleKey: 'test-only' },
  repo: {
    listWorkspaces: async () => [{ id: ws, permissions: ROLE_PERMISSIONS.owner }],
    snapshot: async () => ({ modules: [] }),
    listModules: async () => [],
  },
} as unknown as CrmCtx
let extraTools: string[] = []
let owner = '',
  active = true,
  dispatch = 0
let calls: { url: string; method: string; data: any }[] = []
const fake: typeof fetch = async (input, init) => {
  const url = String(input),
    method = init?.method ?? 'GET',
    data = init?.body ? JSON.parse(String(init.body)) : {}
  calls.push({ url, method, data })
  if (init?.redirect === 'error') throw new TypeError('Invalid redirect value') // as the Workers runtime does
  if (url.includes('/auth_configs?')) return Response.json({ items: [] })
  if (url.includes('genius_mcp_receipts')) return new Response(null, { status: 201 })
  if (url.includes('connected_accounts?'))
    return Response.json({
      items: [
        { user_id: 'somebody_else', id: 'ca_1', status: 'ACTIVE', toolkit: { slug: 'gmail' } },
        ...(active
          ? [{ user_id: owner, id: 'ca_private', status: 'ACTIVE', toolkit: { slug: 'hubspot' }, token: 'redact-me' }]
          : []),
      ],
    })
  if (url.endsWith('/session'))
    return Response.json({ session_id: 'trs_test', mcp: { url: 'https://mcp.composio.dev/test' } })
  if (url.endsWith('/link')) return Response.json({ redirect_url: 'https://connect.composio.dev/oauth' })
  if (data.method === 'notifications/initialized') return new Response(null, { status: 202 })
  const rpc = (result: unknown) => Response.json({ id: 1, jsonrpc: '2.0', result })
  if (data.method === 'initialize') return rpc({ protocolVersion: '2025-03-26' })
  if (data.method === 'tools/list') {
    const names=[...extraTools, 'HUBSPOT_GET_DEAL','HUBSPOT_CREATE_TASK','HUBSPOT_DELETE_CONTACT','COMPOSIO_MULTI_EXECUTE_TOOL']
    const paged=extraTools.length===61,offset=paged&&data.params?.cursor==='page2'?30:0
    const page=paged?names.slice(offset,offset===30?undefined:30):names
    return rpc({tools:page.map(name=>({name,description:name,inputSchema:{type:'object',properties:{title:{type:'string'}}}})),...(paged&&offset===0?{nextCursor:'page2'}:{})})
  }
  if (data.method === 'tools/call') {
    if (data.params.name === 'HUBSPOT_CREATE_TASK') dispatch++
    return rpc({ content: [{ type: 'text', text: 'Verified test result' }] })
  }
  throw Error('Unexpected fetch')
}
beforeEach(async () => {
  vi.stubEnv('COMPOSIO_API_KEY', 'unit-only')
  vi.stubEnv('SITE_URL', 'https://app.example.org')
  vi.stubEnv('COMPOSIO_TOOLKITS', 'hubspot,gmail')
  vi.stubGlobal('fetch', fake)
  clearMcpCache()
  owner = await ownerId(ctx, ws)
  calls = []
  dispatch = 0
  active = true
  extraTools = []
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  clearMcpCache()
})
describe('Private Genius integrations', () => {
  it('routes named tools, preserving ordinary email requests', () => {
    expect(apps.length).toBe(166)
    expect(apps.filter(a=>a.slug==='docusign')).toHaveLength(1)
    for(const slug of ['enigma','conveyor','_21risk','identitycheck'])expect(integrationNames(`Use @${slug}`)).toEqual([slug])
    expect(integrationNames('check 21RISK audit reports')).toEqual(['_21risk'])
    expect(integrationNames('there is a conveyor in the warehouse')).toEqual([])
    expect(integrationNames('HubSpot mein deals dikhao')).toEqual(['hubspot'])
    expect(integrationNames('Show open opportunities in Salesforce')).toEqual(['salesforce'])
    expect(integrationNames('create a contact for someone@gmail.com')).toEqual([])
    expect(integrationNames('make a list and close the deal')).toEqual([])
  })
  it('hides tokens and unrelated accounts, and refuses nonmembers', async () => {
    const r = await connections(ctx, { op: 'list', workspaceId: ws })
    expect(r).toMatchObject({ accounts: [{ slug: 'hubspot' }] })
    expect(JSON.stringify(r)).not.toContain('redact-me')
    expect(await ownerId(ctx, 'ws2')).not.toBe(owner)
    await expect(connections(ctx, { op: 'list', workspaceId: 'ws2' })).rejects.toMatchObject({ status: 403 })
  })
  it('pins consent to SITE_URL and a private account', async () => {
    active = false
    await connections(ctx, { op: 'connect', workspaceId: ws, slug: 'hubspot' })
    expect(calls.at(-1)?.data).toMatchObject({
      callback_url: 'https://app.example.org/integrations?tab=genius',
      experimental: { account_type: 'PRIVATE' },
    })
    expect(validEndpoint('https://mcp.composio.dev.example.org')).toBe(false)
  })
  it('chat return is same workspace and exact conversation; status only lists own active accounts without catalogue calls', async()=>{
    const status=await connections(ctx,{op:'status',workspaceId:ws})
    expect(status).toMatchObject({configured:true,accounts:[{slug:'hubspot',status:'ACTIVE'}]})
    expect(JSON.stringify(status)).not.toContain('ca_private')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('connected_accounts?')
    await expect(connections(ctx,{op:'status',workspaceId:'ws2'})).rejects.toMatchObject({status:403})
    active=false
    const { MemoryConnectReturns }=await import('#/server/genius/connectReturn')
    const store=new MemoryConnectReturns()
    await connections(ctx,{op:'connect',workspaceId:ws,slug:'hubspot',chatReturn:{threadId:'chat_one'}},fake,'https://app.example.org',store)
    expect(store.rows.size).toBe(0)
    expect(calls.at(-1)?.data.callback_url).toBe('https://app.example.org/genius?w=ws1&chat=chat_one&connection=hubspot')
    expect(dispatch).toBe(0)
  })
  it('pins discovery to one approved target and filters credentials and unsafe tools', async () => {
    const [s] = await composioServers(ctx, ws, fake, ['hubspot'])
    expect(calls.at(-1)?.data.connected_accounts.hubspot).toEqual(['ca_private'])
    expect((await listServerTools(s, fake)).map((t) => t.name)).toEqual(['HUBSPOT_GET_DEAL', 'HUBSPOT_CREATE_TASK'])
    expect(directTool('hubspot', 'HUBSPOT_DELETE_CONTACT')).toBe(false)
    expect(safeRead('hubspot', 'HUBSPOT_CREATE_TASK', true)).toBe(false)
    expect(() => checkArguments({ record: { connected_account_id: 'ca_bad' } })).toThrow()
  })
  it('discovers full exact app inventory including nonexecutable actions without exposing them to Genius', async()=>{
    const [cfg]=await composioServers(ctx,ws,fake,['hubspot'])
    extraTools=Array.from({length:61},(_,i)=>'HUBSPOT_GET_FIXTURE_'+i)
    const all=await connections(ctx,{op:'inventory',workspaceId:ws,server:cfg.id})
    expect(all).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:'HUBSPOT_DELETE_CONTACT',status:'blocked'}),expect.objectContaining({name:'HUBSPOT_GET_FIXTURE_60',status:'approval'})])})
    expect(JSON.stringify(all)).not.toContain('COMPOSIO_MULTI_EXECUTE_TOOL')
    const m=await mcpForAsk(ctx,ws,{message:'Use @hubspot',proposeWrites:true})
    expect(m).toBeTruthy()
    const discovered=await m!.search!('HUBSPOT_GET_FIXTURE_60')
    expect(discovered[0]).toMatchObject({tool:'HUBSPOT_GET_FIXTURE_60',write:true})
    expect(discovered.some(t=>t.tool==='HUBSPOT_DELETE_CONTACT')).toBe(false)
    expect(dispatch).toBe(0)
  })
  it('allows reads and refuses an unapproved or disconnected write', async () => {
    const m = await mcpForAsk(ctx, ws, { message: 'Show my deals in HubSpot', proposeWrites: true })
    const server = m!.tools[0].server
    expect(await m!.call(server, 'HUBSPOT_GET_DEAL', {})).toContain('Verified test result')
    await expect(m!.call(server, 'HUBSPOT_CREATE_TASK', {})).rejects.toThrow()
    const op = {
      op: 'call' as const,
      workspaceId: ws,
      server,
      tool: 'HUBSPOT_CREATE_TASK',
      arguments: { title: 'demo' },
    }
    await expect(handleMcp(ctx, { ...op, discussOnly: true })).rejects.toMatchObject({ status: 403 })
    expect(await handleMcp(ctx, op)).toMatchObject({ needsConfirmation: true })
    active = false
    await expect(handleMcp(ctx, op, { approved: true, approvalId: 'once' })).rejects.toMatchObject({ status: 404 })
    expect(dispatch).toBe(0)
  })
  it('routes a model proposal through the signed gate and only dispatches once', async () => {
    const store = new MemoryIdempotency()
    const confirm = new ConfirmationAuthority({ secret: 'unit-test-signature-only-0123456789abcdef', store })
    const message = 'Create a task in HubSpot called Follow up'
    const mcp = await mcpForAsk(ctx, ws, { message, proposeWrites: true })
    const fn = mcp!.tools.find((t) => t.write)!.fn
    const r = await ask(
      {
        userId: ctx.userId,
        repo: ctx.repo,
        ai: {} as never,
        mcp,
        model: (async () => ({ content: '', toolCalls: [{ name: fn, arguments: '{"title":"Follow up"}' }] })) as never,
        proposeExternal: async (server, tool, args) => {
          const input = { server, tool, arguments: args }
          const p = await previewMcp(ctx, { op: 'call', workspaceId: ws, ...input })
          if (p.kind !== 'approve') throw Error('missing card')
          return confirm.issue({
            principalId: ctx.userId,
            workspaceId: ws,
            capability: 'mcp.call',
            args: input,
            preview: p.preview,
          })
        },
      },
      { op: 'ask', workspaceId: ws, message },
    )
    expect(r.approvals).toHaveLength(1)
    expect(dispatch).toBe(0)
    const card = r.approvals[0]
    const registry = buildRegistry({ ctx, workspaceId: ws, snapshot: { modules: [] }, confirm })
    const apply = () =>
      runTurn(
        {
          surface: 'integration',
          workspaceId: ws,
          input: { type: 'capability', capability: 'mcp.call', args: { ...card.args, confirmation: card.token } },
        },
        {
          principal: { kind: 'user', id: ctx.userId, permissions: [...ROLE_PERMISSIONS.owner] },
          registry,
          idempotency: store,
          confirm,
        },
      )
    expect((await apply()).output).toMatchObject({ ok: true })
    await apply().catch(() => {})
    expect(dispatch).toBe(1)
    expect(calls.some((c) => c.method === 'PATCH' && c.data.state === 'accepted')).toBe(true)
  })
  it('completes an open SSE response without waiting for disconnect', async () => {
    const send: typeof fetch = async (_, i) => {
      const msg = JSON.parse(String(i?.body))
      if (!msg.id) return new Response(null, { status: 202 })
      const result = msg.method === 'initialize' ? {} : { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ id: 1, result }) + '\n\n'))
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    expect(await listServerTools({ id: 'example', url: 'https://example.org/mcp' }, send)).toHaveLength(1)
  })
  it('sends no redirect mode the Workers runtime refuses, and explains provider failures', async () => {
    const seen: (string | undefined)[] = []
    const rejecting: typeof fetch = async (_, init) => {
      seen.push(init?.redirect)
      return Response.json({ error: { message: 'bad key ak_abcdefghijk' } }, { status: 401 })
    }
    await expect(composioServers(ctx, ws, rejecting, ['hubspot'])).rejects.toThrow('rejected the API key')
    expect(seen).toEqual(['manual'])
    const offline: typeof fetch = async () => {
      throw new TypeError('network down')
    }
    await expect(composioServers(ctx, ws, offline, ['hubspot'])).rejects.toThrow('could not reach Composio')
  })
  it('shows unfinished and expired accounts but never gives them tools', async () => {
    const states: typeof fetch = async (input, init) =>
      String(input).includes('connected_accounts?')
        ? Response.json({
            items: [{ user_id: owner, id: 'ca_old', status: 'EXPIRED', toolkit: { slug: 'hubspot' } }],
          })
        : fake(input, init)
    const r = await connections(ctx, { op: 'list', workspaceId: ws, returned: 'ca_old' }, states)
    expect(r).toMatchObject({ accounts: [{ status: 'EXPIRED' }], returned: { status: 'EXPIRED' } })
    await expect(composioServers(ctx, ws, states, ['hubspot'])).rejects.toMatchObject({ code: 'not_connected' })
    const other = await connections(ctx, { op: 'list', workspaceId: ws, returned: 'ca_someone_else' }, states)
    expect(other).toMatchObject({ returned: null })
  })
  it('refuses consent when SITE_URL is another site', async () => {
    await expect(
      connections(ctx, { op: 'connect', workspaceId: ws, slug: 'hubspot' }, fake, 'https://other.example.org'),
    ).rejects.toMatchObject({ code: 'site_url_mismatch' })
    expect(calls.some((c) => c.url.endsWith('/link'))).toBe(false)
  })
  it('uses exactly the apps picked with @, even for ambiguous names', () => {
    expect(integrationNames('@slack show channels')).toEqual(['slack'])
    expect(integrationNames('what is slack? @hubspot list deals')).toEqual(['hubspot'])
    expect(integrationNames('@notapp hello')).toEqual([])
    expect(integrationNames('mail me at someone@gmail.com')).toEqual([])
  })
  it('does not replace a missing or blocked exact ID, wrong app, or unrelated search with a different action', async()=>{
    extraTools=Array.from({length:61},(_,i)=>`HUBSPOT_GET_FIXTURE_${i}`)
    const m=await mcpForAsk(ctx,ws,{message:'@hubspot show my deals',proposeWrites:true})
    expect(m!.tools.length).toBeLessThanOrEqual(40)
    expect(await m!.search!("Don't use HUBSPOT_GET_FIXTURE_60")).toEqual([])
    expect(await m!.search!('GMAIL_SEND_EMAIL')).toEqual([])
    expect(await m!.search!('HUBSPOT_DELETE_CONTACT')).toEqual([])
    expect(await m!.search!('@gmail send email')).toEqual([])
    expect(await m!.search!('astronomy telescope')).toEqual([])
    expect((await m!.search!('HUBSPOT_GET_FIXTURE_60')).map(t=>t.tool)).toContain('HUBSPOT_GET_FIXTURE_60')
    const blank=await mcpForAsk(ctx,ws,{wanted:['hubspot'],message:'astronomy telescope',proposeWrites:true})
    expect(blank?.tools).toEqual([])
    expect(blank?.search).toBeTypeOf('function')
    expect(dispatch).toBe(0)
  })
  it('ranks a tool by what it does, not only its name', async () => {
    const { relevance } = await import('#/server/genius/externalPolicy')
    const a = relevance('GMAIL_FETCH_EMAILS', 'show my unread emails', 'Fetch emails from the inbox')
    const b = relevance('GMAIL_CREATE_LABEL', 'show my unread emails', 'Create a label')
    expect(a).toBeGreaterThan(b)
  })
  it('reads an @app message as an instruction, and classifies reads by their verb', async () => {
    const { turnWriteAuthority } = await import('#/genius/intelligence/authority')
    const { actionText } = await import('#/genius/intelligence/chatAction')
    expect(turnWriteAuthority(actionText('@hubspot add this in contacts: Sam, sam@example.com'), {}).allowed).toBe(true)
    expect(turnWriteAuthority(actionText('@hubspot update the job title of a@b.com to Head'), {}).allowed).toBe(true)
    expect(safeRead('hubspot', 'HUBSPOT_GET_BLOG_POST', true)).toBe(true)
    expect(safeRead('hubspot', 'HUBSPOT_WHO_AM_I', true)).toBe(true)
    expect(safeRead('hubspot', 'HUBSPOT_CREATE_NOTE', true)).toBe(false)
  })
  it('shrinks an oversized tool schema and explains failures in plain words', async () => {
    const { fitGeminiSchema } = await import('#/server/ai/gemini')
    const { explainFailure } = await import('#/server/genius/externalPolicy')
    const big = { type: 'object', properties: { updates: { type: 'object', properties: Object.fromEntries(Array.from({ length: 800 }, (_, i) => ['f' + i, { type: 'object', description: 'x'.repeat(60), properties: { a: { type: 'string' } } }])) } } }
    const fit = fitGeminiSchema(big) as object
    expect(JSON.stringify(fit).length).toBeLessThanOrEqual(30_000)
    expect(fitGeminiSchema({ type: 'object', properties: { a: { type: 'string' } } })).toEqual({ type: 'object', properties: { a: { type: 'string' } } })
    expect(explainFailure('403 Forbidden: requires scope workflows-read')).toMatch(/permission/)
    expect(explainFailure('401 token expired')).toMatch(/expired/)
    expect(explainFailure('boom')).not.toMatch(/boom/)
  })
  it('keeps using the app picked a moment ago for a follow-up', async () => {
    const { stickyApps } = await import('#/genius/integrations')
    expect(stickyApps('change his name to Abdul', ['user: @hubspot find Abdullah', 'assistant: I found the contact'])).toBe('change his name to Abdul @hubspot')
    expect(stickyApps('@slack show channels', ['user: @hubspot find Abdullah'])).toBe('@slack show channels')
    expect(stickyApps('hello', ['user: show my deals'])).toBe('hello')
  })
  it('lets the model search the whole tool list of a connected app, and allows bulk reads', async () => {
    extraTools = Array.from({ length: 60 }, (_, i) => 'HUBSPOT_LIST_THING' + i)
    const m = await mcpForAsk(ctx, ws, { message: 'show my things in HubSpot', proposeWrites: true })
    expect(m!.search).toBeTypeOf('function')
    const before = m!.tools.length
    const found = await m!.search!('create a task')
    expect(found.some((t) => t.tool === 'HUBSPOT_CREATE_TASK')).toBe(true)
    expect(m!.tools.length).toBeGreaterThan(before)
    expect(directTool('hubspot', 'HUBSPOT_READ_BATCH_OF_CRM_OBJECTS_BY_ID_OR_PROPERTY_VALUES')).toBe(true)
    expect(directTool('hubspot', 'HUBSPOT_ARCHIVE_BATCH_OF_OBJECTS')).toBe(false)
    expect(directTool('hubspot', 'HUBSPOT_CREATE_BATCH_OF_OBJECTS')).toBe(false)
  })
})
