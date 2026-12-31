// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { InlineField } from '#/components/fields/InlineField'
import { useAuthStore } from '#/genius/auth/authStore'
import { makeCtx } from '#/utils/records'
import { field, mod, rec, putModules } from './engine-fixtures'
import { resetWorld, TENANT, WS } from './helpers'
import { itemForValue, isVerified, verifiedFavicon, verificationKind, type VerificationItem, type VerificationSettings } from '#/lib/verification/client'

const mockApi = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async original => ({...await original<typeof import('#/lib/api')>(), api: mockApi}))

const email = field('email','email', { label: 'Email' })
const site = field('website','website', { label: 'Website' })
const company = field('name','shortText', {label: 'Name'})
const module = mod('companies','Companies',[email,site,company], {titleFieldId: company.id})
const record = rec(module.id,'r1',{email:'demo@publicdomain.com',website:'https://publicdomain.com',name:'Example Corp'})
const defaultItem = (changes: Partial<VerificationItem> = {}): VerificationItem => ({
  recordId: record.id, fieldId: email.id, kind:'email', value:'demo@publicdomain.com', provider:'zedue', status:'domain_valid', detail:'Mail domain found.', ...changes,
})
const settings: VerificationSettings = {
  settings: [{kind:'email', provider:'zedue', automatic:true}],
  providers:[{kind:'email',provider:'zedue',connected:true},{kind:'email',provider:'hunter',connected:true},{kind:'email',provider:'apollo',connected:false},{kind:'email',provider:'zerobounce',connected:false}],
  canManageSettings:true,canVerify:true,dailyPaidLimit:25,
}
const setup = (items: VerificationItem[] = [defaultItem()], currentSettings: VerificationSettings = settings) => {
  mockApi.mockImplementation(async (_path, {body}) => {
    if (body.op === 'status') return {items}
    if (body.op === 'settings') return currentSettings
    if (body.op === 'updateSettings') return {...settings,settings:[{kind:body.kind,provider:body.provider,automatic:body.automatic}]}
    if (body.op === 'verify') return {item:defaultItem({provider:body.provider,status:'pending'})}
    throw Error('Unexpected call')
  })
}
const cell = (f = email, r = record) => <InlineField module={module} record={r} field={f} ctx={makeCtx([module],[r],[])} surface="table"/>
beforeEach(() => {
  resetWorld()
  putModules(module)
  useAuthStore.setState({status:'signedIn',userId:TENANT})
  mockApi.mockReset()
})
afterEach(() => {cleanup();useAuthStore.setState({status:'signedOut',userId:undefined})})
describe('record verification UI', () => {
  it('requires exact current value, never represents domain-valid email as verified', () => {
    const target = {workspaceId:WS,recordId:record.id,fieldId:email.id}
    const native = defaultItem()
    expect(isVerified(native)).toBe(false)
    expect(isVerified({...native,status:'verified'})).toBe(false)
    expect(itemForValue(native,target,'different@test.com','email')).toBeUndefined()
    expect(itemForValue(native,target,record.data.email,'email')).toEqual(native)
    expect(isVerified(defaultItem({provider:'hunter',status:'verified'}))).toBe(true)
    expect(verificationKind(company,module)).toBe('company')
    expect(verificationKind(field('name','shortText'),mod('contacts','Contacts',[]))).toBeUndefined()
  })
  it('only allows bounded verified raster icon bytes, never a direct URL or SVG', () => {
    const item = defaultItem({kind:'website',fieldId:'website',value:String(record.data.website),status:'verified'})
    const safe='data:image/png;base64,'+btoa(String.fromCharCode(137,80,78,71,13,10,26,10,0,0,0,0,0,0,0,0))
    expect(verifiedFavicon({...item,faviconUrl:safe})).toBe(safe)
    for (const faviconUrl of ['https://tracker.test/image.png','data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,PHN2Zz4=', 'data:image/png;base64,'+'A'.repeat(25_000)]) {
      expect(verifiedFavicon({...item,faviconUrl})).toBeUndefined()
    }
    expect(verifiedFavicon({...item,status:'pending',faviconUrl:safe})).toBeUndefined()
  })
  it('batches multiple mounted table cells and uses a neutral domain-valid indicator', async () => {
    setup([defaultItem(),defaultItem({recordId:'r2',value:'second@maildomain.com'})])
    render(<>{cell()}{cell(email,rec(module.id,'r2',{email:'second@maildomain.com'}))}</>)
    await waitFor(() => expect(screen.getAllByRole('button',{name:/Email domain valid; mailbox unconfirmed/})).toHaveLength(2))
    const statusCalls = mockApi.mock.calls.filter(([,opts]) => opts.body.op === 'status')
    expect(statusCalls).toHaveLength(1)
    expect(statusCalls[0][1].body.items).toEqual([{recordId:'r1',fieldId:'email'},{recordId:'r2',fieldId:'email'}])
    expect(screen.queryByRole('button',{name:/Verified by/})).toBeNull()
  })
  it('exposes connected integrations, saves paid opt-in explicitly before verification', async () => {
    setup()
    render(cell())
    fireEvent.click(await screen.findByRole('button',{name:/Email domain valid/}))
    const select = await screen.findByLabelText('Verify by')
    expect(screen.queryByRole('option',{name:'Apollo'})).toBeNull()
    expect(screen.getByRole('option',{name:'Hunter'})).toBeTruthy()
    fireEvent.change(select,{target:{value:'hunter'}})
    const auto = screen.getByRole('checkbox',{name:/Automatically verify/}) as HTMLInputElement
    expect(auto.checked).toBe(false)
    expect(screen.getByText(/Daily external limit: 25/)).toBeTruthy()
    fireEvent.click(auto)
    expect(mockApi.mock.calls.filter(([,opts]) => opts.body.op === 'verify' || opts.body.op === 'updateSettings')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button',{name:'Verify with provider'}))
    await waitFor(() => expect(mockApi.mock.calls.some(([,opts]) => opts.body.op === 'verify')).toBe(true))
    const mutationCalls = mockApi.mock.calls.filter(([,opts]) => opts.body.op === 'verify' || opts.body.op === 'updateSettings')
    expect(mutationCalls.map(([,opts]) => opts.body)).toEqual([
      {op:'updateSettings',workspaceId:WS,kind:'email',provider:'hunter',automatic:true},
      {op:'verify',workspaceId:WS,recordId:'r1',fieldId:'email',provider:'hunter'},
    ])
  })
  it('requires explicit reconfirmation after a provider account changes', async () => {
    setup([defaultItem()], {...settings,settings:[{kind:'email',provider:'hunter',automatic:true,reconfirmRequired:true}]})
    render(cell())
    fireEvent.click(await screen.findByRole('button',{name:/Email domain valid/}))
    await screen.findByLabelText('Verify by')
    expect(screen.getByText(/Your connected account changed/)).toBeTruthy()
    expect((screen.getByRole('checkbox',{name:/Automatically verify/}) as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByRole('button',{name:'Verify with provider'}))
    await waitFor(() => expect(mockApi.mock.calls.some(([,opts]) => opts.body.op === 'verify')).toBe(true))
    const calls = mockApi.mock.calls.filter(([,opts]) => ['updateSettings','verify'].includes(opts.body.op))
    expect(calls[0][1].body).toEqual({op:'updateSettings',workspaceId:WS,kind:'email',provider:'hunter',automatic:false})
  })
  it('drops a previous blue badge immediately upon value change, even before server responds', async () => {
    setup([defaultItem({provider:'hunter',status:'verified'})])
    const result = render(cell())
    expect(await screen.findByRole('button',{name:/Verified by Hunter/})).toBeTruthy()
    result.rerender(cell(email,{...record,data:{...record.data,email:'changed@maildomain.com'}}))
    expect(screen.queryByRole('button',{name:/Verified by Hunter/})).toBeNull()
    expect(await screen.findByRole('button',{name:/Not yet verified/})).toBeTruthy()
  })
  it('does not request verification of a hidden or cross-workspace field', async () => {
    setup()
    render(<>{cell({...email,permissions:{role_owner:'hidden'}})}{cell(email,{...record, workspaceId:'other'})}</>)
    expect(screen.queryByRole('button',{name:/verification options/i})).toBeNull()
    await new Promise(resolve=>setTimeout(resolve,35))
    expect(mockApi).not.toHaveBeenCalled()
  })
})
