import { useEffect, useState } from 'react'
import { turnCapability } from '#/genius/service/turnClient'
import { Button } from '#/components/ui/Button'
import { confirmDialog } from '#/utils/toast'
type Status={ok:boolean;enabled:boolean;grants:{id:string;status:string;expires_at:string;portal_id:string}[];states:{grant_id:string;last_ok_ms:number|null;next_at:string;error_code:string|null}[];reports:{grant_id:string;report:{deals:number;key:string;byStep:Record<string,Record<string,number>>}}[]}
export function SalesRulePanel({ws}:{ws:string}){
 const [data,setData]=useState<Status|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[open,setOpen]=useState(false)
 useEffect(()=>{setData(null);setError('');setOpen(false)},[ws])
 const refresh=async()=>{setBusy(true);setError('');try{const r=await turnCapability<Status>('crm',ws,'crm.salesList',{});if(!r.ok)throw new Error();setData(r)}catch{setError('Status unavailable. Check server setup or permissions.')}finally{setBusy(false)}}
 const stop=async(id:string,status:'paused'|'revoked')=>{
  if(!await confirmDialog({title:status==='revoked'?'Revoke recurring approval?':'Pause recurring rule?',message:'Future actions stop. An action already submitted to an outside app may still complete.',confirmLabel:status==='revoked'?'Revoke':'Pause'}))return
  setBusy(true);try{const r=await turnCapability<{ok:boolean}>('crm',ws,'crm.salesStop',{id,status});if(!r.ok)throw new Error();await refresh()}catch{setError('Rule could not be stopped. Refresh and retry.')}finally{setBusy(false)}
 }
 return <section className="mb-5 rounded-xl border border-line p-4">
  <div className="flex items-center justify-between gap-3"><div><h2 className="font-semibold">Recurring sales rules · controlled pilot</h2><p className="text-xs text-muted">Server polling, standing approval and private reports. Separate from browser workflows.</p></div><Button size="sm" onClick={()=>{setOpen(!open);if(!open)void refresh()}}>{open?'Hide':'View status'}</Button></div>
  {open&&<div className="mt-3 space-y-3">
   <Button size="sm" disabled={busy} onClick={()=>void refresh()}>Refresh</Button>
   {error&&<p role="alert" className="text-sm text-red-600">{error}</p>}
   {data&&<><p className="text-sm">{data.enabled?'Pilot enabled for this workspace. Outbound actions require separate server configuration.':'Pilot is disabled by default.'}</p>
    {data.grants.length===0&&<p className="text-sm text-muted">No recurring rules approved.</p>}
    {data.grants.map(g=>{const s=data.states.find(x=>x.grant_id===g.id);return <div key={g.id} className="border-t border-line pt-3"><div className="flex flex-wrap items-center gap-2"><strong>{g.status}</strong><span className="text-xs text-muted">{g.portal_id} · Expires {new Date(g.expires_at).toLocaleString()}</span>{g.status==='active'&&<Button size="sm" disabled={busy} onClick={()=>void stop(g.id,'paused')}>Pause</Button>}{g.status!=='revoked'&&<Button size="sm" disabled={busy} onClick={()=>void stop(g.id,'revoked')}>Revoke</Button>}</div><p className="text-xs text-muted">{s?.last_ok_ms? 'Last successful poll '+new Date(s.last_ok_ms).toLocaleString():'No successful poll yet'}{s?.error_code?' · Blocked; check connection and data mapping':''}</p></div>})}
    {data.reports.map(r=><div key={r.grant_id+r.report.key} className="border-t border-line pt-2 text-xs"><strong>{r.report.key}</strong><p>Deals with recorded effects: {r.report.deals}</p><pre className="whitespace-pre-wrap">{JSON.stringify(r.report.byStep,null,2)}</pre></div>)}
   </>}
  </div>}
 </section>
}
