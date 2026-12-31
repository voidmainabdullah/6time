import { describe, expect, it } from 'vitest'
import { beginConnectReturn, cancelConnectReturn, CONNECT_RETURN_TTL_MS, MemoryConnectReturns, resumeConnectReturn } from '#/server/genius/connectReturn'
import { ConnectBody } from '#/server/genius/composio'

/** "HubSpot mein Ali ka number update karo" while HubSpot is disconnected: connect, come back to the same chat, continue once. */
const ME = { userId: 'u1', workspaceId: 'ws1' }
const MSG = 'HubSpot mein Ali ka number update karo'
const active = async () => [{ slug: 'hubspot', status: 'ACTIVE' }]
const none = async () => [] as { slug: string; status: string }[]
async function started(store = new MemoryConnectReturns(), now = 1_000) {
  const r = await beginConnectReturn(store, { ...ME, threadId: 'thread_1', provider: 'hubspot', message: MSG, revision: 3 }, now)
  return { store, ...r }
}

describe('connection return: same chat, once, after a fresh server check', () => {
  it('the callback carries only an opaque reference; the request is saved server-side, hashed', async () => {
    const { store, token, path } = await started()
    expect(path).toBe(`/genius?w=ws1&chat=thread_1&resume=${token}`)
    expect(path).not.toMatch(/HubSpot|Ali|number/i)
    const [row] = [...store.rows.values()]
    expect(row.refHash).not.toContain(token)
    expect(row).toMatchObject({ message: MSG, provider: 'hubspot', threadId: 'thread_1', revision: 3 })
  })
  it('resumes once with the original message, never needing a retype; a second tab gets "used"', async () => {
    const { store, token } = await started()
    expect(await resumeConnectReturn(store, token, ME, active, 2_000)).toEqual({ status: 'resumed', threadId: 'thread_1', message: MSG, provider: 'hubspot', revision: 3 })
    expect(await resumeConnectReturn(store, token, ME, active, 2_001)).toEqual({ status: 'used' })
  })
  it('two tabs racing: exactly one claim succeeds', async () => {
    const { store, token } = await started()
    const rs = await Promise.all([1, 2, 3].map(() => resumeConnectReturn(store, token, ME, active, 2_000)))
    expect(rs.filter((r) => r.status === 'resumed').length).toBe(1)
  })
  it('popup closed / OAuth denied: no ACTIVE account, the request is kept for a Resume button', async () => {
    const { store, token } = await started()
    expect(await resumeConnectReturn(store, token, ME, none, 2_000)).toEqual({ status: 'pending', provider: 'hubspot', threadId: 'thread_1' })
    expect(await resumeConnectReturn(store, token, ME, async () => [{ slug: 'hubspot', status: 'EXPIRED' }], 2_000)).toMatchObject({ status: 'pending' })
    expect(await resumeConnectReturn(store, token, ME, active, 3_000)).toMatchObject({ status: 'resumed' })
  })
  it('a different app connected does not resume a HubSpot request', async () => {
    const { store, token } = await started()
    expect(await resumeConnectReturn(store, token, ME, async () => [{ slug: 'salesforce', status: 'ACTIVE' }], 2_000)).toMatchObject({ status: 'pending' })
  })
  it('wrong user, wrong workspace, malformed or forged reference learn nothing', async () => {
    const { store, token } = await started()
    expect(await resumeConnectReturn(store, token, { ...ME, userId: 'u2' }, active, 2_000)).toEqual({ status: 'not_found' })
    expect(await resumeConnectReturn(store, token, { ...ME, workspaceId: 'ws2' }, active, 2_000)).toEqual({ status: 'not_found' })
    expect(await resumeConnectReturn(store, 'x'.repeat(43), ME, active, 2_000)).toEqual({ status: 'not_found' })
    expect(await resumeConnectReturn(store, '../../etc', ME, active, 2_000)).toEqual({ status: 'not_found' })
    expect(await resumeConnectReturn(store, token, ME, active, 2_000)).toMatchObject({ status: 'resumed' })
  })
  it('expired and cancelled requests never resume', async () => {
    const a = await started()
    expect(await resumeConnectReturn(a.store, a.token, ME, active, 1_000 + CONNECT_RETURN_TTL_MS)).toEqual({ status: 'expired' })
    const b = await started()
    await cancelConnectReturn(b.store, b.token, ME, 1_500)
    expect(await resumeConnectReturn(b.store, b.token, ME, active, 2_000)).toEqual({ status: 'cancelled' })
  })
  it('Discuss Only on return: refused, and the request is not used up', async () => {
    const { store, token } = await started()
    await expect(resumeConnectReturn(store, token, { ...ME, discussOnly: true }, active, 2_000)).rejects.toMatchObject({ code: 'discuss_only' })
    expect(await resumeConnectReturn(store, token, ME, active, 2_000)).toMatchObject({ status: 'resumed' })
  })
  it('the endpoint contract accepts only bounded ids and an opaque reference; no tokens or arbitrary return URLs', () => {
    expect(ConnectBody.safeParse({ workspaceId: 'ws1', op: 'connect', slug: 'hubspot', continuation: { threadId: 'thread_1', message: MSG } }).success).toBe(true)
    expect(ConnectBody.safeParse({ workspaceId: 'ws1', op: 'connect', slug: 'hubspot', continuation: { threadId: 'thread_1', message: MSG, returnUrl: 'https://evil.test' } }).success).toBe(false)
    expect(ConnectBody.safeParse({workspaceId:'ws1',op:'connect',slug:'hubspot',chatReturn:{threadId:'thread_1'}}).success).toBe(true)
    expect(ConnectBody.safeParse({workspaceId:'ws1',op:'connect',slug:'hubspot',chatReturn:{threadId:'../x'}}).success).toBe(false)
    expect(ConnectBody.safeParse({workspaceId:'ws1',op:'connect',slug:'hubspot',chatReturn:{returnUrl:'https://evil.test'}}).success).toBe(false)
    expect(ConnectBody.safeParse({ workspaceId: 'ws1', op: 'resume', resume: 'short' }).success).toBe(false)
    expect(ConnectBody.safeParse({ workspaceId: 'ws1', op: 'connect', slug: 'hubspot', continuation: { threadId: '../x', message: MSG } }).success).toBe(false)
  })
})
