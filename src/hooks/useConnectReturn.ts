import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useRouterState } from '@tanstack/react-router'
import type { ID } from '#/types'
import { cancelResume, knownConnectionApp, refreshConnectionStatus, resumeAfterConnect } from '#/genius/service/connectApp'
import { useChatStatus } from '#/stores/chatStatusStore'
import { useAuthStore } from '#/genius/auth/authStore'

const TOKEN = /^[A-Za-z0-9_-]{43}$/
export type ConnectReturnState = { kind: 'pending'; app: string; busy: boolean } | null
type Target = { workspaceId: ID; threadId?: string; user: string; key: string } & ({ kind:'legacy'; token:string } | { kind:'status'; slug:string })

/**
 * OAuth is a connection-state transition only. Even for an old callback with a
 * saved request, this hook never dispatches to Genius or creates chat messages.
 * Refresh the same signed-in workspace's verified account list, then remove
 * the transient callback marker. The original cards render the result in place.
 */
export function useConnectReturn(ws: ID) {
  const navigate=useNavigate()
  const search=useRouterState({select:s=>s.location.search as {w?:string;chat?:string;resume?:string;connection?:string}})
  const shownThread=useChatStatus(s=>s.threads[ws]?.id)
  const user=useAuthStore(s=>s.status==='signedIn'?s.userId:undefined)
  const [state,setState]=useState<ConnectReturnState>(null)
  const active=useRef<Target|null>(null)
  const inFlight=useRef<string|null>(null)
  const done=useRef<string|null>(null)
  const generation=useRef(0)
  const attempts=useRef(0)
  const latest=useRef({ws,shownThread,user,search})
  latest.current={ws,shownThread,user,search}
  const matches=(t:Target)=>{
    const v=latest.current
    return v.user===t.user && v.ws===t.workspaceId && v.search.w===t.workspaceId &&
      (!t.threadId || (v.shownThread===t.threadId && v.search.chat===t.threadId)) &&
      (t.kind==='legacy'?v.search.resume===t.token:v.search.connection===t.slug)
  }
  const clearAddress=useCallback((t:Target)=>{
    if(!matches(t))return
    const threadId=t.threadId??latest.current.shownThread
    void navigate({to:'/genius',search:{w:t.workspaceId,...(threadId?{chat:threadId}:{})},replace:true})
  },[navigate])

  const check=useCallback(async()=>{
    const t=active.current
    if(!t||!matches(t)||inFlight.current===t.key||done.current===t.key)return
    const mine=generation.current
    const current=()=>mine===generation.current && active.current?.key===t.key && matches(t)
    inFlight.current=t.key
    attempts.current++
    const app=t.kind==='status'?knownConnectionApp(t.slug)?.name??t.slug:'the app'
    setState(previous=>previous?{...previous,busy:true}:null)
    const finish=()=>{
      if(!current())return
      done.current=t.key
      active.current=null
      setState(null)
      clearAddress(t)
    }
    try {
      if(t.kind==='legacy'){
        // Legacy deployed versions may have issued a single-use token. Only
        // consume its status; the request returned by the old endpoint is ignored.
        const result=await resumeAfterConnect(t.workspaceId,t.token,false)
        if(!current())return
        if(result.status==='pending'){
          setState({kind:'pending',app:knownConnectionApp(result.provider)?.name??result.provider,busy:false})
          return
        }
        if(result.status==='resumed' && result.threadId===t.threadId)await refreshConnectionStatus(t.workspaceId,t.user)
        finish()
        return
      }
      const status=await refreshConnectionStatus(t.workspaceId,t.user)
      if(!current())return
      if(status.phase==='verified' && status.active.has(t.slug))finish()
      else setState({kind:'pending',app,busy:false})
    } catch {
      if(current())setState({kind:'pending',app,busy:false})
    } finally {
      if(inFlight.current===t.key)inFlight.current=null
    }
  },[clearAddress])

  useEffect(()=>{
    let target:Target|null=null
    if(user && search.w===ws){
      if(TOKEN.test(search.resume??'')&&search.chat){
        target={kind:'legacy',workspaceId:ws,threadId:search.chat,user,token:search.resume!,key:JSON.stringify([user,ws,search.chat,'legacy',search.resume])}
      } else if(search.connection && knownConnectionApp(search.connection)){
        target={kind:'status',workspaceId:ws,threadId:search.chat,user,slug:search.connection,key:JSON.stringify([user,ws,search.chat,'status',search.connection])}
      }
    }
    if(!target){
      if(active.current){generation.current++;active.current=null;setState(null)}
      // The same app may legitimately connect again after a disconnect and a
      // new navigation back to this address.
      done.current=null
      return
    }
    if(done.current===target.key)return
    if(active.current?.key!==target.key){
      generation.current++
      active.current=target
      attempts.current=0
      setState(null)
    }
    if(matches(target)&&attempts.current===0)void check()
  },[ws,user,shownThread,search.w,search.chat,search.resume,search.connection,check])

  // Composio's status can lag a successful redirect briefly. At most TWO quiet
  // status retries for a new callback. No model calls, new cards or OAuth links.
  // Afterwards a user can explicitly check again or close the pending notice.
  useEffect(()=>{
    if(!state||state.busy||active.current?.kind!=='status'||attempts.current>=3)return
    const timer=setTimeout(()=>void check(),attempts.current===1?1800:3500)
    return ()=>clearTimeout(timer)
  },[state,check])

  const cancel=useCallback(async()=>{
    const t=active.current
    generation.current++
    active.current=null
    setState(null)
    if(!t)return
    done.current=t.key
    clearAddress(t)
    if(t.kind==='legacy')await cancelResume(t.workspaceId,t.token).catch(()=>undefined)
  },[clearAddress])
  return {state:active.current&&matches(active.current)?state:null,resume:check,cancel}
}
