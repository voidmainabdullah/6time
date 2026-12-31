import { useCallback, useEffect } from 'react'
import { useAuthStore } from '#/genius/auth/authStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { useStudioStore, type ChatItem } from '#/stores/studioStore'
import { useModuleStore } from '#/stores/moduleStore'
import { useCurrentUser, usePerms } from '#/hooks/useData'
import { useReadQuery } from '#/lib/useReadQuery'
import { api } from '#/lib/api'
import { Button } from '#/components/ui/Button'
import { BrandLogo } from '#/components/integrations/BrandLogo'
import { providerAllowed, providerName } from '../actions/provider'
import type { CrmRecord } from '#/types'

type Receipt = {id:string;toolkit:string;tool:string;state:'dispatching'|'accepted'|'failed'|'unknown';createdAt:string;finishedAt?:string|null}
const states:Record<Receipt['state'],string>={
  accepted:'Provider accepted • delivery or call connection not confirmed',
  dispatching:'Dispatch started • outcome not confirmed',
  failed:'Provider rejected or action failed',
  unknown:'Outcome unknown • check the provider before retrying',
}
const isReceipt=(r:unknown):r is Receipt=>{
  if(!r||typeof r!=='object')return false
  const v=r as Receipt
  return typeof v.id==='string'&&typeof v.toolkit==='string'&&typeof v.tool==='string'&&Object.hasOwn(states,v.state)&&typeof v.createdAt==='string'&&Number.isFinite(Date.parse(v.createdAt))
}
function label(t:string){
  return /SMS|MESSAGE|TEXT/i.test(t)?'Message':/CALL|RING_OUT/i.test(t)?'Call':'Provider action'
}
/** Server-owned, actor-scoped dispatch receipts. No optimistic/local appends, no
 * provider-body/recipient material, and no retained rows after denial. */
export function RecordProviderActivity({record}:{record:CrmRecord}){
  const auth=useAuthStore(s=>s.status),account=useAuthStore(s=>s.userId)
  const current=useWorkspaceStore(s=>s.currentId)
  const user=useCurrentUser(),{role}=usePerms(),module=useModuleStore(s=>s.modules.find(m=>m.workspaceId===record.workspaceId&&m.id===record.moduleId))
  const enabled=!!(auth==='signedIn'&&account&&record.workspaceId===current&&module&&providerAllowed(module,record,{userId:user?.id??'',role},false))
  const signature=useStudioStore(s=>s.sessions[record.workspaceId]?.chat.filter((c):c is Extract<ChatItem,{kind:'approval'}>=>c.kind==='approval'&&c.approval.capability==='mcp.call'&&(c.approval.args.recordBinding as {moduleId?:string;recordId?:string}|undefined)?.moduleId===record.moduleId&&(c.approval.args.recordBinding as {recordId?:string}|undefined)?.recordId===record.id&&['applied','failed','running'].includes(c.state)).map(c=>c.id+':'+c.state).join(',')??'')
  const read=useCallback(async(signal:AbortSignal)=>{
    const result=await api<{items:unknown[]}>('/api/crm',{method:'POST',body:{op:'record.providerActivity',workspaceId:record.workspaceId,moduleId:record.moduleId,recordId:record.id},signal})
    if(!Array.isArray(result.items))throw Error('Invalid activity response.')
    return result.items.filter(isReceipt)
  },[record.workspaceId,record.moduleId,record.id])
  const result=useReadQuery(JSON.stringify([account,user?.id,role?.id,record.workspaceId,record.moduleId,record.id,enabled]),read,enabled)
  useEffect(()=>{if(enabled&&signature)void result.reload()},[enabled,signature,result.reload])
  useEffect(()=>{
    if(!enabled)return
    const refresh=()=>{if(document.visibilityState==='visible')void result.reload()}
    window.addEventListener('focus',refresh)
    document.addEventListener('visibilitychange',refresh)
    return()=>{window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh)}
  },[enabled,result.reload])
  if(!enabled)return null
  // Unlike ordinary list refreshes, suppress cached rows if any error occurs:
  // a permission/identity change can revoke visibility and must never leak old receipts.
  const rows=result.error?[]:result.data??[]
  return <section aria-label="Connected provider activity" aria-busy={result.loading} className="space-y-2 rounded-lg border border-line p-3">
    <div className="flex items-center justify-between gap-2"><div><h3 className="text-sm font-semibold">Connected provider activity</h3><p className="text-xs text-muted">Server-verified dispatch history for this record, latest 50.</p></div><Button size="xs" disabled={result.loading} onClick={()=>void result.reload()}>Refresh</Button></div>
    {result.loading&&!rows.length&&<p role="status" className="text-xs text-muted">Loading provider activity…</p>}
    {result.error&&<div role="alert" className="text-xs text-muted">Provider activity unavailable. <button className="text-primary" onClick={()=>void result.reload()}>Retry</button></div>}
    {!result.error&&!result.loading&&!rows.length&&<p className="text-xs text-muted">No verified provider activity yet.</p>}
    {rows.length>0&&<ol className="divide-y divide-line">{rows.map(row=><li key={row.id} className="flex items-start gap-2 py-2"><BrandLogo brand={row.toolkit} size={24}/><div className="min-w-0 flex-1"><p className="text-sm font-medium">{label(row.tool)} via {providerName(row.toolkit)}</p><p className="text-xs text-muted">{states[row.state]}</p><time dateTime={row.createdAt} className="text-xs text-muted">{new Date(row.createdAt).toLocaleString()}</time></div></li>)}</ol>}
  </section>
}
