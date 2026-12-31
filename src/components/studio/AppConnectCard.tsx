import { useEffect, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { Button } from '#/components/ui/Button'
import { BrandLogo } from '#/components/integrations/BrandLogo'
import { isAppConnectAction, knownConnectionApp, startAppConnection, useAppConnectionStatus } from '#/genius/service/connectApp'
import { humanFailureText } from '#/genius/intelligence/recovery'
import { classifyFailure, errorMessage } from '#/lib/api'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { saveChatForConnection, useStudioStore } from '#/stores/studioStore'
import { useChatStatus } from '#/stores/chatStatusStore'
import { useAuthStore } from '#/genius/auth/authStore'

/** A saved card identifies the requested app, not its connection state. It is a
 * live view of the signed-in owner's account in this workspace. On OAuth return
 * the existing card settles to Connected; it does not re-submit any chat turn. */
export function AppConnectCard({ action }: { action: unknown; cardId?: string }) {
  const ws = useWorkspaceStore((s) => s.currentId)
  const discussOnly = useStudioStore((s) => ws ? !!s.sessions[ws]?.discussOnly : false)
  const running = useStudioStore(s=>ws?!!s.sessions[ws]?.running:false)
  const validAction = isAppConnectAction(action)
  const currentScope = validAction && ws === action.workspaceId
  const status = useAppConnectionStatus(currentScope ? ws! : undefined)
  const [busy,setBusy] = useState(false)
  const [message,setMessage] = useState('')
  const inFlight = useRef(false)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  if (!validAction) return null
  const app=knownConnectionApp(action.slug)!
  const valid=currentScope && !discussOnly
  const connected=currentScope && (status.phase==='verified'||status.phase==='checking') && status.active.has(app.slug)
  const connect=async()=>{
    const actor=useAuthStore.getState().userId
    const threadId=useChatStatus.getState().threads[action.workspaceId]?.id
    const allowed=()=>mounted.current && useAuthStore.getState().userId===actor && useWorkspaceStore.getState().currentId===action.workspaceId && !useStudioStore.getState().sessions[action.workspaceId]?.discussOnly && !useStudioStore.getState().sessions[action.workspaceId]?.running && useChatStatus.getState().threads[action.workspaceId]?.id===threadId
    if(inFlight.current||!allowed()||connected)return
    inFlight.current=true
    setBusy(true)
    setMessage('')
    try {
      if(!await saveChatForConnection(action.workspaceId,threadId)){
        if(allowed())setMessage('This chat could not be saved before connecting. Try again to keep your request.')
        return
      }
      if(!allowed())return
      // Return to the original chat using a fixed in-app address. Do not pass the
      // waiting prompt to OAuth, even if this card contains an older resumeMessage.
      const r=await startAppConnection(action,allowed,{...(threadId?{threadId}:{})})
      if(!allowed())return
      if(r.connected) {
        await status.refresh()
        return
      }
      setMessage(r.redirect?'':r.message)
      if(r.redirect && allowed())window.location.assign(r.redirect)
    } catch(e) {
      if(allowed())setMessage(humanFailureText(errorMessage(e),classifyFailure(e).kind))
    } finally {
      inFlight.current=false
      if(mounted.current)setBusy(false)
    }
  }
  return (
    <div className="mt-3 flex flex-col gap-3 rounded-xl border border-line bg-surface p-3" data-testid="app-connect-card">
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <BrandLogo brand={app.slug} size={36} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-fg">{app.name}</p>
          <p className="text-xs text-muted">{app.category}</p>
        </div>
        <Button variant={connected?'neutral':'primary'} size="sm" onClick={()=>void connect()} disabled={connected||!valid||busy||running||status.phase==='checking'}>
          {connected?<><Check size={14} aria-hidden/>Connected</>:busy?'Connecting…':`Connect ${app.name}`}
        </Button>
      </div>
      {!valid&&!connected&&<p className="text-xs text-muted">{discussOnly?'Switch to Full Access to connect.':'Open this workspace to connect.'}</p>}
      {!connected&&message&&<p role="status" className="text-xs text-muted">{message}</p>}
    </div>
  )
}
