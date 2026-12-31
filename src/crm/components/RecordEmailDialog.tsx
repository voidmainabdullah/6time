import { useRef, useState } from 'react'
import { Modal } from '#/components/ui/Modal'
import { Button } from '#/components/ui/Button'
import { Field, Input, Textarea } from '#/components/ui/controls'
import { QuietLoading, Notice, ReadError, Spinner } from '#/components/ui/misc'
import { SetupRequired } from '#/components/ui/SetupRequired'
import { missingSupabaseVars, useAuthStore } from '#/genius/auth/authStore'
import { ApiFailure, api, errorMessage } from '#/lib/api'
import { useApiData } from '#/lib/useApiData'
import { toast } from '#/utils/toast'
import { openExternal } from '../actions/channels'
import { activeRecordActor, logDirectActivity, recordEmailRecipient, type RecordActionScope } from '../actions/direct'

/** The existing CRM send service supports a plain email without document
 * attachments. Compose for the exact readable record recipient, then send
 * only when the person explicitly presses Send. */
export function RecordEmailDialog({ scope, onClose }: { scope: RecordActionScope; onClose: () => void }) {
  const auth = useAuthStore((s) => s.status)
  const authUser = useAuthStore((s) => s.userId)
  const initialUser = useRef(authUser)
  const [recipient] = useState(() => recordEmailRecipient(scope))
  const [subject, setSubject] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [uncertain, setUncertain] = useState(false)
  const locked = useRef(false)
  const setup = useApiData<{ missing: string[] }>('/api/crm-send')
  const currentRecipient = recordEmailRecipient(scope)
  const scoped = !!recipient && currentRecipient === recipient && authUser === initialUser.current
  const configured = auth === 'signedIn' && !!setup.data && setup.data.missing.length === 0 && !setup.error && !setup.loading
  const valid = scoped && !!subject.trim() && subject.trim().length <= 200 && !!text.trim() && text.length <= 20_000

  const canSubmit = () => {
    if (!recipient || recordEmailRecipient(scope) !== recipient || useAuthStore.getState().userId !== initialUser.current) {
      setError('The record, recipient or account changed. Reopen this composer.')
      return false
    }
    return true
  }

  const send = async () => {
    if (locked.current || !valid || !configured || !canSubmit()) return
    locked.current = true
    setBusy(true)
    setError(undefined)
    const actorId = activeRecordActor().userId
    const accountId = initialUser.current
    try {
      const result = await api<{ ok: true; id?: string }>('/api/crm-send', { body: { to: recipient!, subject: subject.trim(), text } })
      if (result.ok !== true) throw new Error('The email provider did not confirm acceptance.')
      // No retry or second send if the read of a receipt is incomplete. The
      // provider accepted the request; delivery remains unconfirmed.
      const receipt = typeof result.id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(result.id) ? result.id : undefined
      const current = useAuthStore.getState()
      const logged = current.status === 'signedIn' && current.userId === accountId && logDirectActivity(scope, actorId, 'email_provider_accepted', `Email accepted by provider: ${subject.trim()}. Delivery not confirmed.`, receipt)
      toast.success('Email accepted by provider', logged ? 'Activity recorded. Delivery is not confirmed.' : 'Delivery is not confirmed; the original record activity could not be linked.')
      onClose()
    } catch (e) {
      // An uncertain network outcome is not a confirmed send; do not silently
      // retry or log it as sent.
      const unknown = !(e instanceof ApiFailure) || e.status === 0 || e.code === 'network'
      setUncertain(unknown)
      setError(unknown ? `${errorMessage(e)} Sending status is uncertain. Check provider history before reopening the composer; this draft will not be resent automatically.` : errorMessage(e))
      if (!unknown) locked.current = false
      setBusy(false)
    }
  }

  const mailApp = () => {
    if (locked.current || !valid || !canSubmit()) return
    locked.current = true
    try {
      const query = new URLSearchParams({ subject: subject.trim(), body: text }).toString().replace(/\+/g, '%20')
      openExternal(`mailto:${encodeURIComponent(recipient!)}?${query}`)
      logDirectActivity(scope, activeRecordActor().userId, 'email_launch_requested', 'Requested opening the mail app with an email draft. Sending and delivery not confirmed.')
      toast.info('Mail app requested', 'Review and send there. Delivery is not confirmed.')
      onClose()
    } catch {
      locked.current = false
      setError('Could not open the mail app. No email send was confirmed.')
    }
  }

  return (
    <Modal open onClose={() => { if (!busy) onClose() }} title="Send email" description="Review the recipient, subject and message before sending. Accepted sends are recorded in this record’s activity." footer={<>
      <Button icon="Mail" onClick={mailApp} disabled={!valid || busy || uncertain} className="mr-auto">Use mail app</Button>
      <Button onClick={onClose} disabled={busy}>Cancel</Button>
      <Button variant="primary" icon="Send" onClick={() => void send()} disabled={!valid || !configured || busy || uncertain}>{busy && <Spinner size={14} />} {busy ? 'Sending…' : 'Send email'}</Button>
    </>}>
      <div className="space-y-3.5">
        {!scoped && <ReadError compact title="Recipient no longer available" message="Open the record again to choose its readable email address." />}
        {auth === 'unconfigured' ? <SetupRequired missing={missingSupabaseVars()}>Sending through Zedue needs a signed-in account. You can use your mail app instead.</SetupRequired>
          : auth === 'signedOut' ? <Notice>Sign in to send through Zedue, or use your mail app.</Notice>
          : setup.loading ? <QuietLoading label="Loading email connection" shape="line" />
          : setup.error ? <ReadError compact title="Could not check email setup" message="You can retry the setup check or use your mail app." onRetry={setup.reload} />
          : setup.data?.missing.length ? <SetupRequired missing={setup.data.missing}>An email sending provider is required for sending through Zedue. Your mail app is also available.</SetupRequired>
          : configured ? <Notice>Ready to send using the configured email provider. A provider acceptance receipt is not proof of delivery.</Notice> : null}
        {error && <div role="alert"><Notice tone="danger">{error}</Notice></div>}
        <Field label="To" required hint="The readable email on the selected record."><Input aria-label="Recipient" type="email" readOnly value={recipient ?? ''} /></Field>
        <Field label="Subject" required><Input aria-label="Email subject" data-autofocus value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} disabled={busy} placeholder="Enter a subject" /></Field>
        <Field label="Message" required><Textarea aria-label="Email message" value={text} onChange={(e) => setText(e.target.value)} rows={8} maxLength={20_000} disabled={busy} placeholder="Write your email…" /></Field>
      </div>
    </Modal>
  )
}
