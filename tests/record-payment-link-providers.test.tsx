// @vitest-environment jsdom
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import { cleanup,render,screen } from '@testing-library/react'
import { PaymentLinkEditor } from '#/crm/components/billing/PaymentLinkEditor'
import { connectedLinkProviders,linkArguments } from '#/crm/components/billing/paymentLinkProviders'
import { useAuthStore } from '#/genius/auth/authStore'
import { useStudioStore } from '#/stores/studioStore'
import { resetWorld,WS } from './helpers'
const { api }=vi.hoisted(()=>({api:vi.fn()}))
vi.mock('#/lib/api',async original=>({...await original<typeof import('#/lib/api')>(),api}))
vi.mock('#/crm/components/billing/useProviderStatus',()=>({useProviderStatus:()=>({state:'setup',missing:['WHOP_API_KEY'],reload:()=>{}})}))
const list={configured:true,enabled:['stripe','razorpay','paypal','square','whop'],accounts:[{slug:'stripe',server:'cp_s',status:'ACTIVE'},{slug:'razorpay',server:'cp_r',status:'EXPIRED'},{slug:'paypal',server:'cp_p',status:'ACTIVE'},{slug:'square',server:'cp_q',status:'ACTIVE'},{slug:'whop',server:'cp_w',status:'ACTIVE'}]}
beforeEach(()=>{resetWorld();useStudioStore.setState({sessions:{}});useAuthStore.setState({status:'signedIn',userId:'fixture-user'});api.mockReset();api.mockImplementation((_url,o)=>Promise.resolve(o.body.op==='list'?list:{tools:[{name:'STRIPE_CREATE_PAYMENT_LINK',status:'approval',read:false}]}))})
afterEach(()=>{cleanup();useAuthStore.setState({status:'loading',userId:undefined})})
describe('payment link choices',()=>{
  it('only lists active exact compatible link creators and retains manual mode when native Whop unavailable',async()=>{
    render(<PaymentLinkEditor links={[]} onClose={()=>{}}/>)
    await screen.findByRole('button',{name:'Stripe'},{timeout:15000})
    expect(screen.getByRole('button',{name:'Paste a link'})).toBeTruthy()
    expect(screen.queryByRole('button',{name:'Razorpay'})).toBeNull()
    expect(screen.queryByRole('button',{name:'PayPal'})).toBeNull()
    expect(screen.queryByRole('button',{name:'Square'})).toBeNull()
    expect(screen.queryByRole('button',{name:'Whop (native)'})).toBeNull()
    expect(api.mock.calls.map(c=>c[1].body.op)).toEqual(['list','test'])
  })
  it('uses explicit integer minor amounts, disables notification and reminder, rejects unsupported precision',()=>{
    expect(linkArguments('stripe',12.34,'USD','Fixture','','')).toEqual({line_items:[{quantity:1,price_data:{currency:'usd',unit_amount:1234,product_data:{name:'Fixture'}}}]})
    expect(linkArguments('stripe',1.123,'USD','Fixture','','')).toBeNull()
    expect(linkArguments('stripe',2,'JPY','Fixture','','')).toBeNull()
    expect(linkArguments('razorpay',12.34,'INR','Fixture','fixture@example.com','ref_123')).toMatchObject({amount:1234,notify:{sms:false,email:false},reminder_enable:false})
    expect(linkArguments('razorpay',12.34,'INR','Fixture','','ref_123')).toBeNull()
  })
  it('does not offer multiple active Stripe accounts or a discovered but restricted write',async()=>{
    api.mockResolvedValueOnce({...list,accounts:[...list.accounts,{slug:'stripe',server:'cp_x',status:'ACTIVE'}]})
    expect(await connectedLinkProviders(WS,new AbortController().signal)).toEqual({})
    api.mockResolvedValueOnce(list).mockResolvedValueOnce({tools:[{name:'STRIPE_CREATE_PAYMENT_LINK',status:'restricted',read:false}]})
    expect(await connectedLinkProviders(WS,new AbortController().signal)).toEqual({})
  })
})
