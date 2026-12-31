// @vitest-environment jsdom
import { useAuthStore } from '#/genius/auth/authStore'
import { useSyncStore } from '#/crm/sync/engine'
import { clearAutomaticSummaryCache, SUMMARY_DEBOUNCE_MS } from '#/genius/service/automaticSummary'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router'
import { DashboardsPage } from '#/pages/DashboardsPage'
import { collectDashboardFacts } from '#/components/dashboard/summaryFacts'
import { EngineWidgetView } from '#/components/dashboard/EngineWidget'
import { ExecutiveSummary } from '#/components/dashboard/ExecutiveSummary'
import { useDashboardStore } from '#/stores/collections'
import { useModuleStore } from '#/stores/moduleStore'
import { useRecordStore } from '#/stores/recordStore'
import { useSelectionStore } from '#/stores/selectionStore'
import { ensureDefaultDashboard } from '#/engine/defaultDashboard'
import { createUserDashboard, saveDashboardLayout } from '#/engine/dashboardService'
import type { DashboardWidgetShape } from '#/engine/schema'
import { field, mod, rec } from './engine-fixtures'
import { resetWorld, roleById, WS } from './helpers'
const transport=vi.hoisted(()=>vi.fn())
vi.mock('#/genius/service/transport',async(importOriginal)=>({...await importOriginal<typeof import('#/genius/service/transport')>(),httpTransport:transport}))
const sales=()=>mod('sales','Sales',[field('amount','currency',{currency:'USD'}),field('stage','dropdown',{options:[{id:'won',label:'Won'},{id:'open',label:'Open'}]})])
const widgets:DashboardWidgetShape[]=[{id:'count',type:'record_count',title:'Deal count',source:{entity:'sales',filters:[{field:'stage',operator:'equal',value:'won'}]},layout:{w:1,h:1,order:0}},{id:'total',type:'kpi',title:'Sales value',source:{entity:'sales',field:'amount',aggregation:'sum'},layout:{w:1,h:1,order:1}}]
const rows=()=>[rec('sales','r1',{amount:12.5,stage:'won'}),rec('sales','r2',{amount:20,stage:'open'}),rec('sales','other',{amount:10000,stage:'won'},{workspaceId:'other'}),rec('sales','trash',{amount:10000,stage:'won'},{deletedAt:'2026-01-01'}),rec('sales','archived',{amount:10000,stage:'won'},{archived:true})]
const response=(answer='There is one won deal. Review the open deal.')=>({ok:true,envelope:{status:'ok',answer},provider:'mock'})
const source={kind:'engine' as const,widgets}
const summary=()=>within(screen.getByTestId('executive-summary'))
async function renderPage(){const root=createRootRoute({component:Outlet});const page=createRoute({getParentRoute:()=>root,path:'/dashboards',component:DashboardsPage});const router=createRouter({routeTree:root.addChildren([page]),history:createMemoryHistory({initialEntries:['/dashboards']})});await router.load();render(<RouterProvider router={router}/>)}
beforeEach(()=>{
  resetWorld();useAuthStore.setState({status:"signedIn",userId:"test-account"});useSyncStore.setState({mode:"online",lastSyncedAt:Date.now(),detached:[]});clearAutomaticSummaryCache();transport.mockReset();transport.mockResolvedValue(response());useModuleStore.getState().setAll([sales()]);useRecordStore.getState().setAll(rows());useSelectionStore.getState().set({dashboardId:null});window.scrollTo=vi.fn()
})
afterEach(()=>{cleanup();clearAutomaticSummaryCache();vi.useRealTimers()})
it('reads exact filtered metrics, respects workspace/archived/deleted and disabled widgets',()=>{
  const result=collectDashboardFacts({kind:'engine',widgets:[...widgets,{...widgets[0],id:'disabled',enabled:false}]},{ws:WS,actor:{userId:'usr_owner',role:roleById('role_owner')},modules:[sales()],records:rows(),calculations:[],activities:[],runs:[],workflows:[],now:new Date()})
  expect(result.total).toBe(2);expect(result.facts.map(x=>[x.label,x.value])).toEqual([['Deal count','1'],['Sales value','$32.50']])
})
it('does not expose denied modules or fields and honors record scope',()=>{
  const actor={userId:'usr_owner',role:roleById('role_owner')};const m=sales();m.fields[0].permissions={[actor.role.id]:'hidden'};m.recordScope={[actor.role.id]:'own'}
  const own=rec('sales','own',{amount:12,stage:'won'},{createdBy:actor.userId});const other=rec('sales','other',{amount:80,stage:'won'},{createdBy:'someone'})
  const input={ws:WS,actor,modules:[m],records:[own,other],calculations:[],activities:[],runs:[],workflows:[],now:new Date()}
  const snapshot=collectDashboardFacts({kind:'engine',widgets:[{...widgets[0],source:{entity:'sales'}},widgets[1]]},input)
  expect(snapshot.facts).toMatchObject([{label:'Deal count',value:'1'}]);expect(snapshot.omitted).toBe(1)
  m.permissions={[actor.role.id]:{view:false}} as never
  expect(collectDashboardFacts(source,input).facts).toEqual([])
})
it('actual /dashboards route automatically invokes scoped Genius',async()=>{
  ensureDefaultDashboard(WS)
  const d=createUserDashboard(WS,'usr_owner','Executive test')
  expect(d.ok).toBe(true)
  expect(saveDashboardLayout(WS,'usr_owner',d.dashboard!.id,{widgets},null).ok).toBe(true)
  useSelectionStore.getState().set({dashboardId:d.dashboard!.id})
  await renderPage()
  expect(summary().getByRole('heading',{name:'Genius Executive Summary'})).toBeTruthy()
  expect(transport).not.toHaveBeenCalled();expect(summary().queryByRole('button')).toBeNull()
  expect(await summary().findByText('There is one won deal. Review the open deal.')).toBeTruthy()
  const arg=transport.mock.calls[0][0];expect(arg).toMatchObject({workspaceId:WS,operation:'question',kind:'answer',discussOnly:true,isolatedAnswer:true,variable:{data:{dashboard:{id:d.dashboard!.id},facts:[{label:'Deal count',value:'1'},{label:'Sales value',value:'$32.50'}]}}})
  expect(arg.summaryCache).toMatchObject({kind:'dashboard',resourceId:d.dashboard!.id});expect(arg.summaryCache.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  expect(JSON.stringify(arg.variable.data)).not.toContain('r1');expect(JSON.stringify(arg.variable.data)).not.toContain('10000')
})
it('legacy dashboard displays summary on actual route',async()=>{
  useDashboardStore.getState().setAll([{id:'legacy',name:'Legacy',workspaceId:WS,widgets:[{id:'legacy_count',type:'stat',title:'Legacy count',moduleId:'sales',agg:'count',dateRange:'all',filters:[],w:1,h:1}],createdAt:'2026-01-01',updatedAt:'2026-01-01'}]);useSelectionStore.getState().set({dashboardId:'legacy'});await renderPage();expect(summary().getByRole('heading')).toBeTruthy();expect(await summary().findByText('There is one won deal. Review the open deal.')).toBeTruthy()
})
it('debounces and ignores stale response after data changes; generates replacement automatically',async()=>{
  vi.useFakeTimers();let resolve!:(x:unknown)=>void;transport.mockReturnValueOnce(new Promise(r=>{resolve=r}))
  render(<ExecutiveSummary dashboardId="d" name="D" source={source}/>)
  expect(transport).not.toHaveBeenCalled();await act(async()=>vi.advanceTimersByTimeAsync(SUMMARY_DEBOUNCE_MS));expect(transport).toHaveBeenCalledTimes(1)
  act(()=>useRecordStore.getState().setAll([rec('sales','new',{amount:5,stage:'won'})]))
  await act(async()=>resolve(response('Old answer NOT TO SHOW')))
  expect(summary().queryByText('Old answer NOT TO SHOW')).toBeNull()
  transport.mockResolvedValueOnce({ok:false,retryable:false})
  await act(async()=>vi.advanceTimersByTimeAsync(SUMMARY_DEBOUNCE_MS));expect(summary().getByRole('alert')).toBeTruthy()
  cleanup();render(<ExecutiveSummary dashboardId="empty" name="Empty" source={{kind:'engine',widgets:[]}}/>)
  await act(async()=>vi.advanceTimersByTimeAsync(1000));expect(summary().getByText(/No readable data/)).toBeTruthy()
})
it('new dashboards use shared workspace collection and the full picker; saved standard widget renders and summarizes',async()=>{
  await renderPage()
  fireEvent.click(screen.getAllByRole('button',{name:'New dashboard'})[0])
  const input=screen.getByRole('textbox')
  fireEvent.change(input,{target:{value:'Shared sales'}})
  fireEvent.click(screen.getByRole('button',{name:'Create'}))
  await waitFor(()=>expect(useDashboardStore.getState().items.some(d=>d.name==='Shared sales'&&d.workspaceId===WS)).toBe(true))
  fireEvent.click(screen.getAllByRole('button',{name:'Add widget'})[0])
  fireEvent.click(screen.getByRole('button',{name:/Record count/}))
  // the real config dialog chooses the only module by default; if not, select explicitly.
  const module=screen.queryByRole('combobox',{name:'Module'})
  if(module&&!((module as HTMLSelectElement).value))fireEvent.change(module,{target:{value:'sales'}})
  const save=within(screen.getByRole('dialog')).getByRole('button',{name:/Add widget|Save widget/})
  expect((save as HTMLButtonElement).disabled).toBe(false);fireEvent.click(save)
  await waitFor(()=>expect(useDashboardStore.getState().items.find(d=>d.name==='Shared sales')?.widgets[0]?.engineWidget?.type).toBe('record_count'))
  expect(summary().getByRole('heading')).toBeTruthy()
})

it('engine renderer hides denied fields and counts only records within actor scope',async()=>{
  const m=sales();m.fields[0].permissions={role_owner:'hidden'};m.recordScope={role_owner:'own'}
  useModuleStore.getState().setAll([m]);useRecordStore.getState().setAll([rec('sales','mine',{amount:7,stage:'won'},{createdBy:'usr_owner'}),rec('sales','private',{amount:999,stage:'won'},{createdBy:'other'})])
  render(<><div data-testid="count"><EngineWidgetView widget={{...widgets[0],source:{entity:'sales'}}} ws={WS}/></div><div data-testid="secret"><EngineWidgetView widget={widgets[1]} ws={WS}/></div></>)
  expect(await within(screen.getByTestId('count')).findByText('1')).toBeTruthy()
  expect(await within(screen.getByTestId('secret')).findByText('This widget uses a field you cannot view.')).toBeTruthy()
  expect(screen.queryByText('$999.00')).toBeNull()
})
