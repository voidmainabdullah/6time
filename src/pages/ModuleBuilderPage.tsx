import { useEffect, useMemo, useState } from 'react'
import { useModules, usePerms, useWsId } from '#/hooks/useData'
import { useSelectionStore } from '#/stores/selectionStore'
import { Page } from '#/components/layout/Page'
import { useGo } from '#/components/layout/AppLink'
import { Button } from '#/components/ui/Button'
import { EmptyState, PageHeader, Tabs } from '#/components/ui/misc'
import { Icon } from '#/components/ui/Icon'
import { Notice } from '#/components/ui/misc'
import { cn } from '#/utils/id'
import { FieldManager } from '#/builders/ModuleBuilder/FieldManager'
import { ModuleSettings } from '#/builders/ModuleBuilder/ModuleSettings'
import { DataFlowWorkspace } from '#/builders/DataFlow/DataFlowWorkspace'
import { DataFlowEngineProvider } from '#/builders/DataFlow/DataFlowEngineProvider'
import { NewModuleDialog } from '#/builders/ModuleBuilder/NewModuleDialog'
import { FormsPanel, RelationshipsPanel } from '#/builders/ModuleBuilder/ModulePanels'
import { useModuleActions } from './ModulesPage'
import { CrmEmptyState } from '#/components/layout/CrmEmptyState'
import { SearchInput } from '#/components/ui/controls'
import { Pager, usePageCursor } from '#/components/records/ViewShared'
import { paginate } from '#/services/viewData'

type Tab = 'fields' | 'settings' | 'relationships' | 'forms' | 'dataflow'

export function ModuleBuilderPage() {
  const perms = usePerms()
  const modules = useModules({ includeArchived: true }).filter(m => perms.canModule(m, 'view'))
  const go = useGo()
  const a = useModuleActions()
  const selId = useSelectionStore((s) => s.moduleId)
  const [tab, setTab] = useState<Tab>('fields')
  const [creating, setCreating] = useState(false)
  const [q, setQ] = useState('')
  const ws = useWsId()
  const current = modules.find((m) => m.id === selId) ?? modules[0]
  const query = q.trim().toLowerCase()
  const filtered = useMemo(() => modules.filter((m) => !query || `${m.name} ${m.description ?? ''} ${m.category ?? ''}`.toLowerCase().includes(query)), [modules, query])
  const selectedIndex = query ? -1 : filtered.findIndex((m) => m.id === current?.id)
  const [requested, setPage] = usePageCursor(JSON.stringify([ws, query, query ? null : current?.id]), selectedIndex < 0 ? 1 : Math.floor(selectedIndex / 30) + 1)
  const page = paginate(filtered, requested, 30)
  useEffect(() => { if (requested !== page.page) setPage(page.page) }, [requested, page.page]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (current && current.id !== selId) useSelectionStore.getState().set({ moduleId: current.id }) }, [current, selId])

  return (
    <Page title="Module Builder" skeleton="cards" wide>
      <PageHeader title="Module Builder" icon="Wand2" description="Design the structure of your CRM: modules, their fields and the links between them."
        actions={perms.can('manageFields') && <Button variant="primary" icon="Plus" onClick={() => setCreating(true)}>New module</Button>} />
      {!perms.can('manageFields') && <div className="mb-4"><Notice tone="warning">Your role can’t change module structure. You can browse but not edit.</Notice></div>}
      {modules.length === 0 ? (
        <CrmEmptyState variant="form" label="Loading workspace modules…"><EmptyState icon="Wand2" title="No modules to build yet" description={perms.can('manageFields') ? 'Create your first module, or install a ready-made template.' : 'No modules are available to your role. Ask an admin for access.'} action={perms.can('manageFields') && <><Button variant="primary" icon="Plus" onClick={() => setCreating(true)}>New module</Button><Button onClick={() => go('/templates')}>Browse templates</Button></>} /></CrmEmptyState>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[240px_1fr]">
          <nav aria-label="Modules" className="scroll-thin max-h-[70vh] space-y-1 overflow-y-auto rounded-xl border border-line bg-surface p-2">
            <SearchInput value={q} onChange={setQ} placeholder="Find module…" className="mb-2 w-full" />
            {filtered.length === 0 && <div className="space-y-2 px-2 py-3 text-xs text-muted">No matching modules.<Button size="xs" onClick={() => setQ('')}>Clear search</Button></div>}
            {page.items.map((m) => (
              <button key={m.id} type="button" onClick={() => useSelectionStore.getState().set({ moduleId: m.id })} className={cn('flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition', current?.id === m.id ? 'bg-subtle font-medium text-link' : 'hover:bg-subtle')}>
                <span className="flex size-6 items-center justify-center rounded-md border border-line bg-subtle text-muted"><Icon name={m.icon} size={13} /></span>
                <span className="min-w-0 flex-1 truncate">{m.name}</span>
                {m.archived && <span className="text-[10px] text-muted">archived</span>}
              </button>
            ))}
            <Pager page={page} onPage={setPage} label="modules" />
          </nav>
          {current && (
            <div className="min-w-0 rounded-xl border border-line bg-surface p-5">
              <div className="mb-4 flex flex-wrap items-center gap-3">
                <span className="flex size-10 items-center justify-center rounded-xl border border-line bg-subtle text-muted"><Icon name={current.icon} size={19} /></span>
                <div className="min-w-0 flex-1"><h2 className="truncate text-lg font-semibold">{current.name}</h2><p className="text-xs text-muted">{current.fields.length} fields</p></div>
                <Button size="sm" icon="Table2" onClick={() => a.open(current)}>Open records</Button>
                {perms.can('manageFields') && <Button size="sm" icon="Copy" onClick={() => a.duplicate(current)}>Duplicate</Button>}
                {perms.can('manageFields') && <Button size="sm" icon={current.archived ? 'RotateCcw' : 'Archive'} onClick={() => a.archive(current)}>{current.archived ? 'Restore' : 'Archive'}</Button>}
                {perms.can('manageFields') && <Button size="sm" variant="danger" icon="Trash2" onClick={() => void a.remove(current)}>Delete</Button>}
              </div>
              <Tabs<Tab> colorful className="mb-5" value={tab} onChange={setTab} tabs={[{ id: 'fields', label: 'Fields', icon: 'Columns3' }, { id: 'settings', label: 'Settings & access', icon: 'Settings' }, { id: 'relationships', label: 'Relationships', icon: 'Link2' }, { id: 'forms', label: 'Forms', icon: 'FormInput' }, { id: 'dataflow', label: 'Data flow', icon: 'Network' }]} />
              {tab === 'fields' && <FieldManager module={current} />}
              {tab === 'settings' && <ModuleSettings module={current} />}
              {tab === 'relationships' && <RelationshipsPanel module={current} />}
              {tab === 'forms' && <FormsPanel module={current} />}
              {tab === 'dataflow' && <DataFlowEngineProvider><DataFlowWorkspace focusModuleId={current.id} /></DataFlowEngineProvider>}
            </div>
          )}
        </div>
      )}
      <NewModuleDialog open={creating} onClose={() => setCreating(false)} onCreated={(m) => { useSelectionStore.getState().set({ moduleId: m.id }); setTab('fields') }} />
    </Page>
  )
}
