import { useCallback, useEffect, useRef, useState } from 'react'
import { Modal } from '#/components/ui/Modal'
import { Button } from '#/components/ui/Button'
import { Field, Input, NumberInput, Select } from '#/components/ui/controls'
import { Notice, Segmented, Spinner, QuietLoading } from '#/components/ui/misc'
import { SetupRequired } from '#/components/ui/SetupRequired'
import { api, errorMessage } from '#/lib/api'
import { uid } from '#/utils/id'
import { confirmDialog, toast } from '#/utils/toast'
import type { PaymentLinkStatus, Ref } from '../../types'
import { balanceDue, formatMoney } from '../../billing/math'
import { deletePaymentLink, savePaymentLink, useInvoiceStore, usePaymentLinkStore, usePaymentStore } from '../../billing/store'
import { syncLinks } from '../../relations/store'
import { currentWs, useWsCollection } from '../../persist'
import { useAuthStore } from '#/genius/auth/authStore'
import { useRefsOf } from '../hooks'
import { LinksField } from '../LinksField'
import { CURRENCIES } from './LineItemsEditor'
import { StatusBadge } from './StatusBadge'
import { useProviderStatus } from './useProviderStatus'
import { connectedLinkProviders, linkArguments, mcpLinkTools, type McpLinkProvider } from './paymentLinkProviders'
import { useReadQuery, readWithDeadline } from '#/lib/useReadQuery'
import { turnCapability } from '#/genius/service/turnClient'
import { parseApproval } from '#/genius/service/approvals'
import { canonicalJson } from '#/genius/service/sha256'
import { pushApprovals, useStudioStore } from '#/stores/studioStore'
import { useStudioLayout } from '#/stores/studioLayoutStore'
import { useWsId } from '#/hooks/useData'
import { useRecordStore } from '#/stores/recordStore'
import { recordEmailRecipient } from '../../actions/direct'

/** Create a payment link through Whop (when the server has the keys) or save a link from any provider; payments are tracked against it. */
export function PaymentLinkEditor({ paymentLinkId, invoiceId: initialInvoice, links: initialLinks, onClose }: { paymentLinkId?: string; invoiceId?: string; links: Ref[]; onClose: () => void }) {
  const existing = usePaymentLinkStore((s) => s.items.find((p) => p.id === paymentLinkId))
  const invoices = useWsCollection(useInvoiceStore)
  const payments = useWsCollection(usePaymentStore)
  const savedLinks = useRefsOf(paymentLinkId ? { kind: 'paymentLink', id: paymentLinkId } : null, 'record')
  const inv0 = invoices.find((i) => i.id === (existing?.invoiceId ?? initialInvoice))
  const [invoiceId, setInvoiceId] = useState(existing?.invoiceId ?? initialInvoice ?? '')
  const [title, setTitle] = useState(existing?.title ?? (inv0 ? `Invoice ${inv0.number}` : ''))
  const [amount, setAmount] = useState<number | ''>(existing?.amount ?? (inv0 ? balanceDue(inv0, payments) : ''))
  const [currency, setCurrency] = useState(existing?.currency ?? inv0?.currency ?? 'USD')
  type Mode='whop'|'manual'|McpLinkProvider
  const [mode, setMode] = useState<Mode>(existing?.provider ?? 'manual')
  const [paymentCustomer,setPaymentCustomer]=useState(()=>{const refs=initialLinks.filter(l=>l.kind==='record');const record=refs.length===1?useRecordStore.getState().records.find(r=>r.workspaceId===currentWs()&&r.id===refs[0].id):undefined;return record?recordEmailRecipient({workspaceId:record.workspaceId,moduleId:record.moduleId,recordId:record.id})??'':''})
  const [reference]=useState(()=>uid('plink').slice(0,40))
  const auth=useAuthStore(s=>s.status),account=useAuthStore(s=>s.userId),ws=useWsId()
  const readLinks=useCallback((signal:AbortSignal)=>connectedLinkProviders(ws,signal),[ws])
  const mcpProviders=useReadQuery(JSON.stringify([account,ws]),readLinks,!existing&&auth==='signedIn'&&!!account&&!!ws)
  const mcpReady:Partial<Record<McpLinkProvider,string>>=!mcpProviders.loading&&!mcpProviders.error?mcpProviders.data??{}:{}
  const mcpMode=mode==='stripe'||mode==='razorpay'
  const [url, setUrl] = useState(existing?.url ?? '')
  const [links, setLinks] = useState<Ref[]>(initialLinks)
  const [busy, setBusy] = useState(false)
  const creating = useRef(false)
  const initialWorkspace = useRef(currentWs())
  const initialAccount = useRef(useAuthStore.getState().userId)
  const sameScope = () => currentWs() === initialWorkspace.current && useAuthStore.getState().userId === initialAccount.current
  const provider = useProviderStatus()
  useEffect(() => { if (paymentLinkId) setLinks(savedLinks) }, [paymentLinkId, savedLinks.length]) // eslint-disable-line react-hooks/exhaustive-deps

  const pickInvoice = (id: string) => {
    setInvoiceId(id)
    const inv = invoices.find((i) => i.id === id)
    if (inv) {
      setAmount(balanceDue(inv, payments))
      setCurrency(inv.currency)
      if (!title) setTitle(`Invoice ${inv.number}`)
    }
  }
  const whopMissing = provider.state === 'ready' ? provider.status.links.missing : provider.state === 'setup' ? provider.missing : []
  const whopReady = provider.state === 'ready' && whopMissing.length === 0
  const providerOptions:{id:Mode;label:string;icon?:string}[]=[{id:'manual',label:'Paste a link',icon:'Link'},...(whopReady?[{id:'whop' as const,label:'Whop (native)',icon:'Zap'}]:[]),...(mcpReady.stripe?[{id:'stripe' as const,label:'Stripe'}]:[]),...(mcpReady.razorpay?[{id:'razorpay' as const,label:'Razorpay'}]:[])]
  const mcpValid=mcpMode&&!!mcpReady[mode]&&!!linkArguments(mode,amount,currency,title,paymentCustomer,reference)
  const modeAvailable=providerOptions.some(o=>o.id===mode)
  // Provider availability is live-discovered; stale choices cannot submit.
  const prepareMcp=async(slug:McpLinkProvider)=>{
    const args=linkArguments(slug,amount,currency,title,paymentCustomer,reference)
    if(!args||!mcpReady[slug]||creating.current||!sameScope())return
    const pending=()=>{const s=useStudioStore.getState().sessions[ws];return !!s&&(s.running||s.discussOnly||s.asking?.length||s.openQuestion||s.config?.status==='draft'||s.recordDraft?.status==='draft'||s.bulkDraft?.status==='draft'||s.operatePlan?.status==='draft'||s.chat.some(c=>c.kind==='approval'&&['waiting','running'].includes(c.state)||c.kind==='serverRun'&&['awaiting_approval','applying'].includes(c.lifecycle)))}
    if(pending())return void toast.warning('Finish the current Genius task or approval, and disable Discuss Only.')
    creating.current=true;setBusy(true)
    try{
      const fresh=await readWithDeadline(signal=>connectedLinkProviders(ws,signal))
      const server=fresh[slug];if(!server||!sameScope()||pending())throw Error('Connection or workspace changed. Nothing was created.')
      const request={server,tool:mcpLinkTools[slug],arguments:args,discussOnly:false}
      const out=await turnCapability<{approval?:unknown}>('integration',ws,'mcp.call',request)
      const approval=parseApproval(out.approval)
      if(!approval||approval.capability!=='mcp.call'||canonicalJson(approval.args)!==canonicalJson(request)||!sameScope()||pending())throw Error('Exact signed approval unavailable. Nothing was created.')
      useStudioStore.getState().push(ws,{id:uid('chat'),kind:'user',text:'Prepare a '+slug+' payment link for '+title.trim()+' • '+amount+' '+currency})
      if(!pushApprovals(ws,[approval]))throw Error('Could not display approval.')
      useStudioLayout.getState().setLauncher('open')
      onClose()
    }catch(e){toast.error('Payment link not prepared',errorMessage(e));creating.current=false;setBusy(false)}
  }


  const create = async () => {
    if (creating.current) return
    if (!sameScope()) return void toast.warning('Workspace or account changed', 'Reopen this payment link editor in the original workspace.')
    if (!title.trim()) return void toast.warning('Give the link a title')
    if (!(typeof amount === 'number' && amount > 0)) return void toast.warning('Enter an amount above zero')
    if (existing) {
      creating.current = true
      savePaymentLink({ ...existing, title: title.trim(), url: url.trim() || existing.url })
      syncLinks({ kind: 'paymentLink', id: existing.id }, links)
      toast.success('Payment link saved')
      return onClose()
    }
    if(!modeAvailable)return void toast.warning('Choose an available payment provider.')
    if(mcpMode)return void prepareMcp(mode)
    const id = uid('pl')
    let finalUrl = url.trim()
    let providerRef: string | undefined
    if (mode === 'whop') {
      creating.current = true
      setBusy(true)
      try {
        const out = await api<{ url: string; providerRef?: string }>('/api/crm-payments', { body: { action: 'create_link', linkRef: id, title: title.trim(), amount, currency, redirectUrl: typeof window !== 'undefined' ? window.location.origin : undefined } })
        if (typeof out.url !== 'string' || !/^https?:\/\//i.test(out.url)) throw new Error('The provider did not return a payment URL.')
        finalUrl = out.url
        providerRef = out.providerRef
      } catch (e) {
        creating.current = false
        setBusy(false)
        return void toast.error('Payment link not created', errorMessage(e))
      }
    } else if (!/^https?:\/\//i.test(finalUrl)) return void toast.warning('Paste the full payment URL (https://…)')
    creating.current = true
    setBusy(true)
    if (!sameScope()) {
      toast.warning('Payment link was not saved to this record', 'The workspace or account changed. Check the original provider account before creating another link.')
      setBusy(false)
      onClose()
      return
    }
    savePaymentLink({ id, title: title.trim(), amount, currency, url: finalUrl, provider: mode, providerRef, invoiceId: invoiceId || undefined, status: 'active' }, links)
    try { await navigator.clipboard.writeText(finalUrl) } catch { /* clipboard not available */ }
    toast.success('Payment link ready', 'The URL was copied to your clipboard.')
    onClose()
  }

  return (
    <Modal open onClose={() => { if (!busy) onClose() }} title={existing ? existing.title : 'New payment link'} description="Share the link with the customer; every payment against it is tracked here and updates the invoice."
      footer={
        <>
          {existing && <Button variant="ghost" icon="Trash2" className="mr-auto" onClick={async () => { if (await confirmDialog({ title: 'Delete this payment link?', message: 'Payments already recorded are kept.', confirmLabel: 'Delete', danger: true })) { deletePaymentLink(existing.id); onClose() } }}>Delete</Button>}
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" disabled={busy || (!existing && (!modeAvailable || (mode === 'whop' && !whopReady) || (mcpMode && !mcpValid)))} onClick={() => void create()}>{busy ? <Spinner size={14} /> : null}{existing ? 'Save' : mode === 'whop' ? 'Create with Whop' : mcpMode?'Review in Genius':'Save link'}</Button>
        </>
      }>
      <div className="space-y-3.5">
        {existing && (
          <div className="space-y-2">
            <div className="flex items-center gap-2"><StatusBadge status={existing.status} /><span className="text-[13px] text-muted">{existing.provider === 'whop' ? 'Created with Whop' : 'External link'}</span></div>
            <div className="flex gap-2">
              <Input readOnly value={existing.url} aria-label="Payment URL" />
              <Button icon="Copy" onClick={() => void navigator.clipboard.writeText(existing.url).then(() => toast.success('Copied'))}>Copy</Button>
              <Button icon="ExternalLink" onClick={() => window.open(existing.url, '_blank', 'noopener,noreferrer')}>Open</Button>
            </div>
            <Field label="Status" className="max-w-xs">
              <Select value={existing.status} onChange={(e) => usePaymentLinkStore.getState().update(existing.id, { status: e.target.value as PaymentLinkStatus })}>
                {(['active', 'paid', 'expired', 'disabled'] as const).map((s) => <option key={s} value={s}>{s[0]!.toUpperCase() + s.slice(1)}</option>)}
              </Select>
            </Field>
          </div>
        )}
        <Field label="Title" required><Input data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Deposit for project Atlas" /></Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Amount" required><NumberInput value={amount} min={0} disabled={!!existing} onChange={setAmount} /></Field>
          <Field label="Currency"><Select value={currency} disabled={!!existing} onChange={(e) => setCurrency(e.target.value)} searchable>{CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
          <Field label="For invoice">
            <Select value={invoiceId} disabled={!!existing} onChange={(e) => pickInvoice(e.target.value)} searchable>
              <option value="">No invoice</option>
              {invoices.filter((i) => !i.voided).map((i) => <option key={i.id} value={i.id}>{i.number} · {formatMoney(balanceDue(i, payments), i.currency)} due</option>)}
            </Select>
          </Field>
        </div>
        {!existing && (
          <>
            <Segmented value={mode} onChange={setMode} options={providerOptions} />
            {(provider.state==='loading'||mcpProviders.loading)&&<QuietLoading label="Loading payment providers" shape="line"/>}
            {mcpProviders.error&&<p role="alert" className="text-xs text-muted">Could not verify connected payment providers. <button type="button" className="text-primary" onClick={()=>void mcpProviders.reload()}>Retry</button></p>}
            {!modeAvailable&&provider.state!=='loading'&&!mcpProviders.loading&&<Notice tone="warning">The selected provider is no longer available. Choose an available method.</Notice>}
            {mcpMode&&<Notice tone="info">Genius will show an exact approval. No payment is charged or link sent. {mode==='stripe'?'Stripe creates a shareable link, not a recipient-bound invoice. Use USD, EUR, GBP, CAD, AUD or INR.':'Razorpay creates a link in INR for the reviewed customer; notifications and reminders are disabled.'} Once accepted, copy the returned link here using Paste a link to track it in CRM.</Notice>}
            {mode==='razorpay'&&<Field label="Exact customer email" required><Input aria-label="Exact customer email" value={paymentCustomer} onChange={e=>setPaymentCustomer(e.target.value)} /></Field>}
            {!whopReady&&provider.state!=='loading'&&mode==='manual'&&<p className="text-xs text-muted">Native Whop link creation is unavailable until its server connection is ready.</p>}
            {mode === 'whop' && (
              provider.state === 'loading' ? null
              : provider.state === 'signedOut' ? <Notice tone="info">Sign in to create Whop payment links, or paste a link from any provider.</Notice>
              : provider.state === 'error' ? <Notice tone="danger">{provider.message}</Notice>
              : whopMissing.length ? <SetupRequired missing={whopMissing}>Whop payment links need the server's Whop API key and company id. You can still paste a link from any provider.</SetupRequired>
              : <Notice tone="success">Whop is connected. Payments made through the link are recorded automatically{provider.state === 'ready' && provider.status.webhook.missing.length ? ' once the CRM payment webhook is set up' : ''}.</Notice>
            )}
            {mode === 'manual' && <Field label="Payment URL" required hint="Stripe, PayPal, Whop or any other checkout link. Record its payments with “Record payment”."><Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" /></Field>}
          </>
        )}
        <LinksField value={links} onChange={setLinks} />
      </div>
    </Modal>
  )
}
