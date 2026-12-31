import { useEffect, useState } from 'react'
import { BadgeCheck, CircleHelp, CircleX, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react'
import { Popover } from '#/components/ui/Popover'
import { QuietLoading } from '#/components/ui/misc'
import { Button } from '#/components/ui/Button'
import { errorMessage } from '#/lib/api'
import { PROVIDER_LABEL, PROVIDERS, fetchVerificationSettings, updateVerificationSettings, verifyField, refreshVerification, refreshWorkspaceVerification, isVerified, type VerificationProvider, type VerificationSettings } from '#/lib/verification/client'
import type { FieldVerification } from '#/lib/verification/useVerification'

export function verificationLabel(state: Pick<FieldVerification,'item'|'loading'|'error'|'kind'>): string {
  if (state.loading) return 'Checking verification status'
  if (state.error) return 'Verification status unavailable'
  const item = state.item
  if (!item || item.status === 'unchecked') return 'Not yet verified'
  if (isVerified(item)) return `Verified by ${PROVIDER_LABEL[item.provider]}`
  switch (item.status) {
    case 'verified': return item.kind === 'email' && item.provider === 'zedue' ? 'Email domain valid; mailbox unconfirmed' : 'Verification inconclusive'
    case 'domain_valid': return 'Email domain valid; mailbox unconfirmed'
    case 'pending': return 'Verification pending'
    case 'invalid': return 'Invalid value'
    case 'unreachable': return 'Website unreachable'
    case 'mismatch': return 'Company information does not match'
    case 'error': return 'Verification failed'
    default: return 'Verification inconclusive'
  }
}

const neutral = 'text-muted-2 hover:text-fg'
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation()

/** The compact inline badge is a real keyboard-accessible button, separate from the inline field editor. */
export function VerificationBadge({ verification }: { verification: FieldVerification | undefined }) {
  if (!verification) return null
  const label = verificationLabel(verification)
  const verified = isVerified(verification.item)
  const Icon = verification.loading || verification.item?.status === 'pending' ? Loader2
    : verified ? BadgeCheck
    : verification.item?.status === 'invalid' || verification.item?.status === 'unreachable' || verification.item?.status === 'mismatch' ? CircleX
    : verification.error || verification.item?.status === 'error' ? ShieldAlert
    : verification.item?.status === 'domain_valid' ? ShieldCheck : CircleHelp
  return (
    <Popover width={300} sheet label="Record verification" trigger={({open,toggle,ref}) =>
      <button type="button" ref={ref} aria-label={`${label}. Verification options`} aria-expanded={open} title={label}
        className={`relative inline-flex size-5 shrink-0 items-center justify-center rounded focus-visible:outline-2 focus-visible:outline-primary ${verified ? 'text-[#2563EB] dark:text-[#60A5FA]' : neutral}`}
        onClick={e => { stop(e); toggle() }} onDoubleClick={stop} onPointerDown={stop} onKeyDown={stop}>
        <Icon size={15} aria-hidden className={Icon === Loader2 ? 'motion-safe:animate-spin' : undefined} />
      </button>
    }>
      {() => <VerificationMenu key={JSON.stringify([verification.target.workspaceId, verification.target.recordId, verification.target.fieldId, verification.value])} verification={verification} />}
    </Popover>
  )
}

function VerificationMenu({verification}: {verification: FieldVerification}) {
  const {kind, value, target, userId, item} = verification
  const [settings, setSettings] = useState<VerificationSettings>()
  const [provider, setProvider] = useState<VerificationProvider>('zedue')
  const [automatic, setAutomatic] = useState(false)
  const [busy, setBusy] = useState(false)
  const [fetching, setFetching] = useState(true)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let live = true
    setFetching(true)
    setError(undefined)
    void fetchVerificationSettings(target.workspaceId).then(data => {
      if (!live) return
      setSettings(data)
      const current = data.settings.find(s => s.kind === kind)
      setProvider(current?.provider ?? 'zedue')
      setAutomatic(current?.reconfirmRequired ? false : current?.automatic ?? true)
    }).catch(e => live && setError(errorMessage(e))).finally(() => live && setFetching(false))
    return () => {live = false}
  }, [target.workspaceId, kind, version])
  const current = settings?.settings.find(s => s.kind === kind)
  const options = PROVIDERS[kind].filter(p => p === 'zedue' || settings?.providers.some(entry => entry.kind === kind && entry.provider === p && entry.connected))
  const connected = options.includes(provider)
  const external = provider !== 'zedue'
  const canManage = settings?.canManageSettings === true
  const canVerify = verification.canVerify && settings?.canVerify === true
  const reconfirm = connected && provider === current?.provider && current?.reconfirmRequired === true
  const dirty = reconfirm || provider !== (current?.provider ?? 'zedue') || automatic !== (current?.automatic ?? true)
  const save = async (run: boolean) => {
    if (busy || fetching || !connected || (dirty && !canManage) || (run && !canVerify)) return
    setBusy(true); setError(undefined); setNotice(undefined)
    try {
      if (dirty) {
        setSettings(await updateVerificationSettings(target.workspaceId,kind,provider,automatic))
        refreshWorkspaceVerification(userId,target.workspaceId)
      }
      if (run) {
        await verifyField(target, provider)
        refreshVerification(userId, target)
        setNotice('Verification requested. The status will update when the result is ready.')
      } else setNotice('Verification preference saved.')
    } catch (e) { setError(errorMessage(e)); verification.refresh() }
    finally { setBusy(false) }
  }

  return <div className="space-y-3 p-3 text-[13px]" onClick={stop} onDoubleClick={stop} onPointerDown={stop} onKeyDown={stop}>
    <header>
      <h3 className="font-semibold">Verify {kind === 'company' ? 'company' : kind}</h3>
      <p className="mt-0.5 break-all text-xs text-muted">{value}</p>
    </header>
    {verification.loading ? (!fetching && <QuietLoading label="Loading verification status" shape="line"/>) : <div className="rounded-lg border border-line bg-subtle/60 p-2.5" role="status">
      <p className={isVerified(item) ? 'font-medium text-[#2563EB] dark:text-[#60A5FA]' : 'font-medium text-fg'}>{verificationLabel(verification)}</p>
      {item?.detail && <p className="mt-1 break-words text-xs leading-relaxed text-muted">{item.detail}</p>}
      {item?.canonicalName && <p className="mt-1 break-words text-xs text-muted">Provider name: {item.canonicalName}</p>}
      {item?.checkedAt && Number.isFinite(Date.parse(item.checkedAt)) && <p className="mt-1 text-[11px] text-muted">Checked {new Date(item.checkedAt).toLocaleString()}</p>}
      {verification.error && <button type="button" className="mt-1 text-xs text-link hover:underline" onClick={verification.refresh}>Retry status</button>}
    </div>}
    {fetching ? <QuietLoading label="Loading verification providers" shape="rows"/> : settings && <>
      <label className="block space-y-1">
        <span className="text-xs font-medium text-muted">Verify by</span>
        <select className="h-9 w-full rounded-lg border border-line bg-surface px-2 text-fg focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60" aria-label="Verify by" value={provider} disabled={busy || !canManage} onChange={e => {setProvider(e.target.value as VerificationProvider);setAutomatic(e.target.value === 'zedue');setNotice(undefined)}}>
          {options.map(p => <option key={p} value={p}>{PROVIDER_LABEL[p]}{p === 'zedue' ? ' (default)' : ''}</option>)}
          {!connected && <option value={provider}>{PROVIDER_LABEL[provider]} (disconnected)</option>}
        </select>
      </label>
      {!connected && <p role="alert" className="text-xs text-danger">This provider is disconnected. Choose another provider or reconnect it in Apps.</p>}
      {PROVIDERS[kind].some(p => !options.includes(p)) && <p className="text-xs text-muted">Other providers are available after connecting them in Apps.</p>}
      {provider === 'zedue' && <p className="text-xs leading-relaxed text-muted">{kind === 'email' ? 'Checks address format and public mail-domain records. This does not confirm mailbox delivery.' : kind === 'company' ? 'A company name alone cannot establish an organization’s identity. Connect LinkedIn for an exact organization match.' : 'Checks whether the public website responds. A reachable website does not prove company ownership.'}</p>}
      {reconfirm && <p role="alert" className="text-xs text-muted">Your connected account changed. Confirm this provider again before verification; automatic checks are off until you choose to enable them.</p>}
      {provider==='linkedin' && kind==='company' && <p className="text-xs text-muted">Enter the company name here and its numeric company page ID or URL in the LinkedIn field on the record.</p>}
      {external && <div className="space-y-2 rounded-lg border border-line p-2.5">
        <p className="text-xs leading-relaxed text-muted">The selected record value is sent to {PROVIDER_LABEL[provider]}. Checks may use your provider credits. Daily external limit: {settings.dailyPaidLimit ?? 25}.</p>
        <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" className="mt-0.5 accent-[#2563EB]" checked={automatic} disabled={busy || !canManage || !connected} onChange={e => {setAutomatic(e.target.checked);setNotice(undefined)}} />
          <span>Automatically verify new or changed {kind} values with {PROVIDER_LABEL[provider]}</span>
        </label>
      </div>}
      {!canVerify && <p className="text-xs text-muted">Your current access does not allow verification of this field.</p>}
      {!canManage && <p className="text-xs text-muted">You cannot change provider preferences.</p>}
      <div className="flex flex-wrap gap-2">
        {dirty && <Button size="xs" disabled={!canManage || !connected || busy} onClick={() => void save(false)}>Save preference</Button>}
        <Button variant="primary" size="xs" disabled={!connected || !canVerify || busy || dirty && !canManage || item?.status === 'pending'} onClick={() => void save(true)}>
          {busy ? 'Working…' : item?.status === 'pending' ? 'Pending' : external ? 'Verify with provider' : 'Verify now'}
        </Button>
      </div>
      {external && dirty && <p className="text-[11px] leading-relaxed text-muted">Verifying also saves the selected provider preference.</p>}
    </>}
    {error && <div role="alert" className="space-y-1 text-xs text-danger"><p>{error}</p>{!settings && <button type="button" className="text-link hover:underline" onClick={() => setVersion(n => n + 1)}>Retry loading providers</button>}</div>}
    {notice && <p role="status" className="text-xs text-muted">{notice}</p>}
  </div>
}
