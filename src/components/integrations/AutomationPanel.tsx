import { useRef, useState } from 'react'
import { DYNAMIC_FIELDS, renderTemplate } from '#/lib/integrations/templating'
import { errorMessage } from '#/lib/api'
import { Loadable, useApiData } from '#/lib/useApiData'
import { integrationsApi, type AutomationData, type AutomationRule, type MessageTemplate, type WaTemplate } from '#/services/integrations/client'
import { invalidateAutomationRules } from '#/services/integrations/automationRunner'
import { useForms, useModules, usePerms } from '#/hooks/useData'
import { confirmDialog, toast } from '#/utils/toast'
import { Button } from '#/components/ui/Button'
import { Modal } from '#/components/ui/Modal'
import { Badge, Notice } from '#/components/ui/misc'
import { Icon } from '#/components/ui/Icon'
import { Field, Input, Select, Switch, Textarea } from '#/components/ui/controls'

type Channel = 'email' | 'whatsapp'
const TRIGGERS: Record<Channel, { value: AutomationRule['trigger']; label: string }[]> = {
  email: [
    { value: 'record.created', label: 'A record is created in a module' },
    { value: 'form.submitted', label: 'A form is submitted' },
    { value: 'email.inbound', label: 'An email arrives (auto-reply)' },
  ],
  whatsapp: [
    { value: 'record.created', label: 'A record is created in a module' },
    { value: 'form.submitted', label: 'A form is submitted' },
    { value: 'whatsapp.inbound', label: 'A WhatsApp message arrives (auto-reply)' },
  ],
}
const SAMPLE = { contact_name: 'Jamie Rivera', first_name: 'Jamie', company: 'Northwind Ltd', email: 'jamie@northwind.example', phone: '+44 7700 900123', deal: 'Northwind renewal', assigned_member: 'Alex Kim', module: 'Contact', record_title: 'Jamie Rivera' }
const fmt = (iso: string) => new Date(iso).toLocaleString()

function TokenChips({ onPick }: { onPick: (token: string) => void }) {
  return (
    <div className="flex flex-wrap gap-1">
      {DYNAMIC_FIELDS.map((f) => (
        <button key={f.token} type="button" onClick={() => onPick(f.token)} className="rounded-md border border-line bg-subtle px-1.5 py-0.5 text-[11px] font-medium text-muted hover:text-fg">{`{{${f.token}}}`}</button>
      ))}
    </div>
  )
}

export function TemplateDialog({ channel, initial, waTemplates, onClose, onSaved, defaultModuleRef }: { channel: Channel; initial: MessageTemplate | null; waTemplates: WaTemplate[]; onClose: () => void; onSaved: () => void; defaultModuleRef?: string }) {
  const modules = useModules()
  const [t, setT] = useState({ name: initial?.name ?? '', moduleRef: initial?.module_ref ?? defaultModuleRef ?? '', subject: initial?.subject ?? '', body: initial?.body ?? '', waTemplateName: initial?.wa_template_name ?? '', waLanguage: initial?.wa_language ?? 'en_US', waParams: initial?.wa_params ?? [] })
  const [busy, setBusy] = useState(false)
  const bodyRef = useRef<HTMLTextAreaElement | null>(null)
  const insert = (token: string) => {
    const el = bodyRef.current
    const tag = `{{${token}}}`
    if (!el) return setT({ ...t, body: t.body + tag })
    const s = el.selectionStart ?? t.body.length
    setT({ ...t, body: t.body.slice(0, s) + tag + t.body.slice(el.selectionEnd ?? s) })
  }
  const approved = waTemplates.filter((w) => w.status === 'APPROVED')
  const chosen = approved.find((w) => w.name === t.waTemplateName && w.language === t.waLanguage)
  const paramCount = chosen ? Math.max(0, ...[...(chosen.components?.find((c) => c.type === 'BODY')?.text ?? '').matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]))) : 0
  const save = async () => {
    setBusy(true)
    try {
      await integrationsApi.saveTemplate({ id: initial?.id, channel, name: t.name, moduleRef: t.moduleRef || null, subject: channel === 'email' ? t.subject : null, body: t.body, waTemplateName: channel === 'whatsapp' ? t.waTemplateName || null : null, waLanguage: channel === 'whatsapp' ? t.waLanguage || null : null, waParams: channel === 'whatsapp' ? t.waParams.slice(0, paramCount || t.waParams.length) : [] })
      toast.success('Template saved')
      onSaved()
      onClose()
    } catch (e) {
      toast.error('Template not saved', errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onClose} size="lg" title={initial ? 'Edit template' : `New ${channel === 'email' ? 'email' : 'WhatsApp'} template`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !t.name.trim()} onClick={() => void save()}>Save</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required><Input aria-label="Template name" autoFocus value={t.name} onChange={(e) => setT({ ...t, name: e.target.value })} placeholder="e.g. Welcome new lead" /></Field>
          <Field label="Module" hint="Templates can be kept per module."><Select value={t.moduleRef} onChange={(e) => setT({ ...t, moduleRef: e.target.value })} items={[{ value: '', label: 'Any module' }, ...modules.map((m) => ({ value: m.id, label: m.name }))]} /></Field>
        </div>
        {channel === 'whatsapp' && (
          <Field label="Approved Meta template" hint="Needed to message people who have not written to you in the last 24 hours. Leave empty to send the free-form text below (auto-replies within 24 hours).">
            <Select value={chosen ? `${chosen.name}|${chosen.language}` : ''} onChange={(e) => { const [n, l] = e.target.value.split('|'); setT({ ...t, waTemplateName: n ?? '', waLanguage: l ?? 'en_US' }) }} items={[{ value: '', label: 'None: free-form message' }, ...approved.map((w) => ({ value: `${w.name}|${w.language}`, label: `${w.name} (${w.language})`, hint: w.category }))]} />
          </Field>
        )}
        {channel === 'whatsapp' && chosen && paramCount > 0 && (
          <div className="space-y-2">
            <p className="text-[13px]"><span className="font-medium">Template text:</span> <span className="text-muted">{chosen.components?.find((c) => c.type === 'BODY')?.text}</span></p>
            {Array.from({ length: paramCount }).map((_, i) => (
              <Field key={i} label={`Value for {{${i + 1}}}`}>
                <Select value={t.waParams[i] ?? ''} onChange={(e) => { const p = [...t.waParams]; p[i] = e.target.value; setT({ ...t, waParams: p }) }} items={[{ value: '', label: 'Choose a dynamic field' }, ...DYNAMIC_FIELDS.map((f) => ({ value: f.token, label: f.label }))]} />
              </Field>
            ))}
          </div>
        )}
        {channel === 'email' && <Field label="Subject" required><Input aria-label="Email subject" value={t.subject} onChange={(e) => setT({ ...t, subject: e.target.value })} placeholder="Thanks {{first_name}}!" /></Field>}
        {!(channel === 'whatsapp' && chosen) && (
          <Field label="Message">
            <Textarea aria-label="Message body" ref={bodyRef} rows={7} value={t.body} onChange={(e) => setT({ ...t, body: e.target.value })} placeholder={'Hi {{first_name}},\n\nThanks for your interest in {{company}}…'} />
          </Field>
        )}
        {!(channel === 'whatsapp' && chosen) && <div><div className="mb-1 text-xs text-muted">Insert a dynamic field (use {'{{company|your company}}'} for a fallback)</div><TokenChips onPick={insert} /></div>}
        {!(channel === 'whatsapp' && chosen) && t.body && (
          <div className="rounded-lg border border-line bg-subtle p-3 text-[13px]">
            <div className="section-label mb-1">Preview with sample values</div>
            {channel === 'email' && <div className="mb-1 font-medium">{renderTemplate(t.subject, SAMPLE)}</div>}
            <div className="whitespace-pre-wrap text-muted">{renderTemplate(t.body, SAMPLE)}</div>
          </div>
        )}
      </div>
    </Modal>
  )
}

export function RuleDialog({ channel, initial, templates, onClose, onSaved, defaults }: { channel: Channel; initial: AutomationRule | null; templates: MessageTemplate[]; onClose: () => void; onSaved: () => void; defaults?: { moduleRef?: string; templateId?: string; name?: string } }) {
  const modules = useModules()
  const forms = useForms()
  const [r, setR] = useState({ name: initial?.name ?? defaults?.name ?? '', trigger: initial?.trigger ?? 'record.created', moduleRef: initial?.module_ref ?? defaults?.moduleRef ?? '', formRef: initial?.form_ref ?? '', templateId: initial?.template_id ?? defaults?.templateId ?? '', recipientField: initial?.recipient_field ?? '', once: String((initial?.conditions as { once?: string })?.once ?? 'day'), enabled: initial?.enabled ?? true })
  const [busy, setBusy] = useState(false)
  const mod = modules.find((m) => m.id === (r.trigger === 'form.submitted' ? forms.find((f) => f.id === r.formRef)?.moduleId ?? r.moduleRef : r.moduleRef))
  const recipientFields = (mod?.fields ?? []).filter((f) => (channel === 'email' ? f.type === 'email' : f.type === 'phone'))
  const inbound = r.trigger === 'email.inbound' || r.trigger === 'whatsapp.inbound'
  const save = async () => {
    setBusy(true)
    try {
      await integrationsApi.saveRule({ id: initial?.id, channel, name: r.name, trigger: r.trigger, moduleRef: inbound ? null : r.trigger === 'form.submitted' ? (forms.find((f) => f.id === r.formRef)?.moduleId ?? r.moduleRef) || null : r.moduleRef || null, formRef: r.trigger === 'form.submitted' ? r.formRef || null : null, templateId: r.templateId || null, recipientField: inbound ? null : r.recipientField || null, conditions: inbound ? { once: r.once } : {}, enabled: r.enabled })
      invalidateAutomationRules()
      toast.success('Automation saved')
      onSaved()
      onClose()
    } catch (e) {
      toast.error('Automation not saved', errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const tpls = templates.filter((t) => t.channel === channel)
  const validTemplate = tpls.some((t) => t.id === r.templateId)
  const validTarget = inbound || (r.trigger === 'record.created' ? !!r.moduleRef : !!r.formRef)
  const canSave = !busy && !!r.name.trim() && validTemplate && validTarget
  return (
    <Modal open onClose={onClose} title={initial ? 'Edit automation' : `New ${channel === 'email' ? 'email' : 'WhatsApp'} automation`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!canSave} onClick={() => void save()}>Save</Button></>}>
      <div className="space-y-4">
        <Field label="Name" required><Input aria-label="Automation name" autoFocus value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} placeholder="e.g. Welcome new contacts" /></Field>
        <Field label="1. Message template" required hint={tpls.length ? 'Choose the saved message to send.' : 'Create a template before making an automation.'}><Select aria-label="Message template" value={r.templateId} onChange={(e) => setR({ ...r, templateId: e.target.value })} placeholder="Choose a template" items={tpls.map((t) => ({ value: t.id, label: t.name }))} /></Field>
        <div className="border-t border-line pt-4">
          <Field label="2. When to send"><Select aria-label="Automation trigger" value={r.trigger} onChange={(e) => setR({ ...r, trigger: e.target.value as AutomationRule['trigger'] })} items={TRIGGERS[channel]} /></Field>
        </div>
        {r.trigger === 'record.created' && <Field label="Module" required><Select aria-label="Module" value={r.moduleRef} onChange={(e) => setR({ ...r, moduleRef: e.target.value, recipientField: '' })} placeholder="Choose a module" items={modules.map((m) => ({ value: m.id, label: m.name }))} /></Field>}
        {r.trigger === 'form.submitted' && <Field label="Form" required><Select aria-label="Form" value={r.formRef} onChange={(e) => setR({ ...r, formRef: e.target.value, recipientField: '' })} placeholder="Choose a form" items={forms.map((f) => ({ value: f.id, label: f.name, hint: modules.find((m) => m.id === f.moduleId)?.name }))} /></Field>}
        {!inbound && mod && (
          <Field label={channel === 'email' ? 'Send to (email field)' : 'Send to (phone field)'} hint={recipientFields.length ? undefined : `${mod.name} has no ${channel === 'email' ? 'email' : 'phone'} field, so nothing can be sent.`}>
            <Select aria-label="Recipient field" value={r.recipientField} onChange={(e) => setR({ ...r, recipientField: e.target.value })} items={[{ value: '', label: `First ${channel === 'email' ? 'email' : 'phone'} field` }, ...recipientFields.map((f) => ({ value: f.id, label: f.label }))]} />
          </Field>
        )}
        {inbound && <Field label="Reply"><Select aria-label="Reply frequency" value={r.once} onChange={(e) => setR({ ...r, once: e.target.value })} items={channel === 'email' ? [{ value: 'day', label: 'At most once per sender per day' }, { value: 'sender', label: 'Only to the first email from each sender' }] : [{ value: 'day', label: 'At most once per contact per day' }, { value: 'conversation', label: 'Only to the first message of a conversation' }]} /></Field>}
        <div className="space-y-2 rounded-lg border border-line bg-subtle p-3">
          <div className="text-xs font-medium text-muted">3. Activation</div>
          <Switch checked={r.enabled} onChange={(v) => setR({ ...r, enabled: v })} label="Enable automation" />
          <p className="text-xs text-muted">Enabled rules can send automatically when the provider is connected. Bulk imports never trigger these messages.</p>
        </div>
      </div>
    </Modal>
  )
}

export function AutomationPanel({ channel, waTemplates = [] }: { channel: Channel; waTemplates?: WaTemplate[] }) {
  const q = useApiData<AutomationData>('/api/integrations/automation')
  const modules = useModules()
  const forms = useForms()
  const can = usePerms().can('manageWorkflows')
  const [tpl, setTpl] = useState<MessageTemplate | 'new' | null>(null)
  const [rule, setRule] = useState<AutomationRule | { templateId?: string } | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const noun = channel === 'email' ? 'email' : 'WhatsApp message'
  const ruleLabel = channel === 'email' ? 'Email automation' : 'WhatsApp automation'
  return (
    <Loadable q={q}>
      {(d) => {
        const templates = d.templates.filter((t) => t.channel === channel)
        const rules = d.rules.filter((r) => r.channel === channel)
        const runs = d.runs.filter((r) => r.channel === channel).slice(0, 30)
        const active = d.active[channel]
        const where = (r: AutomationRule) => (r.trigger === 'form.submitted' ? `Form: ${forms.find((f) => f.id === r.form_ref)?.name ?? modules.find((m) => m.id === r.module_ref)?.name ?? 'Removed form'}` : r.module_ref ? `Module: ${modules.find((m) => m.id === r.module_ref)?.name ?? 'Removed module'}` : TRIGGERS[channel].find((t) => t.value === r.trigger)?.label)
        const toggle = async (r: AutomationRule) => {
          if (pending) return
          setPending(r.id)
          try {
            await integrationsApi.saveRule({ id: r.id, channel: r.channel, name: r.name, trigger: r.trigger, moduleRef: r.module_ref, formRef: r.form_ref, templateId: r.template_id, recipientField: r.recipient_field, conditions: r.conditions, enabled: !r.enabled })
            invalidateAutomationRules()
            q.reload()
          } catch (e) {
            toast.error('Not saved', errorMessage(e))
          } finally { setPending(null) }
        }
        const removeRule = async (r: AutomationRule) => {
          if (!(await confirmDialog({ title: `Delete “${r.name}”?`, confirmLabel: 'Delete', danger: true, message: 'Its send history is kept.' }))) return
          try { await integrationsApi.deleteRule(r.id); invalidateAutomationRules(); q.reload() }
          catch (e) { toast.error('Not deleted', errorMessage(e)) }
        }
        const removeTemplate = async (t: MessageTemplate) => {
          if (!(await confirmDialog({ title: `Delete template “${t.name}”?`, danger: true, confirmLabel: 'Delete', message: 'Automations using it stop sending until you choose another template.' }))) return
          try { await integrationsApi.deleteTemplate(t.id); invalidateAutomationRules(); q.reload() }
          catch (e) { toast.error('Not deleted', errorMessage(e)) }
        }
        return (
          <div className="space-y-7">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div><h2 className="text-lg font-semibold tracking-tight">{ruleLabel}</h2><p className="mt-1 text-sm text-muted">Write a reusable message, choose when to send it, and monitor delivery.</p></div>
              <p className="text-xs font-medium text-muted">{active ? 'Provider ready' : 'Provider not enabled'}</p>
            </div>
            {!active && <Notice tone="warning">You can prepare templates and rules now. Nothing sends until {channel === 'email' ? 'an email provider is enabled' : 'WhatsApp is connected'}.</Notice>}

            <section aria-label="Message templates">
              <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-3"><span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-sm font-semibold">1</span><div><h3 className="text-sm font-semibold">Message templates</h3><p className="mt-0.5 text-xs text-muted">Reusable {noun} content for your team.</p></div></div>
                {can && <Button variant={templates.length === 0 ? 'primary' : 'neutral'} icon="Plus" onClick={() => setTpl('new')}>New template</Button>}
              </div>
              <div className="overflow-hidden rounded-xl border border-line bg-surface">
                {templates.length === 0 ? <div className="flex flex-col items-center p-7 text-center"><Icon name="FileText" size={22} className="mb-2 text-muted" /><h4 className="text-sm font-medium">No message templates</h4><p className="mt-1 max-w-sm text-xs text-muted">Create your first template to use in an automation.</p></div> : (
                  <ul className="divide-y divide-line">
                    {templates.map((t) => (
                      <li key={t.id} className="flex flex-col items-start gap-3 px-4 py-3.5 sm:flex-row sm:items-center">
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-subtle text-muted"><Icon name="FileText" size={17} /></span>
                        <div className="min-w-0 flex-1">
                          <div className="break-words text-sm font-medium">{t.name}</div>
                          <p className="mt-0.5 text-xs text-muted">{t.module_ref ? modules.find((m) => m.id === t.module_ref)?.name ?? 'Removed module' : 'Any module'}{t.subject ? ` · ${t.subject}` : ''}{t.wa_template_name ? ` · Meta: ${t.wa_template_name}` : ''}</p>
                          {t.body && <p className="mt-1 line-clamp-1 text-xs text-muted-2">{t.body}</p>}
                        </div>
                        {can && <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto"><Button size="xs" onClick={() => setRule({ templateId: t.id })}>Use template</Button><Button size="xs" onClick={() => setTpl(t)}>Edit</Button><Button size="xs" variant="ghost" aria-label={`Delete template ${t.name}`} icon="Trash2" onClick={() => void removeTemplate(t)}>Delete</Button></div>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            <section aria-label="Automation rules">
              <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-3"><span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-sm font-semibold">2</span><div><h3 className="text-sm font-semibold">Automation rules</h3><p className="mt-0.5 text-xs text-muted">Choose a trigger, recipient and message.</p></div></div>
                {can && <Button variant="primary" icon="Plus" disabled={!templates.length} title={!templates.length ? 'Create a message template first' : undefined} onClick={() => setRule({})}>New automation</Button>}
              </div>
              <div className="overflow-hidden rounded-xl border border-line bg-surface">
                {!rules.length ? <div className="flex flex-col items-center p-7 text-center"><Icon name="Zap" size={22} className="mb-2 text-muted" /><h4 className="text-sm font-medium">No automation rules</h4><p className="mt-1 max-w-sm text-xs text-muted">{templates.length ? 'Create a rule that sends your saved message when a record, form or inbound message triggers it.' : 'Create a message template in step 1 to get started.'}</p></div> : (
                  <ul className="divide-y divide-line">
                    {rules.map((r) => (
                      <li key={r.id} className="flex flex-col items-start gap-3 px-4 py-3.5 sm:flex-row sm:items-center">
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-subtle text-muted"><Icon name="Zap" size={17} /></span>
                        <div className="min-w-0 flex-1"><div className="break-words text-sm font-medium">{r.name}</div><p className="mt-0.5 text-xs text-muted">{where(r)} · {d.templates.find((t) => t.id === r.template_id)?.name ?? 'Missing template'}</p></div>
                        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                          <Badge color={r.enabled && active ? '#34a853' : undefined}>{!r.enabled ? 'Off' : active ? 'On' : 'Waiting for provider'}</Badge>
                          {can && <><Button size="xs" onClick={() => setRule(r)}>Edit</Button><Button size="xs" disabled={pending !== null} onClick={() => void toggle(r)}>{pending === r.id ? 'Saving…' : r.enabled ? 'Turn off' : 'Turn on'}</Button><Button size="xs" variant="ghost" aria-label={`Delete automation ${r.name}`} icon="Trash2" onClick={() => void removeRule(r)}>Delete</Button></>}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            <section aria-label="Delivery history">
              <div className="mb-3 flex items-start gap-3"><span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-sm font-semibold">3</span><div><h3 className="text-sm font-semibold">Delivery history</h3><p className="mt-0.5 text-xs text-muted">Up to 30 recent automation sends, including failures.</p></div></div>
              <div className="overflow-x-auto rounded-xl border border-line bg-surface">
                {!runs.length ? <div className="px-4 py-5 text-sm text-muted">No automation deliveries yet.</div> : (
                  <table className="min-w-[560px] w-full text-left text-[13px]">
                    <thead className="border-b border-line bg-subtle text-xs text-muted"><tr>{['When', 'Automation', 'Recipient', 'Status', 'Details'].map(h => <th key={h} scope="col" className="px-4 py-2.5 font-medium">{h}</th>)}</tr></thead>
                    <tbody>
                      {runs.map((r) => (
                        <tr key={r.id} className="border-b border-line last:border-0">
                          <td className="whitespace-nowrap px-4 py-3 text-muted">{fmt(r.created_at)}</td>
                          <td className="px-4 py-3">{d.rules.find((x) => x.id === r.rule_id)?.name ?? 'Deleted automation'}</td>
                          <td className="px-4 py-3 text-muted">{r.recipient}</td>
                          <td className="px-4 py-3"><Badge color={r.status === 'sent' ? '#34a853' : r.status === 'failed' ? '#ff5c8a' : undefined}>{r.status}</Badge></td>
                          <td className="max-w-xs break-words px-4 py-3 text-xs text-muted">{r.detail}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
            {tpl && <TemplateDialog channel={channel} initial={tpl === 'new' ? null : tpl} waTemplates={waTemplates} onClose={() => setTpl(null)} onSaved={q.reload} />}
            {rule && <RuleDialog channel={channel} initial={'id' in rule ? rule : null} defaults={'id' in rule ? undefined : { templateId: rule.templateId }} templates={d.templates} onClose={() => setRule(null)} onSaved={q.reload} />}
          </div>
        )
      }}
    </Loadable>
  )
}
