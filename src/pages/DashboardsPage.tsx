import { useStudioLayout } from '#/stores/studioLayoutStore'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAllModules, useCurrentUser, useDashboards, usePerms, useWsId } from '#/hooks/useData'
import { useDashboardStore } from '#/stores/collections'
import { useEngineStore } from '#/stores/engineStore'
import { useConfigNav } from '#/stores/configNavStore'
import { ensureDefaultDashboard } from '#/engine/defaultDashboard'
import { activeDashboard, isOwnedBy, visibleDashboards } from '#/engine/dashboards'
import { createUserDashboard, hasOwnCopy, restoreDefaultDashboard, saveDashboardLayout, validateWidget } from '#/engine/dashboardService'
import { newWidget, sortedWidgets } from '#/engine/dashboardOps'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { useSelectionStore } from '#/stores/selectionStore'
import { cn, nowIso, uid } from '#/utils/id'
import { confirmDialog, toast } from '#/utils/toast'
import type { Dashboard, Widget } from '#/types'
import { Page } from '#/components/layout/Page'
import { Button } from '#/components/ui/Button'
import { NameDialog } from '#/components/ui/Overlays'
import { CrmEmptyState } from '#/components/layout/CrmEmptyState'
import { useCrmSnapshotAvailability } from '#/hooks/useInitialCrmLoad'
import { EmptyState, PageHeader } from '#/components/ui/misc'
import { Menu } from '#/components/ui/Popover'
import { ExecutiveSummary } from '#/components/dashboard/ExecutiveSummary'
import { EngineDashboardView } from '#/components/dashboard/EngineDashboardView'
import { DashboardGrid } from '#/builders/DashboardBuilder/DashboardGrid'
import { WidgetConfigModal } from '#/builders/DashboardBuilder/WidgetConfigModal'
import { AddWidgetPicker } from '#/components/analytics/AddWidgetPicker'
import { newAdvancedWidget, type AdvancedWidgetDef } from '#/analytics/registry'
import { AdvancedWidgetSettings } from '#/components/analytics/AdvancedWidgetSettings'
import { EngineWidgetDialog } from '#/components/dashboard/EngineWidgetDialog'
import { wrapEngineWidget, unwrapEngineWidget } from '#/engine/syncedWidgets'
import { stripMeta } from '#/engine/items'
import type { CalculationBody, DashboardWidgetShape, WidgetKind } from '#/engine/schema'
import { MoreHorizontal } from 'lucide-react'

/**
 * Existing local engine dashboards remain intact; newly created dashboards are shared workspace objects with the full widget catalog.
 */
export function DashboardsPage() {
  const ws = useWsId()
  const legacyAll = useDashboards()
  const modules = useAllModules().filter((m) => !m.archived)
  const perms = usePerms()
  const user = useCurrentUser()
  const userId = user?.id ?? ''
  const sel = useSelectionStore()
  const legacyStore = useDashboardStore.getState()
  const docs = useEngineStore((s) => s.docs)
  const [editing, setEditing] = useState(false)
  const [creating, setCreating] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [picking, setPicking] = useState(false)
  const [configuring, setConfiguring] = useState<Widget | null>(null)
  const [legacyPicking, setLegacyPicking] = useState(false)
  const [syncedDialog,setSyncedDialog] = useState<{widget:DashboardWidgetShape;isNew:boolean;dashboardId:string}|null>(null)
  const canManage = perms.can('manageDashboards')

  // a workspace that predates the engine (or was restored from a backup) gets its Overview config the first time this opens
  const snapshot = useCrmSnapshotAvailability()
  useEffect(() => { if (ws && snapshot === 'ready') ensureDefaultDashboard(ws) }, [ws, snapshot])

  const all = useMemo(() => docs.find((d) => d.id === ws)?.dashboards ?? [], [docs, ws])
  const engineList = useMemo(() => visibleDashboards(all, userId), [all, userId])
  // the overview mirrored for the earlier builder is replaced by the engine one
  const legacyList = useMemo(() => legacyAll.filter((d) => d.id !== `dash_overview_${ws}`), [legacyAll, ws])
  const legacy = legacyList.find((d) => d.id === sel.dashboardId)
  const engine = legacy ? undefined : activeDashboard(all, userId, sel.dashboardId ?? undefined)
  const current = engine?.id ?? legacy?.id

  useEffect(() => { if (current && current !== sel.dashboardId) sel.set({ dashboardId: current }) }, [current]) // eslint-disable-line react-hooks/exhaustive-deps
  const keepEditing = useRef<string | null>(null)
  useEffect(() => {
    // switching dashboards leaves edit mode, except when Studio just sent the person here to edit this one
    const keep = keepEditing.current === current
    keepEditing.current = null
    if (!keep) setEditing(false)
    setSyncedDialog(null)
    setConfiguring(null)
  }, [current])
  // Studio's "Edit" on a drafted dashboard: it was saved as the person's own, so select it and go straight into the builder
  const navDash = useConfigNav((s) => s.dashboard)
  useEffect(() => {
    if (!navDash || navDash.workspaceId !== ws) return
    if (all.some((d) => d.id === navDash.dashboardId) || legacyList.some(d=>d.id===navDash.dashboardId)) {
      keepEditing.current = navDash.dashboardId
      sel.set({ dashboardId: navDash.dashboardId })
      setEditing(true)
    }
    useConfigNav.getState().clear('dashboard')
  }, [navDash, ws, all, legacyList]) // eslint-disable-line react-hooks/exhaustive-deps

  const own = engine ? hasOwnCopy(all, userId, engine) : false
  const personal = !!engine && isOwnedBy(engine, userId) && !engine.baseId

  const createSynced = (name: string) => {
    if(!ws||!canManage)return
    const t=nowIso();const d:Dashboard={id:uid('dash'),workspaceId:ws,name:name.trim()||'New dashboard',widgets:[],createdAt:t,updatedAt:t}
    legacyStore.add(d);keepEditing.current=d.id;sel.set({dashboardId:d.id});setEditing(true)
    toast.success('Dashboard created','Add widgets. Workspace sync saves your changes when connected.')
  }
  const duplicateEngine = () => {
    if (!engine) return
    const r = createUserDashboard(ws, userId, `${engine.name} (copy)`)
    if (!r.ok || !r.dashboard) return void toast.error('Could not duplicate', r.errors[0]?.message)
    const widgets = sortedWidgets(engine.widgets).map((w) => ({ ...structuredClone(w), id: uid('w') }))
    saveDashboardLayout(ws, userId, r.dashboard.id, { widgets })
    sel.set({ dashboardId: r.dashboard.id })
    toast.success('Dashboard duplicated')
  }
  const copyToWorkspace = async () => {
    if(!engine||!canManage||!ws)return
    const workspaceId=ws, original=engine
    const calcs=docs.find(d=>d.id===ws)?.calculations??[]
    const copied=sortedWidgets(original.widgets).map((w,order)=>{
      let calculation=w.calculation
      if(typeof calculation==='string'){
        const found=calcs.find(c=>c.id===calculation||c.name===calculation)
        if(found)calculation=stripMeta(found) as unknown as CalculationBody
      }
      return {...structuredClone(w),id:uid('w'),calculation,layout:{...w.layout,order}}
    })
    if(copied.some(w=>w.type==='calculation'&&typeof w.calculation==='string')){toast.error('This dashboard has a missing local calculation. Resolve it before sharing.');return}
    const invalid=copied.flatMap(w=>validateWidget(ws,w,perms.role)).slice(0,1)
    if(invalid.length){toast.error('The dashboard could not be copied',invalid[0].message);return}
    const ok=await confirmDialog({title:'Copy the dashboard to this workspace?',message:'The new dashboard layout is shared with workspace members and may be edited through Genius. Your personal dashboard stays unchanged. Record permissions still apply.',confirmLabel:'Copy to workspace'})
    if(!ok||useWorkspaceStore.getState().currentId!==workspaceId||useSelectionStore.getState().dashboardId!==original.id)return
    const t=nowIso();const d:Dashboard={id:uid('dash'),workspaceId,name:`${original.name} (workspace copy)`,widgets:copied.map(wrapEngineWidget),createdAt:t,updatedAt:t}
    legacyStore.add(d);sel.set({dashboardId:d.id});toast.success('Workspace copy created','Your local dashboard is unchanged. Genius can use the shared copy once it syncs.')
  }
  const restore = async () => {
    if (!engine) return
    const ok = await confirmDialog({ title: personal ? `Delete “${engine.name}”?` : 'Restore the default dashboard?', message: personal ? 'This dashboard is only yours and cannot be recovered.' : 'Your own layout is removed and you see the project’s default again. Other people are not affected.', confirmLabel: personal ? 'Delete' : 'Restore default', danger: true })
    if (!ok) return
    const r = restoreDefaultDashboard(ws, userId, engine.id)
    if (!r.ok) return void toast.error('Not allowed', r.error)
    sel.set({ dashboardId: null })
    toast.success(personal ? 'Dashboard deleted' : 'Default dashboard restored')
  }

  const setLegacyWidgets = (widgets: Widget[]) => legacy && legacyStore.update(legacy.id, { widgets: widgets.map((w,order)=>{const embedded=unwrapEngineWidget(w);return embedded?wrapEngineWidget({...embedded,layout:{...embedded.layout,order}}):w}) }, ws)
  const openSynced = (widget:DashboardWidgetShape,isNew:boolean) => {
    if(!legacy||!canManage)return
    setLegacyPicking(false);setSyncedDialog({widget,isNew,dashboardId:legacy.id})
  }
  const pickStandard=(type:WidgetKind)=>openSynced(newWidget(type,modules),true)
  const pickAdvanced=(def:AdvancedWidgetDef)=>openSynced(newAdvancedWidget(def),true)
  const saveSynced=(widget:DashboardWidgetShape)=>{
    if(!legacy||!canManage||syncedDialog?.dashboardId!==legacy.id)return
    // Saved calculations in EngineStore are local-only. Sync only a complete inline calculation, never a dangling local reference.
    if(widget.type==='calculation'&&typeof widget.calculation==='string'){toast.error('Use an inline calculation for shared dashboards.');return}
    const wrapped=wrapEngineWidget(widget)
    setLegacyWidgets(syncedDialog.isNew?[...legacy.widgets,wrapped]:legacy.widgets.map(w=>w.id===wrapped.id?wrapped:w))
    setSyncedDialog(null);toast.success(syncedDialog.isNew?'Widget added':'Widget saved')
  }
  const configureSynced=(w:Widget)=>{const engine=unwrapEngineWidget(w);if(engine)openSynced(engine,false);else setConfiguring(w)}
  const target = engine ?? legacy

  return (
    <Page title="Dashboards" wide skeleton="cards">
      <PageHeader title="Dashboards" icon="PieChart" description="Live widgets computed from your records. Everything updates the moment data changes."
        actions={canManage && <>
          {target && <Button icon={editing ? 'Check' : 'Pencil'} variant={editing ? 'primary' : 'secondary'} onClick={() => setEditing((e) => !e)}>{editing ? 'Done editing' : 'Edit dashboard'}</Button>}
          {legacy && <Button variant="secondary" onClick={()=>{const l=useStudioLayout.getState();const head=`Edit shared dashboard ${legacy.name} (ID ${legacy.id}): `;if(l.draft.trim()){toast.error('Finish your existing Genius draft first.');l.setLauncher('open');return}l.setDraft(head);l.setLauncher('open')}}>Edit with Genius</Button>}
          {target && editing && <Button icon="Plus" variant="primary" onClick={() => (engine ? setPicking(true) : setLegacyPicking(true))}>Add widget</Button>}
          <Button icon="Plus" onClick={() => setCreating(true)}>New dashboard</Button>
        </>} />
      {(engineList.length > 0 || legacyList.length > 0) && (
        <div className="mb-5 flex flex-wrap items-center gap-1.5">
          {engineList.map((d) => <button key={d.id} type="button" aria-pressed={d.id === current} onClick={() => sel.set({ dashboardId: d.id })} className={cn('rounded-lg border px-3 py-1.5 text-[13px] font-medium transition', d.id === engine?.id ? 'border-primary bg-subtle text-link' : 'border-line hover:bg-subtle')}>{d.name}<span className="ml-1.5 text-[10px] font-normal text-muted">Local</span></button>)}
          {legacyList.map((d) => <button key={d.id} type="button" aria-pressed={d.id === current} onClick={() => sel.set({ dashboardId: d.id })} className={cn('rounded-lg border px-3 py-1.5 text-[13px] font-medium transition', d.id === legacy?.id ? 'border-primary bg-subtle text-link' : 'border-line hover:bg-subtle')}>{d.name}</button>)}
          {engine && canManage && (
            <Menu items={[
              { label: 'Rename', icon: 'Pencil', disabled: !isOwnedBy(engine, userId) && engine.scope === 'user', onClick: () => setRenaming(true) },
              { label: 'Duplicate locally', icon: 'Copy', onClick: duplicateEngine },
              { label: 'Copy to workspace', icon: 'Copy', onClick: () => void copyToWorkspace() },
              { divider: true },
              { label: personal ? 'Delete' : 'Restore default', icon: personal ? 'Trash2' : 'RotateCcw', danger: personal, disabled: !personal && !own, onClick: () => void restore() },
            ]} trigger={({ toggle, ref }) => <button ref={ref} type="button" aria-label="Dashboard options" onClick={toggle} className="rounded-lg p-1.5 text-muted hover:bg-subtle"><MoreHorizontal size={16} /></button>} />
          )}
          {legacy && canManage && (
            <Menu items={[
              { label: 'Rename', icon: 'Pencil', onClick: () => setRenaming(true) },
              { label: 'Duplicate', icon: 'Copy', onClick: () => { const t = nowIso(); const c: Dashboard = { ...structuredClone(legacy), id: uid('dash'), name: `${legacy.name} (copy)`, widgets: legacy.widgets.map((w) => {const id=uid('w');const embedded=unwrapEngineWidget(w);return embedded?wrapEngineWidget({...embedded,id}):({...w,id})}), createdAt: t, updatedAt: t }; legacyStore.add(c); sel.set({ dashboardId: c.id }); toast.success('Dashboard duplicated') } },
              { divider: true },
              { label: 'Delete', icon: 'Trash2', danger: true, onClick: async () => { if (await confirmDialog({ title: `Delete “${legacy.name}”?`, confirmLabel: 'Delete', danger: true })) { legacyStore.remove(legacy.id); sel.set({ dashboardId: null }) } } },
            ]} trigger={({ toggle, ref }) => <button ref={ref} type="button" aria-label="Dashboard options" onClick={toggle} className="rounded-lg p-1.5 text-muted hover:bg-subtle"><MoreHorizontal size={16} /></button>} />
          )}
        </div>
      )}
      {legacy&&<p className="mb-3 text-xs text-muted">Shared workspace dashboard · available to Genius once workspace sync completes.</p>}
      {engine&&<p className="mb-3 text-xs text-muted">Local dashboard · saved in this browser. Genius can summarize it, but cannot edit it through shared workspace actions.</p>}
      {engine?<ExecutiveSummary key={`${ws}:${engine.id}`} dashboardId={engine.id} name={engine.name} source={{kind:'engine',widgets:engine.widgets}}/>:legacy?<ExecutiveSummary key={`${ws}:${legacy.id}`} dashboardId={legacy.id} name={legacy.name} source={{kind:'legacy',widgets:legacy.widgets}}/>:null}
      {engine ? (
        <EngineDashboardView ws={ws} dashboard={engine} userId={userId} editing={editing} picking={picking} onPickClose={() => setPicking(false)} onEditRequest={() => { setEditing(true); setPicking(true) }} canManage={canManage} />
      ) : !legacy ? (
        <CrmEmptyState label="Loading dashboards…"><EmptyState icon="PieChart" title="No dashboards yet" description={canManage ? 'Create a dashboard and add widgets that summarise your data.' : 'Ask an admin to add a shared dashboard.'} action={canManage && <Button variant="primary" icon="Plus" onClick={() => setCreating(true)}>New dashboard</Button>} /></CrmEmptyState>
      ) : legacy.widgets.length === 0 ? (
        <EmptyState icon="LayoutDashboard" title="This dashboard is empty" description={canManage ? 'Add widgets to start tracking your numbers.' : 'Ask an admin to add widgets.'} action={canManage && <Button variant="primary" icon="Plus" onClick={() => { setEditing(true); setLegacyPicking(true) }}>Add widget</Button>} />
      ) : (
        <DashboardGrid widgets={legacy.widgets} editing={editing && canManage} onChange={setLegacyWidgets} onConfigure={configureSynced} />
      )}

      {legacyPicking&&<AddWidgetPicker open onClose={()=>setLegacyPicking(false)} onPickStandard={pickStandard} onPickAdvanced={pickAdvanced}/> }
      {syncedDialog&&syncedDialog.widget.type==='advanced'&&<AdvancedWidgetSettings key={syncedDialog.widget.id} ws={ws} widget={syncedDialog.widget} onClose={()=>setSyncedDialog(null)} onSave={saveSynced}/>}
      {syncedDialog&&syncedDialog.widget.type!=='advanced'&&<EngineWidgetDialog key={syncedDialog.widget.id} ws={ws} widget={syncedDialog.widget} modules={modules.filter(m=>perms.canModule(m,'view'))} calculations={[]} isNew={syncedDialog.isNew} onClose={()=>setSyncedDialog(null)} onSave={saveSynced}/>}
      {configuring && <WidgetConfigModal widget={configuring} onClose={() => setConfiguring(null)} onSave={(w) => { legacy && setLegacyWidgets(legacy.widgets.map((x) => (x.id === w.id ? w : x))); setConfiguring(null) }} />}
      <NameDialog open={creating} title="New dashboard" label="Dashboard name" initial="New dashboard" confirmLabel="Create" onClose={() => setCreating(false)} onSubmit={createSynced} />
      {target && (
        <NameDialog open={renaming} title="Rename dashboard" label="Dashboard name" initial={target.name} onClose={() => setRenaming(false)} onSubmit={(n) => {
          if (legacy) return void legacyStore.update(legacy.id, { name: n }, ws)
          if (engine) { const r = saveDashboardLayout(ws, userId, engine.id, { name: n }); if (!r.ok) toast.error('Could not rename', r.errors[0]?.message) }
        }} />
      )}
    </Page>
  )
}
