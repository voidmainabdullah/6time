import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { errorMessage } from '#/lib/api'
import { Loadable, useApiData } from '#/lib/useApiData'
import { integrationsApi, type EmailLog, type WaTemplate } from '#/services/integrations/client'
import { usePerms } from '#/hooks/useData'
import { toast } from '#/utils/toast'
import { Button } from '#/components/ui/Button'
import { Icon } from '#/components/ui/Icon'
import { Modal } from '#/components/ui/Modal'
import { Badge, Notice, Spinner } from '#/components/ui/misc'
import { Field, Input, Select, Textarea } from '#/components/ui/controls'
import { AppLink } from '#/components/layout/AppLink'
import { AutomationPanel } from './AutomationPanel'
import { ConnectorsPanel } from './ConnectorsPanel'
import { isLive, useConnectors } from './useConnectors'

const fmt = (iso: string) => new Date(iso).toLocaleString()

function EmailLogTable() {
  const q = useApiData<{ messages: EmailLog[] }>('/api/integrations/email/messages')
  return (
    <Loadable q={q}>
      {(d) =>
        d.messages.length === 0 ? <p className="text-[13px] text-muted">No email has been sent or received yet.</p> : (
          <div className="overflow-x-auto rounded-xl border border-line">
            <table className="w-full text-[13px]">
              <thead><tr className="border-b border-line text-left text-xs text-muted"><th className="px-3 py-2 font-medium">When</th><th className="px-3 py-2 font-medium">Direction</th><th className="px-3 py-2 font-medium">From / to</th><th className="px-3 py-2 font-medium">Subject</th><th className="px-3 py-2 font-medium">Status</th></tr></thead>
              <tbody>
                {d.messages.map((m) => (
                  <tr key={m.id} className="border-b border-line last:border-0">
                    <td className="whitespace-nowrap px-3 py-2 text-muted">{fmt(m.created_at)}</td>
                    <td className="px-3 py-2">{m.direction === 'in' ? 'Received' : 'Sent'}<div className="text-xs text-muted-2">{m.source.replace(/^automation:/, 'automation · ')}</div></td>
                    <td className="px-3 py-2 text-muted">{m.direction === 'in' ? m.from_address : m.to_address}</td>
                    <td className="max-w-xs truncate px-3 py-2">{m.subject}</td>
                    <td className="px-3 py-2"><Badge color={m.status === 'sent' || m.status === 'received' ? '#34a853' : m.status === 'failed' ? '#ff5c8a' : undefined}>{m.status}</Badge>{m.error && <div className="mt-0.5 max-w-xs truncate text-xs text-danger" title={m.error}>{m.error}</div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
    </Loadable>
  )
}

export function EmailPanel() {
  const [providersOpen, setProvidersOpen] = useState(false)
  const [mailHistoryOpen, setMailHistoryOpen] = useState(false)
  const [providerRevision, setProviderRevision] = useState(0)
  const toggleProviders = () => { if (providersOpen) setProviderRevision(n => n + 1); setProvidersOpen(!providersOpen) }
  return (
    <div className="mx-auto max-w-5xl space-y-8">
      <section aria-label="Email provider settings" className="overflow-hidden rounded-xl border border-line bg-surface">
        <div className="flex flex-wrap items-center gap-3 p-4">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-line bg-subtle text-muted"><Icon name="Mail" size={19} /></span>
          <div className="min-w-0 flex-1"><h2 className="text-sm font-semibold">Email provider</h2><p className="mt-0.5 text-xs text-muted">Manage the sending service used by Zedue automation rules.</p></div>
          <Button aria-expanded={providersOpen} aria-controls="email-provider-options" onClick={toggleProviders} iconRight={<ChevronDown size={14} className={providersOpen ? 'rotate-180' : ''} />}>{providersOpen ? 'Hide providers' : 'Manage providers'}</Button>
        </div>
        <div className="border-t border-line px-4 py-3 text-xs text-muted">
          For Gmail inbox access and AI actions, <a href="/integrations?tab=genius" className="font-medium text-link hover:underline">connect Gmail in Genius MCP</a>. Native email automation rules use the sending provider configured here.
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            <button type="button" aria-expanded={providersOpen} aria-controls="email-provider-options" className="text-left font-medium text-link hover:underline" onClick={() => setProvidersOpen(true)}>Provider setup</button>
            <a href="https://developers.google.com/workspace/gmail/api/guides" target="_blank" rel="noreferrer" className="font-medium text-link hover:underline">Gmail API documentation</a>
            <a href="https://support.google.com/mail/" target="_blank" rel="noreferrer" className="font-medium text-link hover:underline">Gmail help</a>
          </div>
        </div>
        <div id="email-provider-options" hidden={!providersOpen} className="border-t border-line p-4">
          {providersOpen && <><p className="mb-4 max-w-3xl text-sm text-muted">Enable one sending provider. Its details show the private inbound URL for receiving replies via that provider’s supported webhook or inbound route.</p><ConnectorsPanel categories={['email']} /></>}
        </div>
      </section>
      <AutomationPanel key={providerRevision} channel="email" />
      <section aria-label="All email history" className="overflow-hidden rounded-xl border border-line bg-surface">
        <div className="flex flex-wrap items-center gap-3 p-4">
          <div className="min-w-0 flex-1"><h2 className="text-sm font-semibold">All email history</h2><p className="mt-0.5 text-xs text-muted">View inbound and outbound messages, not only automation sends.</p></div>
          <Button aria-expanded={mailHistoryOpen} aria-controls="email-all-history" onClick={() => setMailHistoryOpen(v => !v)} iconRight={<ChevronDown size={14} className={mailHistoryOpen ? 'rotate-180' : ''} />}>{mailHistoryOpen ? 'Hide history' : 'Show history'}</Button>
        </div>
        <div id="email-all-history" hidden={!mailHistoryOpen} className="border-t border-line p-4">{mailHistoryOpen && <EmailLogTable />}</div>
      </section>
    </div>
  )
}

function NewMetaTemplate({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [t, setT] = useState({ name: '', language: 'en_US', category: 'UTILITY' as 'MARKETING' | 'UTILITY' | 'AUTHENTICATION', body: '', examples: '' })
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      await integrationsApi.createWhatsAppTemplate({ name: t.name.trim().toLowerCase().replace(/\s+/g, '_'), language: t.language, category: t.category, body: t.body, examples: t.examples ? t.examples.split(',').map((s) => s.trim()).filter(Boolean) : undefined })
      toast.success('Template submitted', 'Meta reviews new templates, usually within minutes. Its status updates here.')
      onDone()
      onClose()
    } catch (e) {
      toast.error('Template not submitted', errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onClose} title="New WhatsApp message template" description="Submitted to Meta for approval. Approved templates can start conversations outside the 24-hour window." footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !t.name || !t.body} onClick={() => void save()}>{busy ? 'Submitting…' : 'Submit to Meta'}</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required hint="Lowercase letters, digits and underscores"><Input value={t.name} onChange={(e) => setT({ ...t, name: e.target.value })} placeholder="welcome_message" /></Field>
          <Field label="Language code"><Input value={t.language} onChange={(e) => setT({ ...t, language: e.target.value })} placeholder="en_US" /></Field>
        </div>
        <Field label="Category"><Select value={t.category} onChange={(e) => setT({ ...t, category: e.target.value as typeof t.category })} items={[{ value: 'UTILITY', label: 'Utility (confirmations, updates)' }, { value: 'MARKETING', label: 'Marketing' }, { value: 'AUTHENTICATION', label: 'Authentication' }]} /></Field>
        <Field label="Body" required hint="Use {{1}}, {{2}} … for values filled in when sending"><Textarea rows={5} value={t.body} onChange={(e) => setT({ ...t, body: e.target.value })} placeholder="Hi {{1}}, thanks for contacting {{2}}. We will reply shortly." /></Field>
        <Field label="Example values (comma separated)" hint="Meta requires an example for each {{n}}"><Input value={t.examples} onChange={(e) => setT({ ...t, examples: e.target.value })} placeholder="Jamie, Northwind" /></Field>
      </div>
    </Modal>
  )
}

export function WhatsAppPanel() {
  const c = useConnectors()
  const can = usePerms().can('accessSettings')
  const wa = c.byId('whatsapp')
  const connected = isLive(wa?.state)
  const [templates, setTemplates] = useState<WaTemplate[] | null>(null)
  const [tplError, setTplError] = useState('')
  const [nonce, setNonce] = useState(0)
  const [creating, setCreating] = useState(false)
  useEffect(() => {
    if (!connected) return
    let live = true
    setTemplates(null)
    integrationsApi.whatsappTemplates().then((r) => live && (setTemplates(r.templates), setTplError('')), (e) => live && (setTemplates([]), setTplError(errorMessage(e))))
    return () => { live = false }
  }, [connected, nonce])
  return (
    <div className="space-y-8">
      <section>
        <p className="mb-4 max-w-3xl text-[13px] text-muted">Connect your WhatsApp Business number with Meta’s official Embedded Signup: sign in with Facebook, choose or create the business account and number, and you are done. No API keys to copy. Messaging is billed by Meta to your own business account.</p>
        <ConnectorsPanel categories={['messaging']} />
        {connected && <div className="mt-3"><AppLink to="/whatsapp" className="text-[13px] font-medium text-link hover:underline">Open WhatsApp inbox →</AppLink></div>}
      </section>
      {connected && (
        <section>
          <div className="mb-3 flex items-center justify-between gap-2"><h2 className="text-[15px] font-medium">Meta message templates</h2>{can && <Button size="xs" icon="Plus" onClick={() => setCreating(true)}>New template</Button>}</div>
          {tplError && <Notice tone="danger">{tplError}</Notice>}
          {templates === null ? <Spinner size={14} /> : templates.length === 0 ? <p className="text-[13px] text-muted">No templates on this WhatsApp Business account yet.</p> : (
            <div className="overflow-x-auto rounded-xl border border-line">
              <table className="w-full text-[13px]">
                <tbody>
                  {templates.map((t) => (
                    <tr key={`${t.name}-${t.language}`} className="border-b border-line last:border-0">
                      <td className="px-3 py-2 font-medium">{t.name}</td>
                      <td className="px-3 py-2 text-muted">{t.language}</td>
                      <td className="px-3 py-2 text-muted">{t.category}</td>
                      <td className="px-3 py-2"><Badge color={t.status === 'APPROVED' ? '#34a853' : t.status === 'REJECTED' ? '#ff5c8a' : '#ffa800'}>{t.status}</Badge></td>
                      <td className="hidden max-w-md truncate px-3 py-2 text-xs text-muted md:table-cell">{t.components?.find((x) => x.type === 'BODY')?.text}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      <section>
        <AutomationPanel channel="whatsapp" waTemplates={templates ?? []} />
      </section>
      {creating && <NewMetaTemplate onClose={() => setCreating(false)} onDone={() => setNonce((n) => n + 1)} />}
    </div>
  )
}
