import {useEffect,useMemo,useRef,useState} from 'react'
import {useAuthStore} from '#/genius/auth/authStore'
import {useInitialCrmLoad} from '#/hooks/useInitialCrmLoad'
import {useSyncStore} from '#/crm/sync/engine'
import {canonicalJson,sha256Hex} from './sha256'

/** Browser memory only. No persisted summaries, raw facts or contact data. Scope
 * includes the authenticated account, workspace, local actor/permission identity,
 * object and a hash of its exact currently readable facts. */
export const SUMMARY_DEBOUNCE_MS=700
export const SUMMARY_TTL_MS=8*60*60_000
const RATE_WINDOW=5*60_000,ERROR_BACKOFF=30_000,RETRY_MS=2500,MAX_ACTIVE=2,MAX_CACHE=80,MAX_QUEUE=24,MAX_PER_TARGET=4
type Value={text:string;at:string}
type Status={kind:'waiting'}|{kind:'loading'}|{kind:'ready';value:Value}|{kind:'error';message:string}
type Job={key:string;target:string;account:string;load:()=>Promise<string>;listeners:Set<(s:Status)=>void>;timer?:ReturnType<typeof setTimeout>;attempts:number;pendingChecks:number;state:Status;at:number;active:false|true}
const jobs=new Map<string,Job>()
const dispatches=new Map<string,number[]>()
let active=0
const queue:Job[]=[]
const placeholder:Status={kind:'waiting'}
class SummaryFailure extends Error{constructor(readonly retryable:boolean,readonly pending=false){super('Genius could not generate this summary.')}}
export function summaryFailure(retryable=false,pending=false){return new SummaryFailure(retryable,pending)}
export const retryableSummaryFailure=(r:{retryable?:boolean;code?:string;message?:string})=>!!r.retryable&&(r.code==='rate_limited'||/could not reach the server/i.test(r.message??''))
function publish(j:Job,state:Status){if(jobs.get(j.key)!==j)return;j.state=state;j.at=Date.now();for(const f of j.listeners)f(state)}
function prune(){
 for(const [key,j] of jobs)if(!j.active&&!j.listeners.size&&!j.timer&&Date.now()-j.at>SUMMARY_TTL_MS)jobs.delete(key)
 for(const [target,attempts]of dispatches)if(!attempts.some(t=>Date.now()-t<RATE_WINDOW))dispatches.delete(target)
 while(jobs.size>MAX_CACHE){const oldest=[...jobs.values()].find(j=>!j.active&&!j.listeners.size&&!j.timer);if(!oldest)break;jobs.delete(oldest.key)}
}
function drain(){while(active<MAX_ACTIVE&&queue.length){const j=queue.shift()!;if(jobs.get(j.key)!==j||!j.listeners.size||j.active)continue;void start(j)}}
async function start(j:Job){
 if(!j.listeners.size||jobs.get(j.key)!==j||useAuthStore.getState().status!=='signedIn'||useAuthStore.getState().userId!==j.account)return
 const now=Date.now(),recent=(dispatches.get(j.target)??[]).filter(x=>now-x<RATE_WINDOW)
 if(recent.length>=MAX_PER_TARGET){publish(j,{kind:'error',message:'Summary paused while data changes.'});schedule(j,Math.max(SUMMARY_DEBOUNCE_MS,recent[0]+RATE_WINDOW-now+50));return}
 recent.push(now);dispatches.set(j.target,recent)
 j.active=true;active++;j.attempts++;publish(j,{kind:'loading'})
 let retry=false
 try{
  const text=(await j.load()).trim()
  if(!text)throw summaryFailure()
  if(jobs.get(j.key)===j&&useAuthStore.getState().userId===j.account)publish(j,{kind:'ready',value:{text,at:new Date().toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'})}})
 }catch(e){
  if(jobs.get(j.key)===j){
   if(e instanceof SummaryFailure&&e.pending){
    // An active server lease does not call the model. Poll it a few times without
    // counting a second generation; stop on unmount, data changes or exhaustion.
    j.attempts--;j.pendingChecks++;const used=dispatches.get(j.target);const at=used?.lastIndexOf(now)??-1;if(at>=0)used?.splice(at,1)
    retry=j.pendingChecks<8&&!!j.listeners.size
   }else retry=e instanceof SummaryFailure&&e.retryable&&j.attempts<2&&!!j.listeners.size
   if(!retry)publish(j,{kind:'error',message:'Summary unavailable right now.'})
  }
 }finally{
  j.active=false;active=Math.max(0,active-1)
  if(retry&&jobs.get(j.key)===j)schedule(j,RETRY_MS)
  else j.load=async()=>''
  prune();drain()
 }
}
function schedule(j:Job,delay=SUMMARY_DEBOUNCE_MS){
 if(j.active||j.timer||!j.listeners.size)return
 j.timer=setTimeout(()=>{
  j.timer=undefined
  if(jobs.get(j.key)!==j||!j.listeners.size)return
  if(active<MAX_ACTIVE){void start(j);return}
  if(queue.length>=MAX_QUEUE){publish(j,{kind:'error',message:'Genius is busy. Summary paused; your data is unchanged.'});return}
  if(!queue.includes(j))queue.push(j)
 },delay)
}
function release(j:Job,listener:(s:Status)=>void){
 j.listeners.delete(listener)
 if(j.listeners.size)return
 // StrictMode's cleanup/remount is synchronous: keep the pending identity,
 // but cancel any not-yet-sent work immediately when nobody can see it.
 if(j.timer){clearTimeout(j.timer);j.timer=undefined}
 const i=queue.indexOf(j);if(i>=0)queue.splice(i,1)
 if(!j.active&&j.state.kind!=='ready'&&j.state.kind!=='error')jobs.delete(j.key)
 if(!j.active)j.load=async()=>''
}
export function clearAutomaticSummaryCache(){
 for(const j of jobs.values())if(j.timer)clearTimeout(j.timer)
 jobs.clear();dispatches.clear();queue.splice(0)
}
// An auth transition invalidates the entire memory cache, including stale callbacks.
useAuthStore.subscribe((s,p)=>{if(s.userId!==p.userId||s.status!==p.status)clearAutomaticSummaryCache()})
export function useAutomaticSummary(input:{workspaceId:string;scope:unknown;facts:unknown;ready:boolean;load:(account:string,fingerprint:string)=>Promise<string>}){
 const account=useAuthStore(s=>s.status==='signedIn'?s.userId:undefined)
 const initial=useInitialCrmLoad()
 const detached=useSyncStore(s=>s.detached.includes(input.workspaceId))
 const ready=!!account&&!!input.workspaceId&&input.ready&&!initial&&!detached
 const target=useMemo(()=>sha256Hex(canonicalJson([account,input.workspaceId,input.scope])),[account,input.workspaceId,input.scope])
 const key=useMemo(()=>sha256Hex(canonicalJson([target,input.facts])),[target,input.facts])
 const latest=useRef(input.load);latest.current=input.load
 const [state,setState]=useState<{key:string;status:Status}>({key:'',status:placeholder})
 useEffect(()=>{
  if(!ready||!account)return
  prune()
  let j=jobs.get(key)
  if(j&&!j.active&&Date.now()-j.at>SUMMARY_TTL_MS){jobs.delete(key);j=undefined}
  if(!j){j={key,target,account,load:()=>latest.current(account,key),listeners:new Set(),attempts:0,pendingChecks:0,state:placeholder,at:Date.now(),active:false};jobs.set(key,j)}
  // Freeze exact render facts for this job; never use a later workspace's loader.
  if(!j.active)j.load=()=>input.load(account,key)
  if(j.state.kind==='error'&&Date.now()-j.at>=ERROR_BACKOFF){j.state=placeholder;j.attempts=0;j.pendingChecks=0}
  const listener=(status:Status)=>setState({key,status})
  j.listeners.add(listener);listener(j.state)
  if(j.state.kind==='waiting')schedule(j)
  const online=()=>{if(j?.state.kind==='error'&&Date.now()-j.at>=ERROR_BACKOFF){j.attempts=0;j.pendingChecks=0;j.load=()=>input.load(account,key);publish(j,placeholder);schedule(j)}}
  if(typeof window!=='undefined')window.addEventListener('online',online)
  return()=>{if(typeof window!=='undefined')window.removeEventListener('online',online);release(j!,listener)}
 },[ready,account,key,target])
 const status=ready&&state.key===key?state.status:placeholder
 return {ready,busy:!!account&&!!input.workspaceId&&input.ready&&!detached&&(initial||status.kind==='waiting'||status.kind==='loading'),current:status.kind==='ready'?status.value:null,error:status.kind==='error'?status.message:null}
}
