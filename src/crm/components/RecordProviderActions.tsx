import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { BrandLogo } from '#/components/integrations/BrandLogo'
import { QuietLoading } from '#/components/ui/misc'
import { Button } from '#/components/ui/Button'
import { Modal } from '#/components/ui/Modal'
import { Field, Input, Textarea } from '#/components/ui/controls'
import { useAuthStore } from '#/genius/auth/authStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { useStudioStore, sendToStudio, pushApprovals } from '#/stores/studioStore'
import { useStudioLayout } from '#/stores/studioLayoutStore'
import { useReadQuery, readWithDeadline } from '#/lib/useReadQuery'
import { useRecordStore } from '#/stores/recordStore'
import { useModuleStore } from '#/stores/moduleStore'
import { useCurrentUser, usePerms } from '#/hooks/useData'
import { openCrmDialog } from '../actions/dialogs'
import { activeRecordActor, scopeOf, scopedRecord, type RecordActionScope } from '../actions/direct'
import { discoverRecordProviders, providerAllowed, providerRecipient, providerActionLabel, providerName, recordProviderCandidates, recordProviderPrompt, validMeetingId, senderFields, providerArguments, type ProviderAction } from '../actions/provider'
import type { ActionContext } from '#/lib/actions'
import { turnCapability } from '#/genius/service/turnClient'
import { canonicalJson } from '#/genius/service/sha256'
import { parseApproval } from '#/genius/service/approvals'
import { uid } from '#/utils/id'
import { errorMessage } from '#/lib/api'

export function RecordProviderActions({context,close,query}:{context:ActionContext;close:()=>void;query:string}){
  const [open,setOpen]=useState(false)
  const {module,record}=context
  const auth=useAuthStore(s=>s.status)
  const account=useAuthStore(s=>s.userId)
  const ws=useWorkspaceStore(s=>s.currentId)
  const user=useCurrentUser()
  const {role}=usePerms()
  const actor={userId:user?.id??'',role}
  const candidates=module&&record?recordProviderCandidates(module,record,actor):[]
  const key=candidates.map(a=>a.tool).join(',')
  const read=useCallback((signal:AbortSignal)=>discoverRecordProviders(ws??'',candidates,signal),[ws,key])
  const enabled=!!(module&&record&&module.workspaceId===ws&&auth==='signedIn'&&account&&candidates.length)
  const result=useReadQuery(JSON.stringify([ws,account,actor.userId,role?.id,module?.id,record?.id,key]),read,enabled&&open)
  if(!enabled)return null
  const q=query.trim().toLowerCase()
  const items=result.data?.actions.filter(a=>!q||providerActionLabel(a).toLowerCase().includes(q))??[]
  return <section aria-label="Connected app actions" className="border-t border-line py-1">
    <button type="button" data-action-row="" aria-expanded={open} onClick={()=>setOpen(!open)} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-subtle">
      <span className="flex-1">Connected app actions</span><ChevronDown className={open?'rotate-180':''} size={14}/>
    </button>
    {open&&<div className="px-2.5 pb-1" aria-busy={result.loading}>
      {result.loading?<QuietLoading label="Loading connected apps" shape="rows" className="px-1 py-2"/>:result.error?<p role="alert" className="py-2 text-xs text-muted">Could not check apps. <button onClick={()=>void result.reload()} className="text-primary">Retry</button></p>:<>
      {items.map(a=><button key={a.tool} type="button" role="menuitem" data-action-row="" className="flex w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left text-[13px] hover:bg-subtle" onClick={()=>{if(module&&record){close();openCrmDialog({type:'providerAction',scope:scopeOf(module,record),action:a})}}}><BrandLogo brand={a.slug} size={22}/><span>{providerActionLabel(a)}</span></button>)}
      {!items.length&&<p className="py-2 text-xs text-muted">No compatible connected app action for this record. For phone providers, use a readable number including its country code.</p>}
      {!!result.data?.failed&&<p className="text-xs text-muted">Some checks failed. <button className="text-primary" onClick={()=>void result.reload()}>Retry</button></p>}
      </>}
    </div>}
  </section>
}
function chatReady(ws:string,write:boolean){
  const s=useStudioStore.getState().sessions[ws]
  return !s || (!s.running&&!s.asking?.length&&!s.openQuestion&&!s.building&&!s.configuring&&!(write&&s.discussOnly)&&s.config?.status!=='draft'&&s.recordDraft?.status!=='draft'&&s.bulkDraft?.status!=='draft'&&s.operatePlan?.status!=='draft'&&!s.chat.some(c=>c.kind==='approval'&&['waiting','running'].includes(c.state)||c.kind==='serverRun'&&['awaiting_approval','applying'].includes(c.lifecycle)))
}
export function RecordProviderDialog({scope,action,onClose}:{scope:RecordActionScope;action:ProviderAction;onClose:()=>void}){
  const auth=useAuthStore(s=>s.status)
  const account=useAuthStore(s=>s.userId)
  const ws=useWorkspaceStore(s=>s.currentId)
  const initialAccount=useRef(account)
  const initialActor=useRef(activeRecordActor().userId)
  useRecordStore(s=>s.records)
  useModuleStore(s=>s.modules)
  useCurrentUser();usePerms()
  const [recipient]=useState(()=>{const c=scopedRecord(scope);return c?providerRecipient(action,c.module,c.record,activeRecordActor()):undefined})
  const [content,setContent]=useState('')
  const [sender,setSender]=useState<Record<string,string>>({})
  const [consent,setConsent]=useState(false)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const locked=useRef(false)
  const mounted=useRef(true)
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
  const notes=action.kind==='notes'
  const lookup=action.kind==='lookup'
  const validScope=()=>{
    const a=useAuthStore.getState(),c=scopedRecord(scope),actor=activeRecordActor()
    return a.status==='signedIn'&&!!a.userId&&a.userId===initialAccount.current&&actor.userId===initialActor.current&&useWorkspaceStore.getState().currentId===scope.workspaceId&&!!c&&providerAllowed(c.module,c.record,actor,!notes)&&(notes||!!recipient&&recipient===providerRecipient(action,c.module,c.record,actor))
  }
  const valid=(auth==='signedIn'&&account===initialAccount.current&&ws===scope.workspaceId&&validScope()&&(notes?validMeetingId(content,action.slug):lookup?consent&&!!recipient:consent&&!!recipient&&!!providerArguments(action,recipient,content,sender)))
  const prepare=async()=>{
    if(locked.current||!validScope()||!valid)return
    if(!chatReady(scope.workspaceId,!notes)){setError('Finish the current Genius request or pending approval first. For communications, switch off Discuss Only.');return}
    locked.current=true;setBusy(true);setError('')
    try{
      const d=await readWithDeadline(signal=>discoverRecordProviders(scope.workspaceId,[action],signal))
      if(!mounted.current)return
      if(!d.actions.some(a=>a.tool===action.tool)||!validScope()||!chatReady(scope.workspaceId,!notes))throw Error('The record, connection or Genius mode changed. Nothing was sent. Reopen this action.')
      const prompt=recordProviderPrompt(scope,action,recipient,content)
      if(notes||lookup){
        useStudioLayout.getState().setLauncher('open')
        onClose()
        void sendToStudio(scope.workspaceId,prompt,{selections:[]})
        return
      }
      const args=providerArguments(action,recipient!,content,sender)
      const server=d.servers[action.slug]
      if(!args||!server)throw Error('The provider action is no longer available.')
      const request={server,tool:action.tool,arguments:args,recordBinding:{moduleId:scope.moduleId,recordId:scope.recordId,recipient:recipient!},discussOnly:false}
      // This capability has no confirmation token, so it can only issue an
      // exact signed preview. No model, guessed sender, or provider write.
      const result=await turnCapability<{approval?:unknown}>('integration',scope.workspaceId,'mcp.call',request)
      const approval=parseApproval(result.approval)
      if(!mounted.current)return
      if(!approval||approval.capability!=='mcp.call'||canonicalJson(approval.args)!==canonicalJson(request)||!validScope()||!chatReady(scope.workspaceId,true))throw Error('Could not prepare the exact provider approval. Nothing was sent.')
      useStudioStore.getState().push(scope.workspaceId,{id:uid('chat'),kind:'user',text:providerActionLabel(action)+' · Record '+scope.recordId+' · '+recipient})
      if(!pushApprovals(scope.workspaceId,[approval]))throw Error('The approval could not be displayed. Nothing was sent.')
      useStudioLayout.getState().setLauncher('open')
      onClose()
    }catch(e){setError(errorMessage(e));setBusy(false);locked.current=false}
  }
  return <Modal open onClose={()=>{if(!busy){mounted.current=false;onClose()}}} title={providerActionLabel(action)} description={notes?'Review notes for a specific existing meeting.':lookup?'Review a single record lookup with your connected provider. No CRM fields will be overwritten.':'Prepare a request for review in Genius. Nothing is sent or dialed here.'} footer={<><Button onClick={()=>{mounted.current=false;onClose()}} disabled={busy}>Cancel</Button><Button variant="primary" disabled={!valid||busy} onClick={()=>void prepare()}>{busy?'Verifying connection…':'Open in Genius for review'}</Button></>}>
    <div className="space-y-4">
      <div className="flex items-center gap-3"><BrandLogo brand={action.slug}/><div className="text-sm font-medium">{providerName(action.slug)}</div></div>
      {!notes&&<Field label={lookup?'Exact readable lookup fields':'Record recipient'}>{lookup?<Textarea aria-label="Lookup fields" value={recipient??''} readOnly rows={3}/>:<Input aria-label="Record recipient" value={recipient??''} readOnly />}</Field>}
      {notes?<Field label="Exact provider meeting / recording ID" hint="Enter the ID of the meeting you want to review for this record."><Input aria-label="Provider meeting ID" value={content} onChange={e=>setContent(e.target.value)} maxLength={160}/></Field>:!lookup&&action.kind!=='call'&&<Field label="Message"><Textarea aria-label="Message" value={content} onChange={e=>setContent(e.target.value)} maxLength={1000} rows={4}/></Field>}
      {!notes&&!lookup&&senderFields(action).map(f=><Field key={f.key} label={f.label} hint={f.optional?'Optional explicit provider ID':'Use an authorized sender or account from the connected provider.'}><Input aria-label={f.label} value={sender[f.key]??''} onChange={e=>setSender(x=>({...x,[f.key]:e.target.value}))} maxLength={120}/></Field>)}
      {!notes&&<label className="flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/><span>{lookup?'I authorize the listed record fields to be used in this provider lookup. I understand the provider may charge credits.':'I have permission to contact this recipient. For business messaging, the provider’s consent and reply-window rules are satisfied.'}</span></label>}
      <p className="text-xs text-muted">{notes?'No transcript is imported or attached automatically.':lookup?'Genius will show any required approval and return lookup suggestions only. Review match quality before explicitly authorizing any separate CRM change.':'Genius shows the exact signed approval before execution. Server-recorded dispatch activity appears on the record after an approved attempt. Provider acceptance does not confirm delivery or a completed call.'}</p>
      {!validScope()&&<p role="alert" className="text-sm text-danger">Record access, recipient or account changed. Reopen this action.</p>}
      {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
    </div>
  </Modal>
}
