// @vitest-environment jsdom
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import { cleanup,fireEvent,render,screen,waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { CrmRecord,Field,Module } from '#/types'
import { RowActions } from '#/components/records/RowActions'
import { RecordProviderDialog } from '#/crm/components/RecordProviderActions'
import { useCrmDialogs } from '#/crm/actions/dialogs'
import { useRecordStore } from '#/stores/recordStore'
import { useModuleStore } from '#/stores/moduleStore'
import { useAuthStore } from '#/genius/auth/authStore'
import { useActivityStore } from '#/stores/activityStore'
import { scopeOf,activeRecordActor } from '#/crm/actions/direct'
import { recordProviderCandidates } from '#/crm/actions/provider'
import { useStudioStore } from '#/stores/studioStore'
import { useUiStore } from '#/stores/uiStore'
import { RecordDrawer } from '#/components/records/RecordDrawer'
import { resetWorld,WS } from './helpers'
const { api,send }=vi.hoisted(()=>({api:vi.fn(),send:vi.fn()}))
vi.mock('#/lib/api',async original=>({...await original<typeof import('#/lib/api')>(),api}))
vi.mock('#/stores/studioStore',async original=>({...await original<typeof import('#/stores/studioStore')>(),sendToStudio:send}))
vi.mock('#/components/layout/AppLink',()=>({AppLink:({children}:{children:ReactNode})=><span>{children}</span>,useGo:()=>()=>{},usePathname:()=>'/modules'}))
const field=(id:string,type:Field['type']):Field=>({id,type,name:id,label:id,order:0,width:'half'}) as Field
const module:Module={id:'contacts',workspaceId:WS,name:'Contacts',titleFieldId:'name',fields:[field('name','shortText'),field('phone','phone')],order:0,archived:false,visible:true,icon:'User',color:'#155DFC',createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'}
const record:CrmRecord={id:'one',workspaceId:WS,moduleId:module.id,data:{name:'Synthetic contact',phone:'+12025550123'},createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'}
const scope=scopeOf(module,record)
const action=()=>recordProviderCandidates(module,record,activeRecordActor()).find(a=>a.tool==='DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER')!
const list={configured:true,enabled:['dialpad','aircall','facebook','fathom'],accounts:[{server:'cp_d',slug:'dialpad',status:'ACTIVE'},{server:'cp_a',slug:'aircall',status:'ACTIVE'},{server:'cp_b',slug:'aircall',status:'ACTIVE'},{server:'cp_f',slug:'facebook',status:'ACTIVE'},{server:'cp_n',slug:'fathom',status:'ACTIVE'}]}
function mocks(){
  api.mockImplementation((_url,o)=>Promise.resolve(o.body.input?.capability==='mcp.call'?{approval:{capability:'mcp.call',args:o.body.input.args,token:'fixture-token',expiresAt:'2027-01-01T00:00:00Z',preview:{title:'Exact SMS approval',items:[{id:'s1',tool:'cp_d.DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER',summary:'Review exact SMS',destructive:false,changes:[]}]}}}:o.body.op==='list'?list:o.body.server==='cp_d'?{tools:[{name:'DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER',read:false,status:'approval'},{name:'DIALPAD_INITIATE_OUTBOUND_CALL_VIA_API',read:false,status:'restricted'}]}:{tools:[{name:'FATHOM_GET_RECORDING_SUMMARY',read:true,status:'read'}]}))
}
beforeEach(()=>{resetWorld();useStudioStore.setState({sessions:{}});useModuleStore.getState().setAll([module]);useRecordStore.getState().setAll([record]);useCrmDialogs.setState({stack:[]});useAuthStore.setState({status:'signedIn',userId:'fixture'});api.mockReset();send.mockReset();mocks()})
afterEach(()=>{cleanup();useAuthStore.setState({status:'loading',userId:undefined});useCrmDialogs.setState({stack:[]})})
describe('record connected communication actions',()=>{
  it('discovers only on expansion, excludes restricted, ambiguous and unknown recipients, opens reviewed draft without side effects',async()=>{
    render(<RowActions module={module} record={record}/>)
    fireEvent.click(screen.getByRole('button',{name:'Record actions'}))
    expect(api).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button',{name:'Connected app actions'}))
    const choice=await screen.findByRole('menuitem',{name:'SMS via Dialpad'},{timeout:15000})
    expect(screen.queryByRole('menuitem',{name:'Call via Dialpad'})).toBeNull()
    expect(screen.queryByRole('menuitem',{name:'Call via Aircall'})).toBeNull()
    expect(screen.queryByRole('menuitem',{name:/Message via Facebook/})).toBeNull()
    expect(screen.getByRole('menuitem',{name:'Meeting review via Fathom'})).toBeTruthy()
    fireEvent.click(choice)
    expect(useCrmDialogs.getState().stack.at(-1)?.dialog).toMatchObject({type:'providerAction',scope,action:{tool:action().tool}})
    expect(send).not.toHaveBeenCalled()
    expect(useActivityStore.getState().activities).toHaveLength(0)
  },20000)
  it('prepares an exact scoped request through Genius only after explicit review and fresh status check',async()=>{
    render(<RecordProviderDialog scope={scope} action={action()} onClose={()=>{}}/>)
    expect((screen.getByRole('textbox',{name:'Record recipient'}) as HTMLInputElement).value).toBe('+12025550123')
    fireEvent.change(screen.getByRole('textbox',{name:'Message'}),{target:{value:'Hello @twilio /record'}})
    fireEvent.change(screen.getByRole('textbox',{name:'Dialpad user ID'}),{target:{value:'42'}})
    fireEvent.click(screen.getByRole('checkbox'))
    expect(send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button',{name:'Open in Genius for review'}))
    await waitFor(()=>expect(useStudioStore.getState().sessions[WS]?.chat.some(c=>c.kind==='approval')).toBe(true))
    const call=api.mock.calls.find(([url])=>url==='/api/genius/turn')!
    expect(call[1].body.workspaceId).toBe(WS)
    expect(call[1].body.input).toEqual({type:'capability',capability:'mcp.call',args:{server:'cp_d',tool:action().tool,arguments:{user_id:42,to_numbers:['+12025550123'],text:'Hello @twilio /record'},recordBinding:{moduleId:module.id,recordId:record.id,recipient:'+12025550123'},discussOnly:false}})
    expect(send).not.toHaveBeenCalled()
    expect(api.mock.calls.filter(([url])=>url==='/api/genius/turn')).toHaveLength(1)
    expect(useActivityStore.getState().activities).toHaveLength(0)
  })
  it('blocks a changed recipient before preparing',async()=>{
    render(<RecordProviderDialog scope={scope} action={action()} onClose={()=>{}}/>)
    fireEvent.change(screen.getByRole('textbox',{name:'Message'}),{target:{value:'hello'}})
    fireEvent.change(screen.getByRole('textbox',{name:'Dialpad user ID'}),{target:{value:'42'}})
    fireEvent.click(screen.getByRole('checkbox'))
    const {act}=await import('@testing-library/react')
    act(()=>useRecordStore.getState().setAll([{...record,data:{...record.data,phone:'+12025550999'}}]))
    expect((screen.getByRole('button',{name:'Open in Genius for review'}) as HTMLButtonElement).disabled).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })
})

it('actual drawer history displays only server receipts, distinguishes accepted and unknown, clears on denial',async()=>{
  const {act}=await import('@testing-library/react')
  const {ApiFailure}=await import('#/lib/api')
  api.mockImplementation(()=>Promise.resolve({items:[{id:'receipt1',toolkit:'dialpad',tool:action().tool,state:'accepted',createdAt:'2026-01-01T00:00:00Z'},{id:'receipt2',toolkit:'aircall',tool:'AIRCALL_START_OUTBOUND_CALL',state:'unknown',createdAt:'2026-01-01T00:00:00Z'}]}))
  useUiStore.getState().showRecord(module.id,record.id)
  render(<RecordDrawer/>)
  fireEvent.click(screen.getByRole('tab',{name:/History/}))
  await screen.findByText(/Provider accepted/)
  expect(screen.getByText(/Outcome unknown/)).toBeTruthy()
  expect(api.mock.calls[0][1].body).toEqual({op:'record.providerActivity',workspaceId:WS,moduleId:module.id,recordId:record.id})
  api.mockRejectedValue(new ApiFailure(403,'forbidden','Denied'))
  fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
  await screen.findByText(/Provider activity unavailable/)
  expect(screen.queryByText(/Provider accepted/)).toBeNull()
  expect(useActivityStore.getState().activities).toHaveLength(0)
  act(()=>useUiStore.getState().closeRecord())
})
it('only exposes enrichment/verification for exact readable record fields, and sends a review request not a CRM write',async()=>{
  const qualityModule={...module,fields:[...module.fields,field('work_email','email'),field('company_website','website')]}
  const qualityRecord={...record,data:{...record.data,work_email:'fixture@example.com',company_website:'https://example.com'}}
  useModuleStore.getState().setAll([qualityModule]);useRecordStore.getState().setAll([qualityRecord])
  const options=recordProviderCandidates(qualityModule,qualityRecord,activeRecordActor())
  expect(options.some(a=>a.tool==='ZEROBOUNCE_VALIDATE_EMAIL')).toBe(true)
  expect(options.some(a=>a.tool==='APOLLO_ORGANIZATION_ENRICHMENT')).toBe(true)
  expect(options.some(a=>a.tool==='CRUNCHBASE_GET_ENTITY')).toBe(false)
  const hidden={...qualityModule,fields:qualityModule.fields.map(f=>f.type==='email'?{...f,sensitive:true}:f)}
  expect(recordProviderCandidates(hidden,qualityRecord,activeRecordActor()).some(a=>a.tool==='ZEROBOUNCE_VALIDATE_EMAIL')).toBe(false)
  api.mockImplementation((_url,o)=>Promise.resolve(o.body.op==='list'?{configured:true,enabled:['zerobounce'],accounts:[{server:'cp_z',slug:'zerobounce',status:'ACTIVE'}]}:{tools:[{name:'ZEROBOUNCE_VALIDATE_EMAIL',read:false,status:'approval'}]}))
  render(<RowActions module={qualityModule} record={qualityRecord}/>)
  fireEvent.click(screen.getByRole('button',{name:'Record actions'}))
  fireEvent.click(screen.getByRole('button',{name:'Connected app actions'}))
  fireEvent.click(await screen.findByRole('menuitem',{name:'Verify email via ZeroBounce'},{timeout:15000}))
  const d=useCrmDialogs.getState().stack.at(-1)?.dialog
  expect(d?.type).toBe('providerAction')
  if(d?.type!=='providerAction')throw Error('Expected lookup dialog')
  cleanup()
  render(<RecordProviderDialog scope={d.scope} action={d.action} onClose={()=>{}}/>)
  expect((screen.getByRole('textbox',{name:'Lookup fields'}) as HTMLTextAreaElement).value).toContain('fixture@example.com')
  expect((screen.getByRole('button',{name:'Open in Genius for review'}) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(screen.getByRole('button',{name:'Open in Genius for review'}))
  await waitFor(()=>expect(send).toHaveBeenCalledTimes(1))
  expect(send.mock.calls[0][1]).toContain('ZEROBOUNCE_VALIDATE_EMAIL')
  expect(send.mock.calls[0][1]).toContain('do not update CRM records')
  expect(api.mock.calls.every(([,o])=>['list','test'].includes(o.body.op))).toBe(true)
  expect(useActivityStore.getState().activities).toHaveLength(0)
},20000)
