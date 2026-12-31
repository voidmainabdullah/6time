// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '#/genius/auth/authStore'
import { useSyncStore } from '#/crm/sync/engine'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { useModuleStore } from '#/stores/moduleStore'
import { useRecordStore } from '#/stores/recordStore'
import { useWorkflowStore, useRunStore } from '#/stores/collections'
import { ModulesPage } from '#/pages/ModulesPage'
import { ModuleBuilderPage } from '#/pages/ModuleBuilderPage'
import { TasksPage } from '#/pages/TasksPage'
import { WorkflowsPage } from '#/pages/WorkflowsPage'
import { ReportsPage } from '#/pages/ReportsPage'
import { SearchPanel } from '#/pages/SearchPage'
import { CrmEmptyState } from '#/components/layout/CrmEmptyState'
import { resetWorld, WS } from './helpers'
import { field, mod, rec } from './engine-fixtures'
import type { Workflow } from '#/types'
import type { PlanResult } from '#/genius/search/plan'
const { navigate, planSearch, syncNow } = vi.hoisted(() => ({ navigate: vi.fn(), planSearch: vi.fn(), syncNow: vi.fn() }))
vi.mock('#/components/layout/AppLink', () => ({ useGo: () => navigate, usePathname: () => '/modules', AppLink: ({ children }: any) => children }))
vi.mock('#/pages/SalesRulePanel', () => ({ SalesRulePanel: () => null }))
vi.mock('#/genius/search/plan', async importOriginal => ({ ...await importOriginal<typeof import('#/genius/search/plan')>(), planSearch }))
vi.mock('#/crm/sync/engine', async importOriginal => ({ ...await importOriginal<typeof import('#/crm/sync/engine')>(), syncNow }))
const settled = () => useSyncStore.setState({ mode: 'online', lastSyncedAt: 1 })
const waiting = () => useSyncStore.setState({ mode: 'connecting', lastSyncedAt: null })
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  resetWorld()
  useAuthStore.setState({ status: 'signedIn', userId: 'fixture-user' })
  settled(); planSearch.mockReset(); syncNow.mockReset()
})
afterEach(() => { cleanup(); useAuthStore.setState({ status: 'loading', userId: undefined }); useSyncStore.setState({ mode: 'off', lastSyncedAt: null }) })
describe('CRM page usability', () => {
  it('shows an explicit retry before the first snapshot rather than a false empty list', () => {
    waiting()
    render(<CrmEmptyState label="Loading records"><p>Nothing here</p></CrmEmptyState>)
    expect(screen.getByText('Loading records')).toBeTruthy()
    expect(screen.queryByText('Nothing here')).toBeNull()
    act(() => useSyncStore.setState({ mode: 'offline' }))
    expect(screen.getByRole('alert').textContent).toContain('Could not load workspace data')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(syncNow).toHaveBeenCalledOnce()
    act(settled)
    expect(screen.getByText('Nothing here')).toBeTruthy()
  })
  it('does not render an unauthorized create button in empty modules or builder pages', () => {
    resetWorld({ roleId: 'role_viewer' })
    const { unmount } = render(<ModulesPage />)
    expect(screen.getByText('No modules yet')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'New module' })).toBeNull()
    unmount()
    render(<ModuleBuilderPage />)
    expect(screen.getByText('No modules to build yet')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'New module' })).toBeNull()
  })
  it('does not mutate the workspace by creating a Tasks module before the cloud load or as a read-only viewer', () => {
    waiting()
    const { unmount } = render(<TasksPage />)
    expect(screen.getByText('Loading workspace tasks…')).toBeTruthy()
    expect(useModuleStore.getState().modules).toHaveLength(0)
    act(() => useSyncStore.setState({ mode: 'offline' }))
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(useModuleStore.getState().modules).toHaveLength(0)
    unmount()
    resetWorld({ roleId: 'role_viewer' }); settled()
    render(<TasksPage />)
    expect(screen.getByText('Tasks are not available')).toBeTruthy()
    expect(useModuleStore.getState().modules).toHaveLength(0)
  })
  it('offers all workflow logs independently of the selected builder workflow', () => {
    useModuleStore.getState().setAll([mod('m', 'Deals', [field('title', 'shortText')])])
    const workflow = (id: string, name: string): Workflow => ({ id, workspaceId: WS, moduleId: 'm', name, enabled: false, trigger: { type: 'record_created' }, actions: [], conditions: [], createdAt: '2026-01-01', updatedAt: '2026-01-01' })
    useWorkflowStore.getState().setAll([workflow('a','First'), workflow('b','Second')])
    useRunStore.getState().setAll([
      { id: 'r1', workspaceId: WS, workflowId: 'a', workflowName: 'First', status: 'success', message: 'First result', at: '2026-01-01' },
      { id: 'r2', workspaceId: WS, workflowId: 'b', workflowName: 'Second', status: 'error', message: 'Second result', at: '2026-01-01' },
    ])
    render(<WorkflowsPage />)
    fireEvent.click(screen.getByRole('tab', { name: 'Run log' }))
    expect(screen.getByText('First result')).toBeTruthy()
    expect(screen.getByText('Second result')).toBeTruthy()
    fireEvent.click(screen.getByRole('combobox', { name: 'Workflow filter' }))
    fireEvent.click(screen.getByRole('option', { name: 'First' }))
    expect(screen.getByText('First result')).toBeTruthy()
    expect(screen.queryByText('Second result')).toBeNull()
    fireEvent.click(screen.getByRole('combobox', { name: 'Workflow filter' }))
    fireEvent.click(screen.getByRole('option', { name: 'All workflows' }))
    expect(screen.getByText('Second result')).toBeTruthy()
  })
  it('does not display a record count as a sum before a numeric field is chosen', () => {
    useModuleStore.getState().setAll([mod('m', 'Deals', [field('amount','number')])])
    useRecordStore.getState().setAll([rec('m','r1',{ amount: 10 }), rec('m','r2',{ amount: 20 })])
    render(<ReportsPage />)
    fireEvent.click(screen.getByRole('combobox', { name: 'Calculation' }))
    fireEvent.click(screen.getByRole('option', { name: 'Sum' }))
    expect(screen.getByText('Choose a numeric field to calculate this report.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'CSV' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('combobox', { name: 'Of field' }))
    fireEvent.click(screen.getByRole('option', { name: 'amount' }))
    expect(screen.queryByText('Choose a numeric field to calculate this report.')).toBeNull()
    expect((screen.getByRole('button', { name: 'CSV' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getAllByText('30').length).toBeGreaterThan(0)
  })
  it('cancels a delayed AI search on workspace switch and does not show the stale result', async () => {
    let resolve!: (v: PlanResult) => void
    planSearch.mockReturnValueOnce(new Promise<PlanResult>(r => { resolve = r }))
    render(<SearchPanel />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask in plain words' }), { target: { value: 'Find records' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask Genius' }))
    const signal = planSearch.mock.calls[0][4] as AbortSignal
    expect(signal.aborted).toBe(false)
    act(() => useWorkspaceStore.getState().setCurrent('other_workspace'))
    expect(signal.aborted).toBe(true)
    await act(async () => resolve({ ok: true, spec: { text: 'stale' }, summary: 'Old workspace result', assumptions: [] }))
    expect(screen.queryByText('Old workspace result')).toBeNull()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ask Genius' })).toBeTruthy())
  })
})
