import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CrmCtx } from '#/server/crm/context'
import { clearMcpCache } from '#/server/genius/mcp'
import { ownerId } from '#/server/genius/composio'
import { connectedVerificationAccounts, connectedVerificationProviders, providerVerify, type ProviderVerificationInput } from '#/server/verification/providers'

const workspaceId = 'fixture-workspace'
const ctx = {
  userId: 'fixture-user',
  config: { supabaseUrl: 'https://fixture.example' },
  repo: { listWorkspaces: async () => [{ id: workspaceId, permissions: ['records.read'] }] },
} as unknown as CrmCtx
const email = 'test@business.example'
const cases = {
  hunter: { tool: 'HUNTER_EMAIL_VERIFIER', args: { email }, response: { data: { email, status: 'valid', result: 'deliverable' } } },
  zerobounce: { tool: 'ZEROBOUNCE_VALIDATE_EMAIL', args: { email }, response: { address: email, status: 'valid', sub_status: '' } },
  apollo: { tool: 'APOLLO_PEOPLE_ENRICHMENT', args: { email, reveal_personal_emails: false, reveal_phone_number: false }, response: { person: { email, email_status: 'verified' } } },
  linkedin: { tool: 'LINKEDIN_GET_COMPANY_INFO', args: { organization_id: 12345 }, response: { id: 12345, localizedName: 'Fixture Co' } },
}
type Slug = keyof typeof cases
let slug: Slug = 'hunter', owner = '', mode = 'ok', response: unknown, sent: unknown[] = []
const rpc = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
const fake: typeof fetch = async (input, init) => {
  const url = String(input)
  const body = init?.body ? JSON.parse(String(init.body)) : {}
  if (url.includes('connected_accounts?')) {
    expect(new URL(url).searchParams.get('user_ids')).toBe(owner)
    expect(new URL(url).searchParams.get('account_type')).toBe('PRIVATE')
    const item = { user_id: owner, id: 'ca_fixture', status: 'ACTIVE', toolkit: { slug } }
    return Response.json({ items: [
      { ...item, user_id: 'wrong-owner', id: 'ca_other' },
      ...(mode === 'disconnected' ? [] : [item]),
      ...(mode === 'ambiguous' ? [{ ...item, id: 'ca_second' }] : []),
    ] })
  }
  if (url.endsWith('/session')) {
    expect(body.user_id).toBe(owner)
    expect(body.connected_accounts).toEqual({ [slug]: ['ca_fixture'] })
    return Response.json({ session_id: 'trs_fixture', mcp: { url: 'https://mcp.composio.dev/verify' } })
  }
  if (body.method === 'initialize') return rpc({})
  if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (body.method === 'tools/list') {
    const expected = cases[slug]
    const properties = Object.fromEntries(Object.entries(expected.args).map(([k, v]) => [k, { type: typeof v }]))
    return rpc({ tools: [{
      name: mode === 'schema_missing' ? 'COMPOSIO_MULTI_EXECUTE_TOOL' : expected.tool,
      inputSchema: { type: 'object', properties, required: mode === 'schema_changed' ? [...Object.keys(properties), 'credential'] : Object.keys(properties), additionalProperties: false },
      version: 'v1',
    }] })
  }
  if (body.method === 'tools/call') {
    sent.push(body.params)
    return rpc({ structuredContent: { successful: mode !== 'provider_error', data: response } })
  }
  throw Error('Unexpected mock request')
}
const run = (p: Slug, custom?: Partial<ProviderVerificationInput>) => {
  slug = p
  return providerVerify(ctx, workspaceId, {
    provider: p,
    kind: p === 'linkedin' ? 'company' : 'email',
    value: p === 'linkedin' ? 'Fixture Co' : email,
    ...(p === 'linkedin' ? { companyUrl: 'https://www.linkedin.com/company/12345/' } : {}),
    ...custom,
  }, { fetchImpl: fake })
}
beforeEach(async () => {
  vi.stubEnv('COMPOSIO_API_KEY', 'synthetic')
  vi.stubEnv('COMPOSIO_TOOLKITS', Object.keys(cases).join(','))
  clearMcpCache()
  owner = await ownerId(ctx, workspaceId); mode = 'ok'; slug = 'hunter'; response = cases.hunter.response; sent = []
})
afterEach(() => { vi.unstubAllEnvs(); clearMcpCache() })
describe('automatic connected verification adapters (offline mocks)', () => {
  it.each(Object.keys(cases) as Slug[])('%s calls only the exact account and action and parses a matching explicit result', async p => {
    response = cases[p].response
    expect(await run(p)).toMatchObject({ status: 'verified' })
    expect(sent).toEqual([{ name: cases[p].tool, arguments: cases[p].args }])
  })
  it('rejects an unknown/accept-all/unrelated mailbox and never trusts a generic success or Apollo enrichment', async () => {
    response = { data: { email, status: 'valid', result: 'deliverable', accept_all: true } }
    expect(await run('hunter')).toMatchObject({ status: 'unknown' })
    response = { address: 'other@business.example', status: 'valid' }
    expect(await run('zerobounce')).toMatchObject({ status: 'unknown' })
    response = { person: { email, email_status: 'unverified' } }
    expect(await run('apollo')).toMatchObject({ status: 'unknown' })
    response = { person: { email: 'other@business.example', email_status: 'verified' } }
    expect(await run('apollo')).toMatchObject({ status: 'unknown' })
  })
  it('never accepts a fuzzy or wrong LinkedIn identity or silently changes the CRM name', async () => {
    response = { id: 12345, localizedName: 'Different Corp' }
    expect(await run('linkedin')).toMatchObject({ status: 'mismatch', canonicalName: 'Different Corp' })
    response = { id: 99999, localizedName: 'Fixture Co' }
    expect(await run('linkedin')).toMatchObject({ status: 'unknown' })
    sent = []
    expect(await run('linkedin', { companyUrl: 'https://www.linkedin.com/company/fixture-co/' })).toMatchObject({ status: 'unknown' })
    expect(await run('linkedin', { companyUrl: 'https://evil.example/company/12345' })).toMatchObject({ status: 'unknown' })
    expect(sent).toEqual([])
  })
  it.each(['ambiguous','disconnected','schema_changed','schema_missing'])('does not dispatch with %s', async problem => {
    mode = problem
    expect((await run('hunter')).status).not.toBe('verified')
    expect(sent).toEqual([])
    if (problem === 'ambiguous' || problem === 'disconnected')
      expect(await connectedVerificationProviders(ctx, workspaceId, { fetchImpl: fake })).toEqual([])
  })
  it('lists only currently connected providers and blocks unauthorized workspace before network', async () => {
    expect(await connectedVerificationProviders(ctx, workspaceId, { fetchImpl: fake })).toEqual(['hunter'])
    const forbidden = await providerVerify(ctx, 'another-workspace', { kind: 'email', value: email, provider: 'hunter' }, { fetchImpl: async () => { throw Error('network forbidden') } })
    expect(forbidden).toMatchObject({ status: 'error', detail: 'Workspace access is required.' })
  })
  it('binds opt-in to an exact opaque account and rejects a reconnected account', async () => {
    const accounts = await connectedVerificationAccounts(ctx, workspaceId, { fetchImpl: fake })
    expect(accounts).toEqual([{ provider: 'hunter', accountId: expect.stringMatching(/^cp_[a-f0-9]{26}$/) }])
    expect(await run('hunter', { accountId: 'cp_old' })).toMatchObject({ status: 'unknown' })
    expect(sent).toEqual([])
    expect(await run('hunter', { accountId: accounts[0].accountId })).toMatchObject({ status: 'verified' })
    expect(sent.length).toBe(1)
  })
  it('does not leak remote data and blocks unsafe Apollo input', async () => {
    mode = 'provider_error'; response = { secret: 'fixture-secret', email_status: 'verified' }
    expect(JSON.stringify(await run('hunter'))).not.toContain('fixture-secret')
    sent = []
    expect(await run('apollo', { value: 'person@gmail.com' })).toMatchObject({ status: 'unknown' })
    expect(sent).toEqual([])
  })
})
