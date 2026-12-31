// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router'
import { IntegrationsPage } from '#/pages/IntegrationsPage'
import { apps } from '#/genius/integrations'
import { useAuthStore } from '#/genius/auth/authStore'
import { resetWorld } from './helpers'

const api = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async importOriginal => ({ ...(await importOriginal<typeof import('#/lib/api')>()), api }))
const account = {slug:'hubspot', status:'ACTIVE', server:'account_abc123'}
const info = () => ({configured:true, enabled:apps.map(a=>a.slug), accounts:[account], availability:Object.fromEntries(apps.map(a=>[a.slug,'ready'])), returned:null})
let reply = info()

async function renderPage(url: string) {
  const root = createRootRoute({ component: Outlet })
  const integration = createRoute({ getParentRoute:()=>root, path:'/integrations', component:IntegrationsPage })
  const support = createRoute({getParentRoute:()=>root,path:'/support',component:()=> <h1>Support</h1>})
  const router = createRouter({routeTree:root.addChildren([integration,support]),history:createMemoryHistory({initialEntries:[url]})})
  await router.load()
  render(<RouterProvider router={router}/>)
  return router
}
beforeEach(()=>{
  resetWorld()
  useAuthStore.setState({status:'signedIn'})
  reply=info()
  api.mockReset()
  api.mockImplementation(async (path:string, opts?:{body?:{op:string}})=>{
    if(path==='/api/integrations/genius'){
      if(opts?.body?.op==='list')return reply
      if(opts?.body?.op==='inventory')return {tools:[{name:'HUBSPOT_LIST_CONTACTS',read:true},{name:'HUBSPOT_CREATE_CONTACT',read:false}]}
      if(opts?.body?.op==='connect')throw Error('test intercepts authorization before external navigation')
    }
    if(path==='/api/integrations/connectors')return {definitions:[],states:[]}
    return {events:[]}
  })
})
afterEach(()=>cleanup())

describe('real integration page directory navigation',()=>{
  it('shows 24 initially, expands incrementally, and searches the entire catalog beyond the first page',async()=>{
    await renderPage('/integrations?tab=genius')
    await screen.findByText(`Showing 24 of ${apps.length} apps`)
    expect(screen.getAllByText('View details →')).toHaveLength(24)
    const late=apps[apps.length-1]
    expect(screen.queryByRole('heading',{name:late.name})).toBeNull()
    fireEvent.click(screen.getByRole('button',{name:'Load more apps'}))
    expect(screen.getAllByText('View details →')).toHaveLength(48)
    fireEvent.change(screen.getByRole('textbox',{name:'Search apps'}),{target:{value:late.slug}})
    expect(await screen.findByRole('heading',{name:late.name})).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox',{name:'Search apps'}),{target:{value:''}})
    expect(screen.getAllByText('View details →')).toHaveLength(24)
    expect(api.mock.calls.every(c=>c[1]?.body?.op==='list')).toBe(true)
  })
  it('opens a link-addressable standalone app detail and navigates back/forward',async()=>{
    const router=await renderPage('/integrations?tab=genius')
    const heading=await screen.findByRole('heading',{name:'Gmail'})
    fireEvent.click(heading.closest('a')!)
    await screen.findByRole('heading',{name:'Gmail',level:1})
    expect(router.state.location.search).toMatchObject({tab:'genius',app:'gmail'})
    expect(screen.getByRole('link',{name:'Composio'}).getAttribute('href')).toBe('https://composio.dev/toolkits')
    expect(screen.getByRole('button',{name:'Connect'})).toBeTruthy()
    expect(screen.queryByRole('textbox',{name:'Search apps'})).toBeNull()
    expect(api.mock.calls.every(c=>c[1]?.body?.op==='list')).toBe(true)
    await act(async()=>{router.history.back()})
    expect(await screen.findByRole('textbox',{name:'Search apps'})).toBeTruthy()
    await act(async()=>{router.history.forward()})
    expect(await screen.findByRole('heading',{name:'Gmail',level:1})).toBeTruthy()
  })
  it('displays actual test-discovered permissions on a direct connected detail URL',async()=>{
    await renderPage('/integrations?tab=genius&app=hubspot')
    fireEvent.click(await screen.findByRole('button',{name:'Test tools'}))
    expect(await screen.findByText('HUBSPOT_LIST_CONTACTS · Read')).toBeTruthy()
    expect(screen.getByText('HUBSPOT_CREATE_CONTACT · Needs approval')).toBeTruthy()
    expect(screen.getByText('Approval-based actions')).toBeTruthy()
    expect(screen.getByText(/Inventory check only. No external action was executed/)).toBeTruthy()
    fireEvent.change(screen.getByRole('combobox',{name:'Tool access'}),{target:{value:'approval'}})
    expect(screen.queryByText('HUBSPOT_LIST_CONTACTS · Read')).toBeNull()
    expect(screen.getByText('HUBSPOT_CREATE_CONTACT · Needs approval')).toBeTruthy()
    expect(api.mock.calls.every(c=>!['call','execute'].includes(c[1]?.body?.op))).toBe(true)
    expect(screen.queryByRole('button',{name:'Connect'})).toBeNull()
  })
  it('blocks unavailable connectors and reads full catalog even when disabled',async()=>{
    reply={...reply,enabled:[]}
    await renderPage('/integrations?tab=genius&app=gmail')
    await screen.findByText('Disabled by administrator')
    expect((screen.getByRole('button',{name:'Connect'}) as HTMLButtonElement).disabled).toBe(true)
    expect(api.mock.calls.every(c=>c[1]?.body?.op==='list')).toBe(true)
  })
  it('connect invokes existing auth endpoint only on click after readiness',async()=>{
    await renderPage('/integrations?tab=genius&app=gmail')
    await screen.findByText('Not connected')
    fireEvent.click(screen.getByRole('button',{name:'Connect'}))
    await waitFor(()=>expect(api.mock.calls.some(c=>c[0]==='/api/integrations/genius'&&c[1]?.body?.op==='connect'&&c[1].body.slug==='gmail')).toBe(true))
  })
  it('opens 21RISK by its exact toolkit slug and shows official API-key docs',async()=>{
    const router=await renderPage('/integrations?tab=genius&app=_21risk')
    expect(await screen.findByRole('heading',{name:'21RISK',level:1})).toBeTruthy()
    expect(screen.getByRole('link',{name:'Toolkit documentation'}).getAttribute('href')).toBe('https://docs.composio.dev/toolkits/_21risk')
    expect(screen.getByText(/API key authorization through Composio/)).toBeTruthy()
    expect(router.state.location.search).toMatchObject({app:'_21risk'})
    await screen.findByText('Not connected');fireEvent.click(screen.getByRole('button',{name:'Connect'}))
    await waitFor(()=>expect(api.mock.calls.some(c=>c[1]?.body?.op==='connect'&&c[1].body.slug==='_21risk')).toBe(true))
  })
  it('DocuSign remains one candidate with provider-managed OAuth unavailable',async()=>{
    reply={...reply,availability:{...reply.availability,docusign:'needs_setup'}}
    await renderPage('/integrations?tab=genius&app=docusign')
    expect(await screen.findByRole('heading',{name:'DocuSign',level:1})).toBeTruthy()
    expect(screen.getByText(/Composio-managed OAuth is not available/)).toBeTruthy()
    await screen.findByText('Setup required')
    expect((screen.getByRole('button',{name:'Connect'}) as HTMLButtonElement).disabled).toBe(true)
  })
  it('native Apps uses a distinct URL, honest upcoming status and link to Genius Gmail',async()=>{
    await renderPage('/integrations?tab=connectors&app=gmail')
    expect(await screen.findByRole('heading',{name:'Gmail',level:1})).toBeTruthy()
    expect(screen.getByText('Coming soon')).toBeTruthy()
    expect(screen.getByRole('link',{name:'Gmail for Genius'}).getAttribute('href')).toContain('tab=genius')
  })
})
