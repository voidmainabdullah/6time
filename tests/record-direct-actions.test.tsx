// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { CrmRecord, Field, Module } from '#/types'
import { RowActions } from '#/components/records/RowActions'
import { RecordEmailDialog } from '#/crm/components/RecordEmailDialog'
import { bridgeRecordActions } from '#/crm/actions/bridge'
import { useCrmDialogs } from '#/crm/actions/dialogs'
import { useRecordStore } from '#/stores/recordStore'
import { useModuleStore } from '#/stores/moduleStore'
import { useActivityStore } from '#/stores/activityStore'
import { useAuthStore } from '#/genius/auth/authStore'
import { ApiFailure } from '#/lib/api'
import { activeRecordActor, logDirectActivity, runDirectAction, scopeOf } from '#/crm/actions/direct'
import { resetWorld, WS } from './helpers'

const { api, launch } = vi.hoisted(() => ({ api: vi.fn(), launch: vi.fn() }))
vi.mock('#/lib/api', async (original) => ({ ...await original<typeof import('#/lib/api')>(), api }))
vi.mock('#/crm/actions/channels', async (original) => ({ ...await original<typeof import('#/crm/actions/channels')>(), openExternal: launch }))
vi.mock('#/components/layout/AppLink', () => ({ AppLink: ({ children }: { children: ReactNode }) => <span>{children}</span>, useGo: () => () => {}, usePathname: () => '/modules' }))

const field = (id: string, type: Field['type']): Field => ({ id, type, name: id, label: id, order: 0, width: 'half' }) as Field
const module: Module = { id: 'contacts', workspaceId: WS, name: 'Contacts', titleFieldId: 'name', fields: [field('name', 'shortText'), field('email', 'email'), field('phone', 'phone')], order: 0, archived: false, visible: true, icon: 'User', color: '#155DFC', createdAt: '', updatedAt: '' }
const record: CrmRecord = { id: 'contact-one', workspaceId: WS, moduleId: module.id, data: { name: 'Synthetic contact', email: 'fixture@example.com', phone: '+12025550123' }, createdAt: '', updatedAt: '' }
const scope = scopeOf(module, record)
let unbridge: (() => void) | undefined
beforeEach(() => {
  resetWorld()
  useModuleStore.getState().setAll([module])
  useRecordStore.getState().setAll([record])
  useCrmDialogs.setState({ stack: [] })
  useAuthStore.setState({ status: 'signedIn', userId: 'fixture-account' })
  api.mockReset(); launch.mockReset()
  unbridge = bridgeRecordActions()
})
afterEach(() => { cleanup(); unbridge?.(); useCrmDialogs.setState({ stack: [] }); useAuthStore.setState({ status: 'loading', userId: undefined }) })

describe('three-dot direct actions and manual logs', () => {
  it('keeps direct and manual actions in separate groups; menu click opens email draft without sending or logging', async () => {
    render(<RowActions module={module} record={record} />)
    fireEvent.click(screen.getByRole('button', { name: 'Record actions' }))
    expect(screen.getByRole('group', { name: 'Direct actions' })).toBeTruthy()
    const manual = screen.getByRole('group', { name: 'Log activity' })
    expect(within(manual).getByRole('menuitem', { name: 'Log email' })).toBeTruthy()
    expect(within(manual).getByRole('menuitem', { name: 'Log WhatsApp' })).toBeTruthy()
    expect(within(manual).queryByRole('menuitem', { name: 'Send email' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Send email' }))
    expect(useCrmDialogs.getState().stack.at(-1)?.dialog).toEqual({ type: 'sendEmail', scope })
    expect(api).not.toHaveBeenCalled()
    expect(useActivityStore.getState().activities).toHaveLength(0)
    expect(launch).not.toHaveBeenCalled()
  })
  it('manual log still opens the unchanged engagement form; direct call/SMS/WhatsApp only log launch requests', () => {
    render(<RowActions module={module} record={record} />)
    fireEvent.click(screen.getByRole('button', { name: 'Record actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Log email' }))
    expect(useCrmDialogs.getState().stack.at(-1)?.dialog).toMatchObject({ type: 'engagement', kind: 'email' })
    expect(useActivityStore.getState().activities).toHaveLength(0)
    useCrmDialogs.setState({ stack: [] })
    expect(runDirectAction('call', scope)).toBe(true)
    expect(runDirectAction('sms', scope)).toBe(true)
    expect(runDirectAction('whatsapp', scope)).toBe(true)
    expect(launch.mock.calls.map(([url]) => url)).toEqual(['tel:+12025550123', 'sms:+12025550123', 'https://wa.me/12025550123'])
    const logs = useActivityStore.getState().activities
    expect(logs).toHaveLength(3)
    expect(logs.every((a) => a.workspaceId === WS && a.recordId === record.id && a.description.includes('not confirmed'))).toBe(true)
    expect(useCrmDialogs.getState().stack).toHaveLength(0)
  })
  it('unreadable or absent recipient disables a direct action without removing manual log', () => {
    const noEmail = { ...record, data: { name: 'No email' } }
    useRecordStore.getState().setAll([noEmail])
    render(<RowActions module={module} record={noEmail} />)
    fireEvent.click(screen.getByRole('button', { name: 'Record actions' }))
    const direct = screen.getByRole('group', { name: 'Direct actions' })
    const disabled = within(direct).getByRole('menuitem', { name: /Send email No readable valid email address/ }) as HTMLButtonElement
    expect(disabled.disabled).toBe(true)
    expect(within(screen.getByRole('group', { name: 'Log activity' })).getByRole('menuitem', { name: 'Log email' })).toBeTruthy()
    expect(runDirectAction('email', scope)).toBe(false)
    expect(useCrmDialogs.getState().stack).toHaveLength(0)
    expect(launch).not.toHaveBeenCalled()
  })
})

describe('explicit native email acceptance and record activity', () => {
  const fill = () => {
    fireEvent.change(screen.getByRole('textbox', { name: 'Email subject' }), { target: { value: 'Synthetic subject' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Email message' }), { target: { value: 'Synthetic draft' } })
  }
  it('does not send on open; exact scoped recipient, one click, one receipt activity after provider acceptance', async () => {
    let resolve!: (v: unknown) => void
    api.mockResolvedValueOnce({ missing: [] }).mockReturnValueOnce(new Promise((yes) => { resolve = yes }))
    const close = vi.fn()
    render(<RecordEmailDialog scope={scope} onClose={close} />)
    expect((screen.getByRole('textbox', { name: 'Recipient' }) as HTMLInputElement).value).toBe('fixture@example.com')
    expect((screen.getByRole('textbox', { name: 'Recipient' }) as HTMLInputElement).readOnly).toBe(true)
    await screen.findByText(/Ready to send using the configured email provider/)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0]?.[1]).not.toHaveProperty('body')
    expect(useActivityStore.getState().activities).toHaveLength(0)
    fill()
    const send = screen.getByRole('button', { name: 'Send email' })
    fireEvent.click(send); fireEvent.click(send)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1]).toEqual(['/api/crm-send', { body: { to: 'fixture@example.com', subject: 'Synthetic subject', text: 'Synthetic draft' } }])
    expect(useActivityStore.getState().activities).toHaveLength(0)
    await act(async () => resolve({ ok: true, id: 'receipt_fixture' }))
    const activity = useActivityStore.getState().activities
    expect(activity).toHaveLength(1)
    expect(activity[0]).toMatchObject({ workspaceId: WS, moduleId: module.id, recordId: record.id, action: 'email_provider_accepted' })
    expect(activity[0]?.description).toContain('receipt_fixture')
    expect(activity[0]?.description).toContain('Delivery not confirmed')
    logDirectActivity(scope, activeRecordActor().userId, 'email_provider_accepted', 'Duplicate result', 'receipt_fixture')
    expect(useActivityStore.getState().activities).toHaveLength(1)
    expect(close).toHaveBeenCalledOnce()
  })
  it('failed request does not create a sent activity or auto-retry; changed recipient prevents sending', async () => {
    api.mockResolvedValueOnce({ missing: [] }).mockRejectedValueOnce(new ApiFailure(0, 'network', 'Could not reach the server'))
    render(<RecordEmailDialog scope={scope} onClose={vi.fn()} />)
    await screen.findByText(/Ready to send using the configured email provider/)
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Send email' }))
    expect(await screen.findByText(/Sending status is uncertain/)).toBeTruthy()
    expect(useActivityStore.getState().activities).toHaveLength(0)
    expect(api).toHaveBeenCalledTimes(2)
    expect((screen.getByRole('button', { name: 'Send email' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('rejects reused record identifiers in another workspace and hidden email fields', () => {
    const other = { ...module, workspaceId: 'foreign' }
    const foreignRecord = { ...record, workspaceId: 'foreign', data: { name: 'other', email: 'foreign@example.com' } }
    useModuleStore.getState().setAll([other, module])
    useRecordStore.getState().setAll([foreignRecord, record])
    const role = activeRecordActor().role!
    const hidden = { ...module, fields: module.fields.map((f) => f.id === 'email' ? { ...f, permissions: { [role.id]: 'hidden' as const } } : f) }
    useModuleStore.getState().setAll([other, hidden])
    expect(runDirectAction('email', scope)).toBe(false)
    expect(runDirectAction('email', scopeOf(other, foreignRecord))).toBe(false)
    expect(useCrmDialogs.getState().stack).toHaveLength(0)
    expect(api).not.toHaveBeenCalled()
  })
})
