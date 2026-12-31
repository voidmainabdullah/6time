// @vitest-environment jsdom
import {afterEach,beforeEach,it,expect,vi} from 'vitest'
import {act,cleanup,render,screen} from '@testing-library/react'
import {StrictMode} from 'react'
import {useAuthStore} from '#/genius/auth/authStore'
import {useSyncStore} from '#/crm/sync/engine'
import {useAutomaticSummary,clearAutomaticSummaryCache,SUMMARY_DEBOUNCE_MS,summaryFailure} from '#/genius/service/automaticSummary'
const load=vi.fn<()=>Promise<string>>()
function View({ws='w',scope='r',facts='one',ready=true}:{ws?:string;scope?:string;facts?:string;ready?:boolean}){
 const s=useAutomaticSummary({workspaceId:ws,scope,facts,ready,load})
 return <div>{s.current?.text??(s.error?'error':s.busy?'loading':'idle')}</div>
}
const advance=async(ms=SUMMARY_DEBOUNCE_MS)=>{await act(async()=>vi.advanceTimersByTimeAsync(ms))}
beforeEach(()=>{vi.useFakeTimers();useAuthStore.setState({status:'signedIn',userId:'acct1'});useSyncStore.setState({mode:'online',lastSyncedAt:Date.now(),detached:[]});clearAutomaticSummaryCache();load.mockReset();load.mockResolvedValue('generated summary')})
afterEach(()=>{cleanup();clearAutomaticSummaryCache();vi.useRealTimers()})
it('debounces facts, deduplicates StrictMode and remount, and reuses unchanged generated text',async()=>{
 const v=render(<StrictMode><View/></StrictMode>)
 expect(load).not.toHaveBeenCalled();v.rerender(<StrictMode><View facts="two"/></StrictMode>)
 await advance();expect(load).toHaveBeenCalledTimes(1);expect(screen.getByText('generated summary')).toBeTruthy()
 v.unmount();render(<View facts="two"/>);await advance();expect(load).toHaveBeenCalledTimes(1);expect(screen.getByText('generated summary')).toBeTruthy()
})
it('workspace/account/fact changes invalidate the visible summary and never reveal late old result',async()=>{
 let finish!:(s:string)=>void;load.mockReturnValueOnce(new Promise(r=>finish=r))
 const v=render(<View ws="first"/>);await advance()
 v.rerender(<View ws="second"/>);await advance();expect(screen.getByText('generated summary')).toBeTruthy()
 await act(async()=>finish('PRIVATE OLD WORKSPACE'));expect(screen.queryByText('PRIVATE OLD WORKSPACE')).toBeNull()
 act(()=>useAuthStore.setState({userId:'acct2'}));expect(screen.queryByText('generated summary')).toBeNull();await advance();expect(load).toHaveBeenCalledTimes(3)
})
it('waits for authorized stable facts and initial cloud snapshot',async()=>{
 useSyncStore.setState({mode:'connecting',lastSyncedAt:null})
 const v=render(<View ready={false}/>);await advance(5000);expect(load).not.toHaveBeenCalled()
 v.rerender(<View/>);await advance(5000);expect(load).not.toHaveBeenCalled()
 act(()=>useSyncStore.setState({mode:'online',lastSyncedAt:Date.now()}));await advance();expect(load).toHaveBeenCalledOnce()
})
it('limits concurrent requests to two, removes abandoned queued work, and retries transient failure only once',async()=>{
 let a!:(s:string)=>void,b!:(s:string)=>void
 load.mockReturnValueOnce(new Promise(r=>a=r)).mockReturnValueOnce(new Promise(r=>b=r))
 const v=render(<><View scope="a"/><View scope="b"/><View scope="c"/></>);await advance();expect(load).toHaveBeenCalledTimes(2)
 v.rerender(<><View scope="a"/><View scope="b"/></>);await act(async()=>{a('A');b('B')});expect(load).toHaveBeenCalledTimes(2)
 v.unmount();load.mockRejectedValue(summaryFailure(true));render(<View scope="new"/>);await advance();await advance(2500);await advance(10000)
 expect(load).toHaveBeenCalledTimes(4);expect(screen.getByText('error')).toBeTruthy()
})
it('waits for another browser’s server cache lease without spending generation attempts',async()=>{
 load.mockRejectedValueOnce(summaryFailure(false,true)).mockRejectedValueOnce(summaryFailure(false,true)).mockResolvedValue('cached from other tab')
 render(<View/>);await advance();expect(screen.getByText('loading')).toBeTruthy()
 await advance(2500);expect(screen.getByText('loading')).toBeTruthy()
 await advance(2500);expect(screen.getByText('cached from other tab')).toBeTruthy();expect(load).toHaveBeenCalledTimes(3)
 await advance(10000);expect(load).toHaveBeenCalledTimes(3)
})
it('coalesces a burst of fact changes in one target and automatically resumes after cooldown',async()=>{
 const v=render(<View facts="a"/>);await advance()
 for(const facts of ['b','c','d','e']){v.rerender(<View facts={facts}/>);await advance()}
 expect(load).toHaveBeenCalledTimes(4);expect(screen.getByText('error')).toBeTruthy()
 await advance(300_100);expect(load).toHaveBeenCalledTimes(5);expect(screen.getByText('generated summary')).toBeTruthy()
})
