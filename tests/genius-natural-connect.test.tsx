// @vitest-environment jsdom
import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest'
import {routeProviders} from '#/server/genius/providerRouting'
import {failure} from '#/server/genius/fastPath'
import {sendToStudio,useStudioStore,setDiscussOnly} from '#/stores/studioStore'
import {resetWorld,WS} from './helpers'
import type {Outreach} from '#/server/genius/outreach'
const unavailable={ok:false as const,code:'not_connected' as const,message:'Not connected'}
const native=(provider?:'resend')=>({emailStatus:vi.fn(async()=>provider?{ok:true as const,from:'fixture@example.org',via:provider,provider}:unavailable),meetingStatus:vi.fn(async()=>unavailable),sendEmail:vi.fn(),createMeeting:vi.fn()}) satisfies Outreach
const names=()=>useStudioStore.getState().sessions[WS].chat.flatMap(c=>c.kind==='assistant'&&c.appConnect?[c.appConnect.slug]:[])
let connected:string[]=[],setup:Record<string,string>={},calls:string[]=[],nativeProvider: 'resend'|undefined
const stream=(events:object[])=>new Response(new ReadableStream({start(c){for(const event of events)c.enqueue(new TextEncoder().encode(JSON.stringify(event)+'\n'));c.close()}}),{headers:{'content-type':'application/x-ndjson'}})
beforeEach(()=>{
 resetWorld();useStudioStore.getState().reset(WS);setDiscussOnly(WS,false)
 connected=[];setup={};calls=[];nativeProvider=undefined
 vi.stubGlobal('fetch',vi.fn(async(input,init)=>{
  const url=String(input),body=JSON.parse(String(init?.body??'{}'));calls.push(url+':'+(body.op??'turn'))
  if(url==='/api/integrations/genius')return Response.json({configured:true,enabled:['gmail','hubspot','googlecalendar','googlemeet','whatsapp','twilio','stripe','resend','outlook','aircall','zerobounce','apollo','enigma'],accounts:connected.map(slug=>({slug,status:'ACTIVE'})),availability:{gmail:'ready',hubspot:'ready',googlecalendar:'ready',googlemeet:'ready',whatsapp:'ready',twilio:'ready',stripe:'ready',resend:'ready',outlook:'ready',aircall:'ready',zerobounce:'ready',apollo:'ready',enigma:'ready',...setup}})
  if(url==='/api/genius/turn'){
   const request=body.text??body.request??body.message??body.input?.text
   try{await routeProviders(String(request),native(nativeProvider),async()=>connected);return stream([{t:'route',intent:'CHAT',ms:1},{t:'delta',text:'Fixture normal route'},{t:'done'}])}
   catch(e){return stream([{t:'route',intent:'MUTATE',ms:1},failure(e)])}
  }
  throw Error('unexpected network '+url)
 }))
})
afterEach(()=>vi.unstubAllGlobals())
describe('natural external app routing and real Studio Connect cards',()=>{
 it.each([
  ['send an email to Ali using Gmail',['gmail']],
  ['Gmail se Ali ko email bhejo',['gmail']],
  ['Gmail से Ali को email भेजो',['gmail']],
  ['show meetings in GCal',['googlecalendar']],
  ['send email using G Mail',['gmail']],
  ['send an email with Gmail and update HubSpot',['gmail','hubspot']],
  ['email Ali a follow up',['gmail']],
  ['book a meeting with Ali tomorrow at 3pm',['googlemeet']],
  ['send a WhatsApp message to Ali',['whatsapp']],
  ['send an SMS to Ali',['twilio']],
  ['create a payment link for Ali',['stripe']],
  ['Send an email to Ali then create a payment link',['gmail','stripe']],
  ['book a meeting with Ali then send an email to Ali',['googlemeet','gmail']],
  ['send an existing payment link by email',['gmail']],
  ['dial +15005550009',['aircall']],
  ['verify email deliverability for fixture@example.org',['zerobounce']],
  ['enrich business contact Ali at Example Company',['apollo']],
  ['enrich company Example Company',['apollo']],
  ['perform KYB for US company Example Inc',['enigma']],
 ])('offers exact authorization for %s',async(message,expected)=>{
  await sendToStudio(WS,message as string)
  expect(names().sort()).toEqual((expected as string[]).sort());expect(calls).not.toContain('/api/integrations/genius:connect')
 })
 it('an older Connect card retains only its own blocked request, never the latest unrelated turn',async()=>{
  const original='send an email to Ali using Gmail'
  await sendToStudio(WS,original)
  await sendToStudio(WS,'what is a dashboard?')
  const cards=useStudioStore.getState().sessions[WS].chat.flatMap(c=>c.kind==='assistant'&&c.appConnect?[c.appConnect]:[])
  expect(cards).toHaveLength(1)
  expect(cards[0]).toMatchObject({slug:'gmail',resumeMessage:original})
  expect(calls).not.toContain('/api/integrations/genius:connect')
 })
 it('explicit now resumes the original multi-app request only after connections, without a second set of cards',async()=>{
  const original='HubSpot ki new contacts ko welcome email kro via Gmail then save all sent email to /Leads . Verify all using Apollo.io'
  await sendToStudio(WS,original)
  expect(names().sort()).toEqual(['apollo','gmail','hubspot'])
  connected=['hubspot']
  await sendToStudio(WS,'now')
  expect(names().sort()).toEqual(['apollo','gmail','hubspot'])
  const before=calls.filter(c=>c==='/api/genius/turn:turn').length
  connected=['hubspot','gmail','apollo']
  // OAuth status itself never runs a chat turn; the user's explicit continuation does.
  expect(calls.filter(c=>c==='/api/genius/turn:turn')).toHaveLength(before)
  await sendToStudio(WS,'now')
  expect(names().sort()).toEqual(['apollo','gmail','hubspot'])
  expect(useStudioStore.getState().sessions[WS].chat.some(c=>c.kind==='assistant'&&c.text==='Fixture normal route')).toBe(true)
  expect(calls.filter(c=>c==='/api/genius/turn:turn')).toHaveLength(before+1)
 })
 it('connected native and MCP accounts continue normal route without connection cards',async()=>{
  nativeProvider='resend';await sendToStudio(WS,'send an email to Ali using Resend');expect(names()).toEqual([])
  connected=['gmail'];await sendToStudio(WS,'send an email to Ali using Gmail');expect(names()).toEqual([])
 })
 it('not ready, informational, unspecified ambiguous, and CRM local operations do not prompt a connection',async()=>{
  setup.gmail='needs_setup';await sendToStudio(WS,'send an email to Ali using Gmail');expect(names()).toEqual([])
  await sendToStudio(WS,'What is Gmail?');expect(names()).toEqual([])
  await sendToStudio(WS,'Do not send email using Gmail');expect(names()).toEqual([])
  await sendToStudio(WS,'If I send email via Gmail, what happens?');expect(names()).toEqual([])
  connected=['gmail','outlook'];await sendToStudio(WS,'email Ali a follow up');expect(names()).toEqual([])
  await sendToStudio(WS,'create an invoice record in my CRM');expect(names()).toEqual([])
 })
 it('checks all prerequisites before refusing any partial execution; preserves connected native preference',async()=>{
  const out=native('resend')
  await expect(routeProviders('Send an email to Ali then create a payment link',out,async()=>[])).rejects.toMatchObject({code:'not_connected',extra:{connectSlugs:['stripe']}})
  await expect(routeProviders('Send an email to Ali then create a payment link',out,async()=>['stripe'])).rejects.toMatchObject({code:'provider_ambiguous',message:expect.stringMatching(/native Resend.*Stripe.*separately/i)})
  expect(out.sendEmail).not.toHaveBeenCalled()
  await expect(routeProviders('book a meeting with Ali then send an email to Ali',native(),async()=>['gmail','googlemeet'])).rejects.toMatchObject({code:'provider_ambiguous'})
  await expect(routeProviders('send an existing payment link by email',native(),async()=>['gmail'])).resolves.toMatchObject({mcp:['gmail']})
 })
 it('uses existing compatible reviewed apps or asks when competing; never infers ordinary CRM or sensitive/bulk tasks',async()=>{
  expect(await routeProviders('dial +15005550009',native(),async()=>['dialpad'])).toMatchObject({mcp:['dialpad']})
  await expect(routeProviders('verify email deliverability for fixture@example.org',native(),async()=>['kickbox','zerobounce'])).rejects.toMatchObject({code:'provider_ambiguous'})
  expect(await routeProviders('enrich company Example Company',native(),async()=>['dropcontact','hunter'])).toMatchObject({mcp:['hunter']})
  expect(await routeProviders('enrich business contact Ali at Example Company',native(),async()=>['dropcontact'])).toMatchObject({mcp:['dropcontact']})
  for(const t of ['find contact Ali','write a document','validate email field','verify all emails in bulk','screen personal identity for Ali','verify email format','create a CRM contact']){
   expect(await routeProviders(t,native(),async()=>[]),t).toBeUndefined()
  }
  await expect(routeProviders('perform KYB for company Example Inc',native(),async()=>[])).rejects.toMatchObject({code:'provider_ambiguous'})
 })
 it('explicit native selection never substitutes same-named disconnected MCP',async()=>{
  await expect(routeProviders('send an email via native Resend',native(),async()=>[])).rejects.toMatchObject({code:'not_connected',extra:{}})
 })
})
