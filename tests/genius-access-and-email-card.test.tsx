// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccessModeSelect } from '#/components/studio/AccessMode'
import { ApprovalCard } from '#/components/studio/ApprovalCard'
import { ChatColumn } from '#/components/studio/ChatColumn'
import { Composer } from '#/components/studio/Composer'
import { approvalItemView } from '#/genius/present/approvalView'
import { rowsFromApproval } from '#/genius/present/changes'
import type { PendingApproval } from '#/genius/turn/contracts'
import { useAuthStore } from '#/genius/auth/authStore'
import { useStudioLayout } from '#/stores/studioLayoutStore'
import { approveAction, fullAccessOf, pushApprovals, setAccessMode, useSession, useStudioStore, type ChatItem } from '#/stores/studioStore'

const api = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async orig => ({ ...(await orig<typeof import('#/lib/api')>()), api }))
vi.mock('#/crm/sync/engine', () => ({ pullWorkspace: vi.fn(async () => ({ ok: true, modules: 1 })), ensureWorkspaceOnServer: vi.fn(async () => true) }))

const WS = 'ws_access'
const mail: PendingApproval = {
  capability: 'mcp.call',
  token: 'signed-private-token',
  expiresAt: new Date(Date.now() + 60000).toISOString(),
  args: {
    server: 'cp_d9b07b2', tool: 'GMAIL_SEND_EMAIL',
    arguments: { recipient_email: 'aisha.p@zedue.com', subject: 'Interview', body: 'Hello Aisha,\nPlease confirm your availability.' },
  },
  preview: {
    title: 'Run “GMAIL_SEND_EMAIL” on Gmail (MCP connected account)',
    toolContract: '0'.repeat(64),
    items: [{
      id: 's1', tool: 'cp_d9b07b2.GMAIL_SEND_EMAIL', summary: 'Run “GMAIL_SEND_EMAIL” on Gmail', destructive: false, external: true,
      changes: [
        { label: 'Provider', before: '', after: 'Gmail · MCP' },
        { label: 'Connection', before: '', after: 'cp_d9b07b2' },
        { label: 'recipient_email', before: '', after: 'aisha.p@zedue.com' },
        { label: 'subject', before: '', after: 'Interview' },
        { label: 'body', before: '', after: 'Hello Aisha,\nPlease confirm your availability.' },
      ],
    }],
  },
}
const cards = () => useStudioStore.getState().sessions[WS]?.chat.filter((c): c is Extract<ChatItem, { kind: 'approval' }> => c.kind === 'approval') ?? []

beforeEach(() => {
  useStudioStore.getState().reset(WS)
  useStudioLayout.getState().setDraft('')
  api.mockReset()
})
afterEach(cleanup)

function ComposerHarness() {
  const session = useSession(WS)
  return <ChatColumn chat={session.chat} running={session.running} asking={null}
    access={{ mode: session.discussOnly ? 'read' : 'full', onChange: mode => setAccessMode(WS, mode) }}
    onSend={() => undefined} onCancel={() => undefined} onAnswers={() => undefined} onSkip={() => undefined}
    onAction={{ approve: id => void approveAction(WS, id), cancel: () => undefined, refresh: () => undefined }} />
}

describe('Genius access mode in the actual chat composer', () => {
  it('is available before the first message, on the hero composer too', () => {
    render(<Composer hero onSend={() => undefined} onCancel={() => undefined} running={false}
      access={{ mode: 'full', onChange: () => undefined }} />)
    expect(screen.getByRole('combobox', { name: 'Genius access mode' })).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Choose a mode' })).toBeNull()
  })

  it('starts Full Access, has exactly two choices and changes both existing mode flags atomically', () => {
    render(<ComposerHarness />)
    const mode = screen.getByRole('combobox', { name: 'Genius access mode' }) as HTMLSelectElement
    expect(mode.value).toBe('full')
    expect(within(mode).getAllByRole('option').map(o => o.textContent)).toEqual(['Full Access', 'Read Only'])
    expect(useStudioStore.getState().sessions[WS]).toMatchObject({ fullAccess: true, discussOnly: false })
    fireEvent.change(mode, { target: { value: 'read' } })
    expect(mode.value).toBe('read')
    expect(useStudioStore.getState().sessions[WS]).toMatchObject({ fullAccess: false, discussOnly: true })
    expect(fullAccessOf({ discussOnly: true, fullAccess: true })).toBe(false)
    fireEvent.change(mode, { target: { value: 'full' } })
    expect(useStudioStore.getState().sessions[WS]).toMatchObject({ fullAccess: true, discussOnly: false })
    expect(api).not.toHaveBeenCalled()
  })

  it('cannot approve a previously proposed action in Read Only and can still cancel it', async () => {
    pushApprovals(WS, [mail])
    render(<ComposerHarness />)
    const mode = screen.getByRole('combobox', { name: 'Genius access mode' })
    fireEvent.change(mode, { target: { value: 'read' } })
    expect((screen.getByTestId('approval-approve') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(false)
    await approveAction(WS, cards()[0].id)
    expect(api).not.toHaveBeenCalled()
    expect(cards()[0].state).toBe('waiting')
  })

  it('keeps Read Only across same-account reloads in this tab and never shares that preference with another account', () => {
    const prior = useAuthStore.getState()
    try {
      useAuthStore.setState({ userId: 'first-user', status: 'signedIn' })
      setAccessMode(WS, 'read')
      useStudioStore.setState({ sessions: {} })
      const first = render(<ComposerHarness />)
      expect((screen.getByRole('combobox', { name: 'Genius access mode' }) as HTMLSelectElement).value).toBe('read')
      first.unmount()
      useAuthStore.setState({ userId: 'another-user', status: 'signedIn' })
      useStudioStore.setState({ sessions: {} })
      render(<ComposerHarness />)
      expect((screen.getByRole('combobox', { name: 'Genius access mode' }) as HTMLSelectElement).value).toBe('full')
    } finally {
      useAuthStore.setState(prior)
      sessionStorage.clear()
    }
  })

  it('locks the mode during a turn and preserves the read-only selection when starting another conversation', () => {
    setAccessMode(WS, 'read')
    useStudioStore.getState().reset(WS, true)
    expect(fullAccessOf(useStudioStore.getState().sessions[WS])).toBe(false)
    const onChange = vi.fn()
    render(<AccessModeSelect mode="read" onChange={onChange} disabled />)
    expect((screen.getByRole('combobox', { name: 'Genius access mode' }) as HTMLSelectElement).disabled).toBe(true)
    useStudioStore.getState().patch(WS, { running: true })
    setAccessMode(WS, 'full')
    expect(fullAccessOf(useStudioStore.getState().sessions[WS])).toBe(false)
  })
})

describe('human-readable email review without weakening signed approval', () => {
  it('shows the same To, Subject, Body and provider, never exposes tool or connection IDs, and dispatches exact signed args only on click', async () => {
    pushApprovals(WS, [mail])
    const original = JSON.stringify(cards()[0].approval)
    render(<ComposerHarness />)
    const card = screen.getByTestId('approval-card')
    for (const text of ['Send email · Gmail', 'To', 'Subject', 'Body', 'aisha.p@zedue.com', 'Interview']) expect(within(card).getByText(text)).toBeDefined()
    expect(card.textContent).not.toContain('cp_d9b07b2')
    expect(card.textContent).not.toContain('GMAIL_SEND_EMAIL')
    expect(card.textContent).not.toContain('signed-private-token')
    expect(JSON.stringify(rowsFromApproval(mail))).not.toContain('cp_d9b07b2')
    expect(JSON.stringify(rowsFromApproval(mail))).not.toContain('GMAIL_SEND_EMAIL')
    expect(JSON.stringify(cards()[0].approval)).toBe(original)
    expect(api).not.toHaveBeenCalled()
    api.mockResolvedValueOnce({ ok: true, write: true })
    fireEvent.click(screen.getByTestId('approval-approve'))
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1))
    expect(api.mock.calls[0][1].body.input).toMatchObject({ capability: 'mcp.call', args: { ...mail.args, confirmation: mail.token } })
  })

  it('renders the actual HubSpot batch as contact rows and Resend email as mail without exposing internal ids',()=>{
    const hub={...mail.preview.items[0],tool:'cp_abc.HUBSPOT_CREATE_CONTACTS',changes:[{label:'Provider',before:'',after:'HubSpot · MCP'},{label:'Connection',before:'',after:'cp_abc'},{label:'inputs',before:'',after:JSON.stringify([{firstname:'First',email:'first@acme.org'},{firstname:'Second',email:'second@acme.org'}])}]}
    const view=approvalItemView(hub)
    expect(view.title).toBe('Create contacts · HubSpot')
    expect(view.rows).toEqual([{label:'Contact 1',before:'',after:'firstname: First\nemail: first@acme.org'},{label:'Contact 2',before:'',after:'firstname: Second\nemail: second@acme.org'}])
    expect(hub.changes[1].after).toBe('cp_abc')
    const resend=approvalItemView({...mail.preview.items[0],tool:'cp_abc.RESEND_SEND_EMAIL',changes:[{label:'Provider',before:'',after:'Resend · MCP'},{label:'Connection',before:'',after:'cp_abc'},{label:'to',before:'',after:'first@acme.org'},{label:'subject',before:'',after:'Hello'},{label:'html',before:'',after:'<p>Hello</p>'}]})
    expect(resend.title).toBe('Send email · Resend')
    expect(resend.rows.map(r=>r.label)).toEqual(['To','Subject','Body (HTML)'])
  })
  it('shows a partial HubSpot receipt as uncertain without offering a second approval',()=>{
    const item:Extract<ChatItem,{kind:'approval'}>={kind:'approval',id:'uncertain',approval:mail,requestId:'req_uncertain',state:'failed',unsure:true,message:'HubSpot did not confirm every requested contact in this batch. Some records may have been created. Check Contacts before retrying; I did not submit the batch again.'}
    render(<ApprovalCard item={item} onApprove={()=>undefined} onCancel={()=>undefined} onRefresh={()=>undefined}/>)
    expect(screen.getByText(/Some records may have been created/)).toBeDefined()
    expect(screen.getByText('Not confirmed')).toBeDefined()
    expect(screen.queryByRole('button',{name:'Approve'})).toBeNull()
  })
  it('preserves material email options, including From and additional recipients, not merely the three common rows', () => {
    const sample = { ...mail.preview.items[0], changes: [
      ...mail.preview.items[0].changes,
      { label: 'cc', before: '', after: 'manager@zedue.com' },
      { label: 'From', before: '', after: 'sender@zedue.com' },
      { label: 'is_html', before: '', after: 'true' },
    ] }
    const item: Extract<ChatItem, { kind: 'approval' }> = { kind: 'approval', id: 'mail', approval: { ...mail, preview: { ...mail.preview, items: [sample] } }, requestId: 'req12345', state: 'waiting' }
    const view = render(<ApprovalCard item={item} onApprove={() => undefined} onCancel={() => undefined} onRefresh={() => undefined} />)
    expect(view.getByText('manager@zedue.com')).toBeDefined()
    expect(view.getByText('sender@zedue.com')).toBeDefined()
    expect(view.getByText('HTML formatting')).toBeDefined()
    expect(approvalItemView({ ...sample, tool: 'cp_d9b07b2.UNRELATED_SEND' }).rows).toBe(sample.changes)
  })

  it('expands a structured email without dropping additional fields or modifying the signed preview', () => {
    const message = { recipients: ['aisha.p@zedue.com'], subject: 'Interview', body: { content: 'Hi!', contentType: 'text' }, customOption: true }
    const sample = { ...mail.preview.items[0], tool: 'cp_d9b07b2.OUTLOOK_SEND_EMAIL', changes: [{ label: 'message', before: '', after: JSON.stringify(message) }] }
    const v = approvalItemView(sample, { arguments: { message } })
    expect(v.rows.map(r => r.label)).toEqual(['To', 'Subject', 'Body', 'Content type', 'customOption'])
    expect(v.rows.map(r => r.after)).toEqual(['["aisha.p@zedue.com"]', 'Interview', 'Hi!', 'text', 'true'])
    expect(sample.changes).toEqual([{ label: 'message', before: '', after: JSON.stringify(message) }])
    expect(approvalItemView(sample, { arguments: { message: JSON.stringify(message) } }).rows).toEqual([{ label: 'Body', before: '', after: JSON.stringify(message) }])
  })
})
