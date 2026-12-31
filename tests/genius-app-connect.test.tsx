// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { connectionIntent, startAppConnection } from '#/genius/service/connectApp'
import { AppConnectCard } from '#/components/studio/AppConnectCard'
import { serializeItems } from '#/genius/service/chatPersist'
import { saveChatForConnection, sendToStudio, setDiscussOnly, useStudioStore } from '#/stores/studioStore'
import { resetWorld, WS } from './helpers'
import { useAuthStore } from '#/genius/auth/authStore'
import { useChatStatus } from '#/stores/chatStatusStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { readUnsynced, clearUnsynced } from '#/genius/service/chatUnsynced'

const action = { workspaceId: WS, slug: 'hubspot' }
const status = (over: Record<string, unknown> = {}) => ({ configured: true, enabled: ['hubspot'], accounts: [], availability: { hubspot: 'ready' }, ...over })
let reply: Record<string, unknown>
let calls: Record<string, unknown>[]
let redirect = 'https://connect.composio.dev/oauth'
const last = () => useStudioStore.getState().sessions[WS].chat.at(-1)
beforeEach(() => {
  resetWorld()
  useStudioStore.getState().reset(WS)
  calls = []
  reply = status()
  redirect = 'https://connect.composio.dev/oauth'
  vi.stubGlobal('fetch', vi.fn(async (input, init) => {
    if (String(input) !== '/api/integrations/genius') throw Error('unexpected network: ' + String(input))
    const b = JSON.parse(String(init?.body)); calls.push(b)
    if (b.op === 'list' || b.op === 'status') return Response.json(reply)
    if (b.op === 'connect') return Response.json({ redirect })
    throw Error('unexpected operation')
  }))
})
afterEach(() => { cleanup(); useAuthStore.setState({status:'loading',userId:undefined}); useChatStatus.setState({threads:{}}); vi.unstubAllGlobals() })

describe('explicit connection intent', () => {
  it.each(['Connect HubSpot', 'please connect my HubSpot account', 'Can you connect @hubspot?', 'bhai HubSpot ko connect kar do', 'mujhe HubSpot connect karo'])('recognizes %s', (text) => {
    expect(connectionIntent(text)).toEqual({ kind: 'app', slug: 'hubspot' })
  })
  it.each(['Show deals in HubSpot', 'How can I connect HubSpot?', 'Do not connect Slack', 'disconnect HubSpot', 'if I connect HubSpot', 'Should I connect Slack?'])('does not hijack %s', (text) => {
    expect(connectionIntent(text)).toBeNull()
  })
  it('recognizes compliance app requests without changing exact provider slug',()=>{
    expect(connectionIntent('Connect 21RISK')).toEqual({kind:'app',slug:'_21risk'})
    expect(connectionIntent('Connect @_21risk')).toEqual({kind:'app',slug:'_21risk'})
    expect(connectionIntent('Connect IdentityCheck')).toEqual({kind:'app',slug:'identitycheck'})
  })
  it('asks for an exact app instead of guessing from compound or unknown requests', () => {
    expect(connectionIntent('connect @not_real')).toEqual({ kind: 'clarify' })
    expect(connectionIntent('connect HubSpot and Gmail')).toEqual({ kind: 'clarify' })
    expect(connectionIntent('connect HubSpot and send an email')).toEqual({ kind: 'clarify' })
  })
})

describe('the actual Studio send path and card', () => {
  it('returns a persisted binding after a read only, without linking or calling a model', async () => {
    await sendToStudio(WS, 'Connect @hubspot')
    expect(last()).toMatchObject({ kind: 'assistant', appConnect: action })
    expect(calls).toEqual([{ workspaceId: WS, op: 'list' }])
    expect(serializeItems([last()!])[0]).toMatchObject({ appConnect: action })
    render(<AppConnectCard action={action} />)
    expect(screen.getByRole('button', { name: 'Connect HubSpot' })).toBeTruthy()
    expect(calls).toHaveLength(1)
  })
  it('does not create a second account for an already-connected app', async () => {
    reply = status({ accounts: [{ slug: 'hubspot', status: 'ACTIVE' }] })
    await sendToStudio(WS, 'Connect HubSpot')
    expect(last()).toMatchObject({ text: expect.stringMatching(/already connected/) })
    expect(last()).not.toHaveProperty('appConnect')
    expect(calls.map((c) => c.op)).toEqual(['list'])
  })
  it.each([
    [{ configured: false }, /not configured/],
    [{ enabled: [] }, /not enabled/],
    [{ availability: { hubspot: 'unavailable' } }, /not currently available/],
    [{ availability: { hubspot: 'needs_setup' } }, /administrator authorization/],
    [{ availability: null }, /could not verify/],
  ])('fails closed for unavailable/disabled/setup states', async (over, message) => {
    reply = status(over)
    await sendToStudio(WS, 'Connect HubSpot')
    expect(last()).toMatchObject({ text: expect.stringMatching(message) })
    expect(last()).not.toHaveProperty('appConnect')
    expect(calls.map((c) => c.op)).toEqual(['list'])
  })
  it('honors Discuss Only both when composing and if an old button is reopened', async () => {
    setDiscussOnly(WS, true)
    await sendToStudio(WS, 'Connect HubSpot')
    expect(last()).toMatchObject({ text: expect.stringMatching(/Discuss Only/) })
    expect(calls).toHaveLength(0)
    render(<AppConnectCard action={action}/>)
    expect((screen.getByRole('button', { name: 'Connect HubSpot' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('the actual Connect button checks again and only then initiates Composio authorization', async () => {
    // Return a bogus address to verify the guard without trying to navigate jsdom externally.
    redirect = 'https://bad.example.com/foo'
    render(<AppConnectCard action={action}/>)
    expect(calls).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Connect HubSpot' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Unexpected authorization address'))
    expect(calls).toEqual([{ workspaceId: WS, op: 'list' }, { workspaceId: WS, op: 'connect', slug: 'hubspot', chatReturn:{} }])
  })
  it('updates the same saved cards from a fresh server status, in one shared scoped call, without another authorization',async()=>{
    useAuthStore.setState({status:'signedIn',userId:'connect-card-owner'})
    const view=render(<><AppConnectCard action={{...action,resumeMessage:'Welcome contacts'}}/><AppConnectCard action={action}/></>)
    await waitFor(()=>expect(calls.filter(c=>c.op==='status')).toHaveLength(1))
    await waitFor(()=>expect((screen.getAllByRole('button',{name:'Connect HubSpot'})[0] as HTMLButtonElement).disabled).toBe(false))
    reply=status({accounts:[{slug:'hubspot',status:'ACTIVE'}]})
    act(()=>window.dispatchEvent(new Event('pageshow')))
    await waitFor(()=>expect(screen.getAllByRole('button',{name:'Connected'})).toHaveLength(2))
    expect(calls.filter(c=>c.op==='status')).toHaveLength(2)
    expect(calls.some(c=>c.op==='connect')).toBe(false)
    for(const button of screen.getAllByRole('button',{name:'Connected'}))expect((button as HTMLButtonElement).disabled).toBe(true)
    // The account is disconnected elsewhere: a focus refresh returns the same
    // old cards to Connect, instead of persisting a fake connected flag.
    reply=status()
    act(()=>window.dispatchEvent(new Event('focus')))
    await waitFor(()=>expect(screen.getAllByRole('button',{name:'Connect HubSpot'})).toHaveLength(2))
    view.unmount()
    reply=status({accounts:[{slug:'hubspot',status:'ACTIVE'}]})
    render(<AppConnectCard action={action}/>)
    await waitFor(()=>expect(screen.getByRole('button',{name:'Connected'})).toBeTruthy())
    expect(calls.some(c=>c.op==='connect')).toBe(false)
  })
  it('never uses another workspace or signed-in owner’s connected state',async()=>{
    useAuthStore.setState({status:'signedIn',userId:'scope-owner-a'})
    reply=status({accounts:[{slug:'hubspot',status:'ACTIVE'}]})
    render(<AppConnectCard action={action}/>)
    await waitFor(()=>expect(screen.getByRole('button',{name:'Connected'})).toBeTruthy())
    reply=status()
    act(()=>useAuthStore.setState({status:'signedIn',userId:'scope-owner-b'}))
    await waitFor(()=>expect((screen.getByRole('button',{name:'Connect HubSpot'}) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByRole('button',{name:'Connected'})).toBeNull()
    const count=calls.length
    act(()=>useWorkspaceStore.getState().setCurrent('ws_other'))
    expect((screen.getByRole('button',{name:'Connect HubSpot'}) as HTMLButtonElement).disabled).toBe(true)
    expect(calls.length).toBe(count)
  })
  it('protects the original unsaved card locally before an OAuth navigation, without rerunning its request',async()=>{
    useAuthStore.setState({status:'signedIn',userId:'local-preserve-owner'})
    useChatStatus.setState({threads:{[WS]:{id:'saved-later',saved:false,more:false}},byWs:{}})
    useStudioStore.getState().push(WS,{id:'waiting-original',kind:'user',text:'Send welcome emails'})
    useStudioStore.getState().push(WS,{id:'waiting-connect',kind:'assistant',text:'Connect HubSpot',appConnect:{...action,resumeMessage:'Send welcome emails'}})
    expect(await saveChatForConnection(WS,'wrong-thread')).toBe(false)
    expect(await saveChatForConnection(WS,'saved-later')).toBe(true)
    const local=readUnsynced(WS,'saved-later')
    expect(local?.items).toEqual(expect.arrayContaining([expect.objectContaining({id:'waiting-original',text:'Send welcome emails'}),expect.objectContaining({id:'waiting-connect',appConnect:expect.objectContaining({slug:'hubspot',resumeMessage:'Send welcome emails'})})]))
    expect(calls).toHaveLength(0)
    clearUnsynced(WS,'saved-later')
  })
  it('the Connect click returns to the exact current chat, never sends the stored request',async()=>{
    useChatStatus.setState({threads:{[WS]:{id:'chat_original',saved:true,more:false}}})
    redirect='https://bad.example.com/guard'
    render(<AppConnectCard action={{...action,resumeMessage:'Send a welcome email'}}/>)
    fireEvent.click(screen.getByRole('button',{name:'Connect HubSpot'}))
    await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('Unexpected authorization address'))
    expect(calls.at(-1)).toEqual({workspaceId:WS,op:'connect',slug:'hubspot',chatReturn:{threadId:'chat_original'}})
    expect(JSON.stringify(calls)).not.toContain('Send a welcome email')
  })
  it('returns the real authorization URL for a valid provider response, and stops stale workspace actions', async () => {
    expect(await startAppConnection(action, () => true)).toMatchObject({ redirect: 'https://connect.composio.dev/oauth' })
    calls = []
    expect(await startAppConnection(action, () => false)).not.toHaveProperty('redirect')
    expect(calls).toHaveLength(0)
    let checks = 0
    expect(await startAppConnection(action, () => ++checks === 1)).not.toHaveProperty('redirect')
    expect(calls.map((c) => c.op)).toEqual(['list'])
  })
})
