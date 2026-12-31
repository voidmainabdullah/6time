// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useConnectReturn } from '#/hooks/useConnectReturn'

const f=vi.hoisted(()=> ({
  search:{w:'ws1',chat:'thread1',resume:'a'.repeat(43)} as {w?:string;chat?:string;resume?:string;connection?:string},
  shown:'thread1', user:'owner1', readOnly:false, running:false,
  nav:vi.fn(), resume:vi.fn(), cancel:vi.fn(), refresh:vi.fn(), send:vi.fn(),
}))
vi.mock('@tanstack/react-router',()=>({
  useNavigate:()=>f.nav,
  useRouterState:({select}:any)=>select({location:{search:f.search}}),
}))
vi.mock('#/stores/chatStatusStore',()=>({useChatStatus:(select:any)=>select({threads:{ws1:{id:f.shown},ws2:{id:f.shown}}})}))
vi.mock('#/stores/studioStore',()=>({useStudioStore:(select:any)=>select({sessions:{ws1:{running:f.running,discussOnly:f.readOnly}}}),sendToStudio:f.send}))
vi.mock('#/genius/auth/authStore',()=>({useAuthStore:(select:any)=>select({userId:f.user,status:f.user?'signedIn':'signedOut'})}))
vi.mock('#/genius/service/connectApp',()=>({resumeAfterConnect:f.resume,cancelResume:f.cancel,knownConnectionApp:(slug:string)=>({name:slug==='gmail'?'Gmail':slug}),refreshConnectionStatus:f.refresh}))

const resumed={status:'resumed',threadId:'thread1',message:'Send the welcome email',provider:'gmail',revision:0}
const activeStatus={phase:'verified',active:new Set(['gmail'])}
beforeEach(()=>{
  f.search={w:'ws1',chat:'thread1',resume:'a'.repeat(43)}
  f.shown='thread1';f.user='owner1';f.readOnly=false;f.running=false
  f.resume.mockReset().mockResolvedValue(resumed)
  f.cancel.mockReset().mockResolvedValue({})
  f.refresh.mockReset().mockResolvedValue(activeStatus)
  f.send.mockReset()
  f.nav.mockClear()
})
describe('OAuth return in the Genius chat is status-only',()=>{
  it('consumes a legacy callback without continuing the old prompt or creating new messages',async()=>{
    const h=renderHook(()=>useConnectReturn('ws1'))
    await waitFor(()=>expect(f.nav).toHaveBeenCalledTimes(1))
    expect(f.refresh).toHaveBeenCalledWith('ws1','owner1')
    expect(f.nav).toHaveBeenCalledWith({to:'/genius',search:{w:'ws1',chat:'thread1'},replace:true})
    h.rerender();expect(f.resume).toHaveBeenCalledTimes(1);expect(f.send).not.toHaveBeenCalled()
  })
  it('uses a fresh account status read for a new callback; never auto-runs the original request',async()=>{
    f.search={w:'ws1',chat:'thread1',connection:'gmail'}
    const h=renderHook(()=>useConnectReturn('ws1'))
    await waitFor(()=>expect(f.nav).toHaveBeenCalledTimes(1))
    expect(h.result.current.state).toBeNull()
    expect(f.refresh).toHaveBeenCalledTimes(1)
    expect(f.resume).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  })
  it('waits for the actual workspace and restored chat before checking',async()=>{
    f.shown='wrong';const h=renderHook(({ws})=>useConnectReturn(ws),{initialProps:{ws:'ws2'}})
    expect(f.resume).not.toHaveBeenCalled()
    h.rerender({ws:'ws1'});expect(f.resume).not.toHaveBeenCalled()
    f.shown='thread1';h.rerender({ws:'ws1'})
    await waitFor(()=>expect(f.nav).toHaveBeenCalledTimes(1))
    expect(f.send).not.toHaveBeenCalled()
  })
  it('only verifies status, even in Read Only or while a turn is running',async()=>{
    f.search={w:'ws1',chat:'thread1',connection:'gmail'}
    f.readOnly=true;f.running=true
    renderHook(()=>useConnectReturn('ws1'))
    await waitFor(()=>expect(f.nav).toHaveBeenCalledTimes(1))
    expect(f.send).not.toHaveBeenCalled()
  })
  it('does not navigate or send after another chat is opened while the check is in flight',async()=>{
    let finish:(r:any)=>void=()=>{}
    f.resume.mockReturnValue(new Promise(r=>{finish=r}))
    const h=renderHook(()=>useConnectReturn('ws1'))
    await waitFor(()=>expect(f.resume).toHaveBeenCalledTimes(1))
    f.shown='another';f.search={w:'ws1',chat:'another'};h.rerender()
    await act(async()=>finish(resumed))
    expect(f.nav).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  })
  it('does not assume a connected account just from the new return URL; explicit recheck can settle the card',async()=>{
    f.search={w:'ws1',chat:'thread1',connection:'gmail'}
    f.refresh.mockResolvedValueOnce({phase:'verified',active:new Set(['hubspot'])})
    const h=renderHook(()=>useConnectReturn('ws1'))
    await waitFor(()=>expect(h.result.current.state).toMatchObject({kind:'pending',busy:false}))
    expect(f.nav).not.toHaveBeenCalled()
    await act(async()=>h.result.current.resume())
    await waitFor(()=>expect(f.nav).toHaveBeenCalledTimes(1))
    expect(h.result.current.state).toBeNull()
    expect(f.send).not.toHaveBeenCalled()
  })
  it('keeps a denied old OAuth return pending; a manual check settles it without resending',async()=>{
    f.resume.mockResolvedValueOnce({status:'pending',provider:'gmail',threadId:'thread1'})
    const h=renderHook(()=>useConnectReturn('ws1'))
    await waitFor(()=>expect(h.result.current.state).toMatchObject({kind:'pending',busy:false}))
    await act(async()=>h.result.current.resume())
    await waitFor(()=>expect(f.nav).toHaveBeenCalledTimes(1))
    expect(f.send).not.toHaveBeenCalled()
  })
  it('cancel during a check makes a late response unable to navigate or send',async()=>{
    let finish:(r:any)=>void=()=>{}
    f.resume.mockReturnValue(new Promise(r=>{finish=r}))
    const h=renderHook(()=>useConnectReturn('ws1'))
    await waitFor(()=>expect(f.resume).toHaveBeenCalledTimes(1))
    await act(async()=>h.result.current.cancel())
    await act(async()=>finish(resumed))
    expect(f.send).not.toHaveBeenCalled();expect(f.cancel).toHaveBeenCalledTimes(1)
    expect(f.nav).toHaveBeenCalledTimes(1)
  })
  it('an account switch invalidates a pending response; no result is applied to the new owner',async()=>{
    let finish:(r:any)=>void=()=>{}
    f.search={w:'ws1',chat:'thread1',connection:'gmail'}
    f.refresh.mockReturnValueOnce(new Promise(r=>{finish=r})).mockResolvedValue({phase:'verified',active:new Set()})
    const h=renderHook(()=>useConnectReturn('ws1'))
    await waitFor(()=>expect(f.refresh).toHaveBeenCalledTimes(1))
    f.user='owner2';h.rerender()
    await waitFor(()=>expect(f.refresh).toHaveBeenCalledWith('ws1','owner2'))
    await act(async()=>finish(activeStatus))
    expect(f.nav).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  })
})
