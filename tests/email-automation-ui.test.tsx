// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AutomationData } from '#/services/integrations/client'
import { EmailPanel } from '#/components/integrations/ChannelPanels'

const mocks = vi.hoisted(() => ({
  data: null as AutomationData | null,
  can: true,
  reload: vi.fn(),
  saveRule: vi.fn(async () => ({})),
}))
vi.mock('#/lib/useApiData', () => ({
  useApiData: (path: string) => ({ data: path.endsWith('/automation') ? mocks.data : { messages: [] }, reload: mocks.reload }),
  Loadable: ({ q, children }: { q: { data: unknown }, children: (d: unknown) => React.ReactNode }) => children(q.data),
}))
vi.mock('#/hooks/useData', () => ({
  useModules: () => [{ id: 'm1', name: 'Contacts', fields: [{ id: 'f1', type: 'email', label: 'Email' }] }],
  useForms: () => [],
  usePerms: () => ({ can: () => mocks.can }),
}))
vi.mock('#/services/integrations/client', () => ({ integrationsApi: { saveRule: mocks.saveRule } }))
vi.mock('#/services/integrations/automationRunner', () => ({ invalidateAutomationRules: vi.fn() }))
vi.mock('#/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() }, confirmDialog: vi.fn(async () => true) }))
vi.mock('#/components/integrations/ConnectorsPanel', () => ({ ConnectorsPanel: () => <div>Provider choices</div> }))

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  mocks.can = true
  mocks.saveRule.mockClear()
  mocks.data = { templates: [], rules: [], runs: [], active: { email: false, whatsapp: false } }
})
afterEach(cleanup)

it('shows templates before rules and explains Gmail versus native provider; opens help and provider controls', () => {
  render(<EmailPanel />)
  const template = screen.getByRole('region', { name: 'Message templates' })
  const rule = screen.getByRole('region', { name: 'Automation rules' })
  expect(template.compareDocumentPosition(rule) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect((screen.getByRole('button', { name: 'New automation' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByRole('link', { name: 'connect Gmail in Genius MCP' }).getAttribute('href')).toBe('/integrations?tab=genius')
  expect(screen.queryByText('Provider choices')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Manage providers' }))
  expect(screen.getByText('Provider choices')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Hide providers' }))
  expect(screen.queryByText('Provider choices')).toBeNull()
  expect(screen.getByRole('link', { name: 'Gmail help' }).getAttribute('href')).toBe('https://support.google.com/mail/')
})

it('opens an automation preselected from its template; waits for a real target before saving', async () => {
  mocks.data!.templates = [{ id: 't1', channel: 'email', name: 'Welcome', subject: 'Hi', body: 'Hello', module_ref: null, wa_template_name: null, wa_language: null, wa_params: [], updated_at: '' }]
  render(<EmailPanel />)
  fireEvent.click(screen.getByRole('button', { name: 'Use template' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByRole('combobox', { name: 'Message template' }).textContent).toContain('Welcome')
  fireEvent.change(within(dialog).getByRole('textbox', { name: 'Automation name' }), { target: { value: 'Welcome contacts' } })
  expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(within(dialog).getByRole('combobox', { name: 'Module' }))
  fireEvent.click(await screen.findByRole('option', { name: 'Contacts' }))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(mocks.saveRule).toHaveBeenCalledWith(expect.objectContaining({ channel: 'email', templateId: 't1', moduleRef: 'm1', name: 'Welcome contacts' })))
})
it('does not expose workflow mutations for view-only permissions', () => {
  mocks.can = false
  render(<EmailPanel />)
  expect(screen.queryByRole('button', { name: 'New template' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'New automation' })).toBeNull()
})
