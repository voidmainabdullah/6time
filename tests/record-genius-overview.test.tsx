// @vitest-environment jsdom
import { useAuthStore } from '#/genius/auth/authStore'
import { useSyncStore } from '#/crm/sync/engine'
import { clearAutomaticSummaryCache, SUMMARY_DEBOUNCE_MS } from '#/genius/service/automaticSummary'
import { afterEach,beforeEach,expect,it,vi } from 'vitest'
import { act,cleanup,render,screen,within } from '@testing-library/react'
import { createMemoryHistory,createRootRoute,createRoute,createRouter,Outlet,RouterProvider } from '@tanstack/react-router'
import { RecordDrawer } from '#/components/records/RecordDrawer'
import { useUiStore } from '#/stores/uiStore'
import { RecordPage } from '#/crm/record/RecordPage'
import { collectRecordSummary } from '#/crm/record/recordSummaryFacts'
import { useModuleStore } from '#/stores/moduleStore'
import { useRecordStore } from '#/stores/recordStore'
import { resetWorld,roleById,WS } from './helpers'
import { field,mod,rec } from './engine-fixtures'
const transport=vi.hoisted(()=>vi.fn())
vi.mock('#/genius/service/transport',async orig=>({...await orig<typeof import('#/genius/service/transport')>(),httpTransport:transport}))
const module=()=>mod('crm_custom','Custom clients',[field('name','shortText',{label:'Name'}),field('status','dropdown',{options:[{id:'active',label:'Active'}]}),field('amount','currency',{currency:'USD'}),field('industry','shortText'),field('secret_hidden','shortText',{permissions:{role_owner:'hidden'}}),field('email','email'),field('password','password'),field('notes','longText'),field('sensitive_amount','number',{sensitive:true}),field('related','relationship'),field('calculated','number',{calculated:true})])
const row=(id='one')=>rec('crm_custom',id,{name:'Visible person',status:'active',amount:35.25,industry:'Engineering',secret_hidden:'HIDDEN_SECRET',email:'private@example.com',password:'PASSWORD_SECRET',notes:'PRIVATE_LONG_NOTE',sensitive_amount:99999,related:['OTHER_RECORD_ID'],calculated:12345},{createdBy:'usr_owner'})
const reply=(answer='The record is active. Review the recorded value before the next step.')=>({ok:true,envelope:{status:'ok',answer}})
async function renderPage(url='/r/crm_custom/one'){
  const root=createRootRoute({component:Outlet})
  const detail=createRoute({getParentRoute:()=>root,path:'/r/$moduleId/$recordId',component:()=>{const p=detail.useParams();return <RecordPage moduleId={p.moduleId} recordId={p.recordId}/>}})
  const back=createRoute({getParentRoute:()=>root,path:'/m/$moduleId',component:()=> <h1>Module</h1>})
  const modules=createRoute({getParentRoute:()=>root,path:'/modules',component:()=> <h1>Modules</h1>})
  const router=createRouter({routeTree:root.addChildren([detail,back,modules]),history:createMemoryHistory({initialEntries:[url]})})
  await router.load();render(<RouterProvider router={router}/>);return router
}
const summary=()=>within(screen.getByTestId('record-summary'))
beforeEach(()=>{resetWorld();useAuthStore.setState({status:"signedIn",userId:"test-account"});useSyncStore.setState({mode:"online",lastSyncedAt:Date.now(),detached:[]});clearAutomaticSummaryCache();useUiStore.getState().closeRecord();transport.mockReset();transport.mockResolvedValue(reply());useModuleStore.getState().setAll([module()]);useRecordStore.getState().setAll([row(),{...row('two'),data:{...row().data,industry:'Retail',amount:80}}]);window.scrollTo=vi.fn()})
afterEach(()=>{cleanup();clearAutomaticSummaryCache();vi.useRealTimers()})
it('collects only safe readable selected facts, not identifiers or hidden and derived data',()=>{
 const s=collectRecordSummary(module(),row(),WS,{userId:'usr_owner',role:roleById('role_owner')})
 expect(s.facts).toEqual([{label:'status',value:'Active'},{label:'amount',value:'USD 35.25'},{label:'industry',value:'Engineering'}]);expect(s.allowed).toBe(true)
 expect(collectRecordSummary(module(),row(),'wrong_ws',{userId:'usr_owner',role:roleById('role_owner')}).allowed).toBe(false)
})
it('real custom record page automatically sends bounded read-only facts',async()=>{
 await renderPage();expect(screen.getByRole('heading',{name:'Visible person'})).toBeTruthy();expect(summary().getByRole('heading')).toBeTruthy();expect(transport).not.toHaveBeenCalled()
 expect(await summary().findByText('The record is active. Review the recorded value before the next step.')).toBeTruthy()
 const req=transport.mock.calls[0][0];expect(req).toMatchObject({workspaceId:WS,operation:'question',kind:'answer',discussOnly:true,isolatedAnswer:true});expect(req.summaryCache).toMatchObject({kind:'record',resourceId:'one'});expect(req.summaryCache.fingerprint).toMatch(/^[a-f0-9]{64}$/);const body=JSON.stringify(req.variable.data)
 expect(body).toContain('USD 35.25');for(const forbidden of ['Visible person','HIDDEN_SECRET','private@example.com','PASSWORD_SECRET','PRIVATE_LONG_NOTE','99999','OTHER_RECORD_ID','12345','Retail'])expect(body).not.toContain(forbidden)
})
it('rejects wrong module, foreign workspace and recordScope own outside actor before showing detail or summary',async()=>{
 useRecordStore.getState().setAll([row(),{...row('foreign'),workspaceId:'other'}])
 await renderPage('/r/crm_custom/foreign');expect(screen.queryByTestId('record-summary')).toBeNull();expect(screen.getByText('This record no longer exists')).toBeTruthy();cleanup()
 await renderPage('/r/not_the_module/one');expect(screen.queryByTestId('record-summary')).toBeNull();cleanup()
 useModuleStore.getState().setAll([{...module(),recordScope:{role_owner:'own'}}]);useRecordStore.getState().setAll([{...row(),createdBy:'other_person'}]);await renderPage();expect(screen.queryByTestId('record-summary')).toBeNull();expect(transport).not.toHaveBeenCalled()
})
it('discards stale response after opening another record and generates the new record automatically',async()=>{
 let finish!:(v:unknown)=>void;transport.mockReturnValueOnce(new Promise(r=>{finish=r}));const router=await renderPage()
 await new Promise(r=>setTimeout(r,SUMMARY_DEBOUNCE_MS+80))
 await act(async()=>{await router.navigate({to:'/r/$moduleId/$recordId',params:{moduleId:'crm_custom',recordId:'two'}})})
 await act(async()=>finish(reply('OLD INVALID RECORD SUMMARY')));expect(summary().queryByText('OLD INVALID RECORD SUMMARY')).toBeNull()
 expect(await summary().findByText('The record is active. Review the recorded value before the next step.')).toBeTruthy()
 expect(JSON.stringify(transport.mock.calls[1][0].variable.data)).toContain('Retail')
})
it('default module-row quick view uses the same overview and denies foreign records',async()=>{
 useRecordStore.getState().setAll([row(),{...row('foreign'),workspaceId:'other'}])
 const root=createRootRoute({component:Outlet});const route=createRoute({getParentRoute:()=>root,path:'/m/$moduleId',component:RecordDrawer});const router=createRouter({routeTree:root.addChildren([route]),history:createMemoryHistory({initialEntries:['/m/crm_custom']})});await router.load();render(<RouterProvider router={router}/>)
 act(()=>useUiStore.getState().showRecord('crm_custom','one'));expect(summary().getByRole('heading')).toBeTruthy();expect(transport).not.toHaveBeenCalled()
 act(()=>useUiStore.getState().showRecord('crm_custom','foreign'));expect(screen.queryByTestId('record-summary')).toBeNull();expect(screen.getByText('This record no longer exists')).toBeTruthy()
})
