// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { CrmRecord, Field, Module, ViewConfig, Workspace } from '#/types'
import { useModuleStore } from '#/stores/moduleStore'
import { useRecordStore } from '#/stores/recordStore'
import { useViewStore } from '#/stores/collections'
import { useSelectionStore } from '#/stores/selectionStore'
import { useSyncStore } from '#/crm/sync/engine'
import { useAuthStore } from '#/genius/auth/authStore'
import { newView } from '#/services/defaults'
import { groupedPage, tablePageSize } from '#/services/groupedPaging'
import { spacesTree } from '#/services/spaces'
import { ModulesPage } from '#/pages/ModulesPage'
import { ModuleBuilderPage } from '#/pages/ModuleBuilderPage'
import { RecordsView } from '#/components/records/RecordsView'
import { TableLayout } from '#/components/views/layouts/TableLayout'
import type { ViewAdapter } from '#/components/views/adapter'
import type { ViewState, ViewField } from '#/lib/views'
import { resetWorld, WS } from './helpers'

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }))
vi.mock('#/components/layout/AppLink', () => ({
  useGo: () => navigate,
  usePathname: () => '/modules',
  AppLink: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}))

const field = (id: string, type: Field['type'] = 'shortText', extra: Partial<Field> = {}): Field => ({ id, name: id, label: id === 'title' ? 'Name' : id, type, order: 0, width: 'half', ...extra }) as Field
const moduleOf = (n: number, extra: Partial<Module> = {}): Module => ({
  id: `m${n}`, workspaceId: WS, name: `Module ${String(n).padStart(3, '0')}`, color: '#155DFC', icon: 'Box', fields: [field('title')], order: n, visible: true, archived: false, titleFieldId: 'title', createdAt: '', updatedAt: '', ...extra,
})
const record = (n: number, module: Module, data?: Record<string, unknown>): CrmRecord => ({
  id: `r${n}`, workspaceId: module.workspaceId, moduleId: module.id, data: { title: `Row ${String(n).padStart(3, '0')}`, ...data }, createdAt: '', updatedAt: '',
})
const rowsRendered = (container: HTMLElement) => [...new Set([...container.querySelectorAll('[data-geni-record]')].map((e) => e.getAttribute('data-geni-record')))]
const nextPage = () => fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
function seed(module: Module, rows: CrmRecord[], config?: Partial<ViewConfig>) {
  useModuleStore.getState().setAll([module])
  useRecordStore.getState().setAll(rows)
  useViewStore.getState().setAll([newView(WS, module, 'Main table', 'table', config)])
}
beforeEach(() => { resetWorld(); navigate.mockReset(); useSelectionStore.getState().set({ moduleId: null }) })
afterEach(() => { cleanup(); useAuthStore.setState({ status: 'loading', userId: undefined }); useSyncStore.setState({ mode: 'off', lastSyncedAt: null }) })

describe('bounded module and record pages', () => {
  it('does not declare a new account empty before initial server sync settles', () => {
    useAuthStore.setState({ status: 'signedIn', userId: 'fixture-user' })
    useSyncStore.setState({ mode: 'connecting', lastSyncedAt: null })
    render(<ModulesPage />)
    expect(screen.getByText('Loading workspace modules…')).toBeTruthy()
    expect(screen.queryByText('No modules yet')).toBeNull()
    act(() => useModuleStore.getState().setAll([moduleOf(1)]))
    expect(screen.getByText('Module 001')).toBeTruthy()
    expect(screen.queryByText('Loading workspace modules…')).toBeNull()
    act(() => { useModuleStore.getState().setAll([]); useSyncStore.setState({ mode: 'online', lastSyncedAt: 1 }) })
    expect(screen.getByText('No modules yet')).toBeTruthy()
  })

  it('pages module cards, searches beyond initial page, and keeps record counts exact', () => {
    const mods = Array.from({ length: 72 }, (_, n) => moduleOf(n, { category: n < 36 ? 'Sales' : 'Operations' }))
    useModuleStore.getState().setAll(mods)
    useRecordStore.getState().setAll([record(0, mods[65]), record(1, mods[65]), { ...record(2, mods[65]), deletedAt: '2026-12-30' }])
    render(<ModulesPage />)
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(24)
    expect(screen.queryByText('Module 065')).toBeNull()
    nextPage()
    expect(screen.getByText('Module 024')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search modules…' }), { target: { value: 'Module 065' } })
    expect(screen.getByText('Module 065')).toBeTruthy()
    expect(screen.getByText('2 records')).toBeTruthy()
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(1)
    fireEvent.click(screen.getByText('Module 065'))
    expect(navigate).toHaveBeenCalledWith('/m/m65')
  })
  it('bounds builder list and puts a deep-linked module on its own page', () => {
    useModuleStore.getState().setAll(Array.from({ length: 81 }, (_, n) => moduleOf(n)))
    useSelectionStore.getState().set({ moduleId: 'm65' })
    const { container } = render(<ModuleBuilderPage />)
    const nav = container.querySelector('nav[aria-label="Modules"]')!
    expect(nav.textContent).toContain('Module 065')
    expect(nav.textContent).not.toContain('Module 001')
    fireEvent.change(screen.getByRole('textbox', { name: 'Find module…' }), { target: { value: 'Module 012' } })
    expect(nav.textContent).toContain('Module 012')
    expect(nav.textContent).not.toContain('Module 065')
    fireEvent.click(screen.getByRole('button', { name: 'Module 012' }))
    expect(useSelectionStore.getState().moduleId).toBe('m12')
  })
  it('table selection spans all pages, rows replace on paging, and a global search resets the page', () => {
    const mod = moduleOf(0, { name: 'Projects' })
    seed(mod, Array.from({ length: 126 }, (_, n) => record(n, mod)))
    const { container } = render(<RecordsView module={mod} />)
    expect(rowsRendered(container)).toHaveLength(50)
    expect(rowsRendered(container)).toContain('r0')
    expect(rowsRendered(container)).not.toContain('r51')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all 126 matching records (all pages)' }))
    expect(screen.getByText('126 selected')).toBeTruthy()
    nextPage()
    expect(rowsRendered(container)).toHaveLength(50)
    expect(rowsRendered(container)).not.toContain('r0')
    expect(screen.getByRole('checkbox', { name: 'Select Row 051' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.change(screen.getByRole('textbox', { name: 'Search projects…' }), { target: { value: 'Row 125' } })
    expect(rowsRendered(container)).toEqual(['r125'])
    expect(screen.queryByText('126 selected')).toBeNull()
  })
  it('sorts the entire result and resets from page two to page one', () => {
    const mod = moduleOf(0, { name: 'Projects' })
    seed(mod, Array.from({ length: 125 }, (_, n) => record(n, mod)))
    const { container } = render(<RecordsView module={mod} />)
    nextPage()
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Name' }))
    expect(rowsRendered(container)[0]).toBe('r0')
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Name' }))
    expect(rowsRendered(container)[0]).toBe('r124')
    expect(rowsRendered(container)).toHaveLength(50)
  })
  it('keeps a collapsed group reachable and reaches duplicate group memberships across pages', () => {
    const status = field('tags', 'multiSelect', { options: [{ id: 'a', label: 'Group A' }, { id: 'b', label: 'Group B' }] } as never)
    const mod = moduleOf(0, { fields: [field('title'), status] })
    const rows = Array.from({ length: 40 }, (_, n) => record(n, mod, { tags: ['a', 'b'] }))
    seed(mod, rows, { groupBy: 'tags' })
    const { container } = render(<RecordsView module={mod} />)
    expect(screen.getByRole('button', { name: /a 40/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /b 40/i })).toBeTruthy()
    nextPage()
    expect(rowsRendered(container)).toHaveLength(30)
    expect(rowsRendered(container)).toContain('r39')
    fireEvent.click(screen.getByRole('button', { name: /b 40/i }))
    // Collapsing the second group shrinks the last page; it remains on the clamped first page.
    expect(screen.getByRole('button', { name: /b 40/i }).getAttribute('aria-expanded')).toBe('false')
    expect(rowsRendered(container)).toHaveLength(40)
    fireEvent.click(screen.getByRole('button', { name: /b 40/i }))
    expect(screen.getByRole('button', { name: /b 40/i }).getAttribute('aria-expanded')).toBe('true')
  })
  it('clamps after data removal without ever mounting a stale empty page', () => {
    const mod = moduleOf(0)
    const rows = Array.from({ length: 110 }, (_, n) => record(n, mod))
    seed(mod, rows)
    const { container } = render(<RecordsView module={mod} />)
    nextPage(); nextPage()
    expect(rowsRendered(container)).toHaveLength(10)
    act(() => { useRecordStore.getState().setAll(rows.slice(0, 35)) })
    expect(rowsRendered(container)).toHaveLength(35)
    expect(rowsRendered(container)[0]).toBe('r0')
  })
})

describe('grouped page correctness and shared view table', () => {
  it('allocates one slot to a collapsed/empty group and never drops membership or labels', () => {
    const groups = [{ id: 'empty', rows: [] }, { id: 'first', rows: ['x', 'y'] }, { id: 'second', rows: ['y', 'z'] }]
    const p = (i: number) => groupedPage(groups, (g) => g.rows, i, 2, true)
    expect(p(1).items.map((g) => [g.group.id, g.rows])).toEqual([['empty', []], ['first', ['x']]])
    expect(p(2).items.map((g) => g.rows)).toEqual([['y'], ['y']])
    expect(p(3).items.map((g) => g.rows)).toEqual([['z']])
    expect(p(999).page).toBe(3)
    expect(groupedPage(groups, (g) => g.rows, 1, 2).items.map((g) => g.group.id)).toEqual(['first'])
    expect(tablePageSize(2)).toBe(50)
    expect(tablePageSize(80)).toBe(12)
  })
  it('shared view layout pages multi-membership groups rather than growing mounted DOM', () => {
    type Row = { id: string; name: string; tags: string[] }
    const rows = Array.from({ length: 40 }, (_, n) => ({ id: String(n), name: `Generic ${n}`, tags: ['a', 'b'] }))
    const fields: ViewField<Row>[] = [{ id: 'name', label: 'Name', kind: 'text', get: (r) => r.name }, { id: 'tags', label: 'Tags', kind: 'multi', get: (r) => r.tags, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }]
    const adapter: ViewAdapter<Row> = { id: 'table-fixture', noun: 'row', rows, fields, rowId: (r) => r.id, config: { layouts: ['table'], titleField: 'name' } }
    const state: ViewState = { layout: 'table', order: [], hidden: [], filters: [], sorts: [], groupBy: 'tags' }
    const { container, rerender } = render(<TableLayout adapter={adapter} rows={rows} fields={fields} state={state} patch={() => {}} groupField={fields[1]} preview={() => {}} paginationKey="first" />)
    expect(container.querySelectorAll('tbody tr')).toHaveLength(52) // 50 rows plus two group labels
    nextPage()
    expect(container.querySelectorAll('tbody tr')).toHaveLength(31)
    rerender(<TableLayout adapter={adapter} rows={rows} fields={fields} state={state} patch={() => {}} groupField={fields[1]} preview={() => {}} paginationKey="new-search" />)
    expect(container.querySelectorAll('tbody tr')).toHaveLength(52)
  })
  it('space counts stay workspace-scoped even when module IDs are shared', () => {
    const m1 = moduleOf(0), m2 = { ...m1, workspaceId: 'other' }
    const spaces = [{ id: WS }, { id: 'other' }] as Workspace[]
    const tree = spacesTree(spaces, [m1, m2], [record(1, m1), record(2, m2), record(3, m2)], WS)
    expect(tree.map((space) => space.modules[0].count)).toEqual([1, 2])
  })
})
