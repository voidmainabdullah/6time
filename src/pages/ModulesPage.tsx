import { useMemo, useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
import type { Module } from '#/types'
import { useDataFlows, useModules, usePerms, useRecords, useWsId } from '#/hooks/useData'
import { deleteModule, duplicateModule, setModuleArchived, setModuleInSidebar } from '#/services/moduleService'
import { useSelectionStore } from '#/stores/selectionStore'
import { useSettingsStore } from '#/stores/settingsStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { useModuleStore } from '#/stores/moduleStore'
import { currentActor } from '#/genius/service/builder'
import { Page } from '#/components/layout/Page'
import { useGo } from '#/components/layout/AppLink'
import { Button } from '#/components/ui/Button'
import { Menu } from '#/components/ui/Popover'
import { Badge, Card, EmptyState, PageHeader } from '#/components/ui/misc'
import { Icon } from '#/components/ui/Icon'
import { SearchInput, Switch } from '#/components/ui/controls'
import { NewModuleDialog } from '#/builders/ModuleBuilder/NewModuleDialog'
import { confirmDialog, toast } from '#/utils/toast'
import { CrmEmptyState } from '#/components/layout/CrmEmptyState'
import { Pager, useGroupedPage } from '#/components/records/ViewShared'

export function useModuleActions() {
  const go = useGo()
  const canChange = (m: Module) => {
    const selected = useWorkspaceStore.getState().currentId
    const fresh = useModuleStore.getState().modules.find(x => x.workspaceId === m.workspaceId && x.id === m.id)
    return selected === m.workspaceId && !!fresh && !!currentActor().role?.permissions.manageFields
  }
  return {
    open: (m: Module) => go(`/m/${m.id}`),
    edit: (m: Module) => { if (!canChange(m)) return; useSelectionStore.getState().set({ moduleId: m.id }); go('/module-builder') },
    duplicate: (m: Module) => {
      if (!canChange(m)) return
      const c = duplicateModule(m.id, false)
      if (c) toast.success('Module duplicated', `“${c.name}” was created (without records).`)
    },
    archive: (m: Module) => { if (!canChange(m)) return; setModuleArchived(m.id, !m.archived); toast.success(m.archived ? 'Module restored' : 'Module archived') },
    remove: async (m: Module) => {
      if (!canChange(m)) return
      const ok = await confirmDialog({ title: `Delete “${m.name}”?`, message: 'This permanently removes the module, its fields, records, forms, views and workflows. Export a backup first if unsure.', confirmLabel: 'Delete module', danger: true, requireText: m.name })
      if (ok && !canChange(m)) { toast.info('Module was not deleted', 'Return to the original workspace and try again.'); return }
      if (ok) { deleteModule(m.id); toast.success('Module deleted') }
    },
  }
}

function ModuleCard({ m, recordCount, flowCount, inSidebar }: { m: Module; recordCount: number; flowCount: number; inSidebar: boolean }) {
  const perms = usePerms()
  const a = useModuleActions()
  const toggleSidebar = () => {
    setModuleInSidebar(m.id, !inSidebar)
    toast.success(inSidebar ? 'Hidden from the sidebar' : 'Shown in the sidebar')
  }
  return (
    <Card onClick={() => a.open(m)} className="group relative p-4">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-line bg-subtle text-muted"><Icon name={m.icon} size={19} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2"><h3 className="truncate text-[15px] font-semibold"><button type="button" onClick={(e) => { e.stopPropagation(); a.open(m) }} className="block max-w-full truncate text-left rounded-sm focus-visible:outline-2 focus-visible:outline-primary">{m.name}</button></h3>{m.archived && <Badge>Archived</Badge>}{!inSidebar && <Badge color="#9aa0a6"><Icon name="EyeOff" size={11} />Hidden from sidebar</Badge>}</div>
          <p className="mt-0.5 line-clamp-2 min-h-[2.5em] text-[13px] text-muted">{m.description || 'No description'}</p>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <Menu
            items={[
              { label: 'Open records', icon: 'Table2', onClick: () => a.open(m) },
              ...(perms.can('manageFields') ? [
                { label: 'Edit in builder', icon: 'Pencil', onClick: () => a.edit(m) },
                { label: inSidebar ? 'Hide from sidebar' : 'Show in sidebar', icon: inSidebar ? 'EyeOff' : 'Eye', disabled: m.archived, onClick: toggleSidebar },
                { label: 'Duplicate', icon: 'Copy', onClick: () => a.duplicate(m) },
                { label: m.archived ? 'Restore' : 'Archive', icon: m.archived ? 'RotateCcw' : 'Archive', onClick: () => a.archive(m) },
                { divider: true },
                { label: 'Delete', icon: 'Trash2', danger: true, onClick: () => void a.remove(m) },
              ] : []),
            ]}
            trigger={({ toggle, ref }) => <button ref={ref} type="button" aria-label={`Actions for ${m.name}`} onClick={toggle} className="inline-flex size-8 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-fg"><MoreHorizontal size={16} /></button>}
          />
        </div>
      </div>
      <div className="mt-3 flex items-center gap-3 text-xs text-muted">
        <span>{recordCount} records</span><span>·</span><span>{m.fields.length} fields</span>
        {flowCount > 0 && <><span>·</span><span className="inline-flex items-center gap-1 text-link"><Icon name="Network" size={11} />{flowCount} flow{flowCount === 1 ? '' : 's'}</span></>}
        {m.category && <Badge className="ml-auto">{m.category}</Badge>}
      </div>
    </Card>
  )
}

type ModuleGroup = { label: string; modules: Module[] }
const modulesIn = (g: ModuleGroup) => g.modules

export function ModulesPage() {
  const [q, setQ] = useState('')
  const [archived, setArchived] = useState(false)
  const [creating, setCreating] = useState(false)
  const go = useGo()
  const perms = usePerms()
  const ws = useWsId()
  const modules = useModules({ includeArchived: archived }).filter(m => perms.canModule(m, 'view'))
  const records = useRecords()
  const flows = useDataFlows()
  const nav = useSettingsStore((s) => s.settings.nav[ws])
  // Aggregate counts once instead of scanning all workspace records and flows
  // separately inside every mounted card.
  const recordCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of records) counts.set(r.moduleId, (counts.get(r.moduleId) ?? 0) + 1)
    return counts
  }, [records])
  const flowCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const flow of flows) {
      counts.set(flow.sourceModuleId, (counts.get(flow.sourceModuleId) ?? 0) + 1)
      if (flow.targetModuleId !== flow.sourceModuleId) counts.set(flow.targetModuleId, (counts.get(flow.targetModuleId) ?? 0) + 1)
    }
    return counts
  }, [flows])
  const sidebarModules = useMemo(() => new Set((nav ?? []).map((item) => item.moduleId)), [nav])
  const query = q.trim().toLowerCase()
  const filtered = useMemo(() => modules.filter((m) => !query || `${m.name} ${m.description ?? ''} ${m.category ?? ''}`.toLowerCase().includes(query)), [modules, query])
  const groups = useMemo(() => {
    const map = new Map<string, ModuleGroup>()
    for (const m of filtered) {
      const label = m.category || 'General'
      if (!map.has(label)) map.set(label, { label, modules: [] })
      map.get(label)!.modules.push(m)
    }
    return [...map.values()]
  }, [filtered])
  const [page, setPage] = useGroupedPage(groups, modulesIn, 24, JSON.stringify([ws, query, archived]))
  return (
    <Page title="All Modules">
      <PageHeader title="All Modules" icon="Boxes" description="Every table in this workspace. Open one to work with its records, or edit its structure in the builder."
        actions={perms.can('manageFields') && <><Button icon="LayoutTemplate" onClick={() => go('/templates')}>From template</Button><Button variant="primary" icon="Plus" onClick={() => setCreating(true)}>New module</Button></>} />
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search modules…" className="w-full max-w-xs" />
        <Switch checked={archived} onChange={setArchived} label="Show archived" />
      </div>
      {modules.length === 0 ? (
        <CrmEmptyState label="Loading workspace modules…"><EmptyState icon="Boxes" title="No modules yet" description={perms.can('manageFields') ? 'Create a module or install a template to get started.' : 'No modules are available to your role. Ask an admin for access.'} action={perms.can('manageFields') && <><Button variant="primary" icon="Plus" onClick={() => setCreating(true)}>New module</Button><Button onClick={() => go('/templates')}>Browse templates</Button></>} /></CrmEmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState icon="SearchX" title="No matching modules" description={`Nothing matches “${q}”.`} action={<Button onClick={() => setQ('')}>Clear search</Button>} />
      ) : <>
        {page.items.map(({ group, rows }) => (
          <section key={group.label} className="mb-7">
            <h2 className="mb-2 text-xs font-semibold tracking-wider text-muted uppercase">{group.label}</h2>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{rows.map((m) => <ModuleCard key={m.id} m={m} recordCount={recordCounts.get(m.id) ?? 0} flowCount={flowCounts.get(m.id) ?? 0} inSidebar={sidebarModules.has(m.id)} />)}</div>
          </section>
        ))}
        <Pager page={page} onPage={setPage} label="modules" />
      </>}
      <NewModuleDialog open={creating} onClose={() => setCreating(false)} onCreated={(m) => go(`/m/${m.id}`)} />
    </Page>
  )
}