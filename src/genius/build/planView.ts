import type { SchemaOp } from '#/server/genius/schemaOps'

/**
 * The plan a person reads before anything is built. It is computed from the exact operations the approval hash covers (never from the
 * model's own description of them), so what is shown and what is applied cannot differ.
 */
export interface PlanView {
  modules: { name: string; isNew: boolean; fields: { label: string; type: string; required?: boolean; detail?: string }[] }[]
  pipelines: { name: string; module: string; stages: string[] }[]
  forms: { name: string; module: string; fields: string[] }[]
  views: { name: string; module: string; type: string }[]
  dashboards: { name: string; widgets: string[] }[]
  workflows: { name: string; module: string; trigger: string; conditions: string[]; actions: string[] }[]
  dataFlows: { name: string; from: string; to: string }[]
  /** everything else, in words: edits to what exists, removals, records */
  changes: string[]
  /** what was taken as given (business, currency, stages...), with where it came from */
  confirmed: string[]
  assumptions: string[]
  limitations: string[]
  edgeCases: string[]
}
export interface PlanModule { id: string; name: string; fields: { id: string; label: string; type: string; options?: { id: string; label?: string }[] }[] }

const TYPES: Record<string, string> = { shortText: 'Text', longText: 'Long text', number: 'Number', currency: 'Money', percentage: 'Percentage', email: 'Email', phone: 'Phone', website: 'Website', date: 'Date', datetime: 'Date and time', time: 'Time', dropdown: 'Dropdown', radio: 'Single choice', multiSelect: 'Multiple choice', checkboxes: 'Checkboxes', tags: 'Tags', yesNo: 'Yes / No', relationship: 'Link', formula: 'Calculation', user: 'Person', file: 'File', image: 'Image', document: 'Document', rating: 'Rating', address: 'Address', color: 'Color' }
export const typeName = (t: string) => TYPES[t] ?? t.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase())
const OPS: Record<string, string> = { equals: 'is', not_equals: 'is not', contains: 'contains', greater: 'is more than', less: 'is less than', empty: 'is empty', not_empty: 'is filled in', in: 'is one of' }
type Any = Record<string, any>
const text = (v: unknown): string => (Array.isArray(v) ? v.map(text).join(', ') : v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))

const CHANNELS: [name: string, re: string][] = [['WhatsApp', 'whats ?app'], ['SMS', 'sms|text messages?'], ['email', 'e-?mails?'], ['Slack', 'slack']]
const cannotSend = (channel: string) => `Workflows cannot send ${channel}: they only create tasks and records, change the record, or notify inside the app.`
/** "no WhatsApp", "forget the SMS", "email mat bhejo" */
const refused = (re: string) => new RegExp(`\\b(no|not|without|remove|drop|forget|skip|don'?t|never|cancel|instead of|leave out)\\b[^,.;]{0,30}\\b(?:${re})\\b|\\b(?:${re})\\b[^,.;]{0,12}\\b(mat|nahi|na)\\b`, 'i')
/** limitations this message takes back, because it no longer asks for the thing */
export const withdrawnLimits = (message: string): string[] => CHANNELS.filter(([, re]) => refused(re).test(message)).map(([name]) => cannotSend(name))

/** what a message asks for that this app cannot do. `edit`: it is a change to a plan, where naming a channel is already asking for it */
export function limitsIn(said: string, o: { edit?: boolean; workflows?: boolean; channels?: string } = {}): string[] {
  const out: string[] = []
  const limit = (when: boolean, s: string) => { if (when) out.push(s) }
  const text = o.channels ?? said
  limit(/\b(roles?|permissions?|access|admin|only (managers?|admins?)|can (only )?see)\b/i.test(said), 'Roles and permissions are not part of this plan: Genius cannot create them here. Set them in Settings after the build.')
  const sends = /\b(send|auto[- ]?send|mail|emails?|messages?|notify|post|bhej\w*)\b/i.test(text)
  for (const [name, re] of CHANNELS) {
    // "email field" and "WhatsApp number" are data to keep, not something to send
    const named = new RegExp(`\\b(?:${re})\\b(?!\\s+(?:fields?|address\\w*|numbers?|columns?|ids?)\\b)`, 'i').test(text)
    const sendVerb = new RegExp(`\\b(?:send|auto[- ]?send|post|notify|bhej\\w*)\\b[^.?!;]{0,50}\\b(?:${re})\\b|\\b(?:${re})\\b[^.?!;]{0,35}\\b(?:send|post|notify|bhej\\w*|kar ?do|karo)\\b`, 'i').test(text)
    limit(named && !refused(re).test(text) && (sendVerb || (name !== 'email' && sends && (!!o.edit || !!o.workflows))), cannotSend(name))
  }
  limit(/\b(payment gateway|checkout|online payments?|stripe|accept payments?)\b/i.test(said), 'It records payments; it does not collect them online.')
  limit(/\b(block|prevent|validat|must not save|do not allow|don't allow)\w*/i.test(said), 'A record cannot be blocked from saving by a rule; a workflow can flag it afterwards.')
  limit(/\b(show|hide)\b.{0,60}\b(if|when|unless|depending)\b/i.test(said), 'Form fields cannot be shown or hidden depending on other answers.')
  return out
}

export function describePlan(ops: SchemaOp[], c: { modules: PlanModule[]; confirmed?: string[]; assumptions?: string[]; limitations?: string[]; request?: string }): PlanView {
  // names come from the workspace as this plan will leave it
  const all = new Map<string, PlanModule>(c.modules.map((m) => [m.id, { ...m, fields: [...m.fields] }]))
  for (const o of ops) if (o.op === 'module.create') all.set(o.module.id, { id: o.module.id, name: o.module.name, fields: o.module.fields.map((f) => ({ id: f.id, label: f.label, type: f.type, options: f.options as never })) })
  for (const o of ops) if (o.op === 'field.add') all.get(o.moduleId)?.fields.push({ id: o.field.id, label: o.field.label, type: o.field.type, options: o.field.options as never }); else if (o.op === 'formula.create') all.get(o.moduleId)?.fields.push({ id: o.field.id, label: o.field.label, type: 'formula' })
  const mName = (id?: string) => (id ? all.get(id)?.name ?? id : '')
  const field = (m: string, id?: string) => all.get(m)?.fields.find((f) => f.id === id)
  const fName = (m: string, id?: string) => field(m, id)?.label ?? id ?? ''
  const value = (m: string, id: string | undefined, v: unknown) => (Array.isArray(v) ? v : [v]).map((x) => field(m, id)?.options?.find((o) => o.id === x)?.label ?? text(x)).filter(Boolean).join(', ')
  const show = (f: Any) => {
    const detail = [f.options?.length ? f.options.map((o: Any) => o.label ?? o.id).join(', ') : '', f.relation ? `to ${mName(f.relation.moduleId)}` : '', f.currency ? String(f.currency) : '', f.expression ? `= ${f.expression}` : ''].filter(Boolean).join(' · ')
    return { label: String(f.label), type: typeName(String(f.type)), ...(f.required ? { required: true } : {}), ...(detail ? { detail } : {}) }
  }

  const v: PlanView = { modules: [], pipelines: [], forms: [], views: [], dashboards: [], workflows: [], dataFlows: [], changes: [], confirmed: [...(c.confirmed ?? [])], assumptions: [...(c.assumptions ?? [])], limitations: [], edgeCases: [] }
  const showWorkflow = (w: Any, name: string) => {
        const m = w.moduleId
        const t = w.trigger as Any
        const one = mName(m)
        const trigger = t.type === 'record_created' ? `When a record is created in ${one}` : t.type === 'record_updated' ? `When a record in ${one} is updated` : t.type === 'record_deleted' ? `When a record in ${one} is deleted`
          : t.type === 'field_changed' || t.type === 'status_changed' ? `When ${fName(m, t.fieldId) || 'the status'} changes in ${one}${t.value !== undefined ? ` to ${value(m, t.fieldId, t.value)}` : ''}`
          : t.type === 'date_reached' ? `When ${fName(m, t.fieldId) || 'a date'} is reached in ${one}` : t.type === 'manual' ? 'When you run it by hand' : `On ${String(t.type).replace(/_/g, ' ')} in ${one}`
        v.workflows.push({
          name: name, module: one, trigger,
          conditions: ((w.conditions ?? []) as Any[]).map((x) => `${fName(m, x.fieldId)} ${OPS[x.op] ?? String(x.op).replace(/_/g, ' ')}${x.value !== undefined ? ` ${value(m, x.fieldId, x.value)}` : ''}`),
          actions: (w.actions as Any[]).map((a) => {
            const days = a.days ? ` in ${a.days} day${a.days === 1 ? '' : 's'}` : ''
            const what = a.title ?? a.message
            switch (a.type) {
              case 'create_followup': return `Create a follow-up${what ? `: ${what}` : ''}${days}`
              case 'create_task': return `Create a task${what ? `: ${what}` : ''}${days}`
              case 'notify': return `Notify in the app${what ? `: ${what}` : ''}`
              case 'update_record': case 'change_status': return `Set ${fName(m, a.fieldId) || 'the status'} to ${value(m, a.fieldId, a.value)}`
              case 'create_record': return ['Create a record in '+mName(a.moduleId), ...Object.entries(a.values??{}).map(([f,v])=>fName(a.moduleId,f)+' = '+(typeof v==='string'&&/\{\{/.test(v)?v.replace(/\{\{\s*([\w.-]+)\s*\}\}/g,(_all,id)=>fName(m,id)||id):value(a.moduleId,f,v)))].join(' · ')
              default: return `${String(a.type).replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase())}${a.value !== undefined ? `: ${text(a.value)}` : ''}`
            }
          }),
        })
  }
  const added = new Map<string, PlanView['modules'][number]>()
  const existing = (id: string) => { let m = added.get(id); if (!m) { m = { name: mName(id), isNew: false, fields: [] }; added.set(id, m); v.modules.push(m) } return m }
  for (const o of ops) {
    switch (o.op) {
      case 'module.create': { const m = { name: o.module.name, isNew: true, fields: o.module.fields.map(show) }; added.set(o.module.id, m); v.modules.push(m); break }
      case 'field.add': existing(o.moduleId).fields.push(show(o.field)); break
      case 'formula.create': existing(o.moduleId).fields.push(show({ ...o.field, type: 'formula' })); break
      case 'pipeline.create': v.pipelines.push({ name: o.pipeline.name, module: mName(o.pipeline.moduleId), stages: (field(o.pipeline.moduleId, o.pipeline.stageFieldId)?.options ?? []).map((x) => x.label ?? x.id) }); break
      case 'form.create': v.forms.push({ name: o.form.name, module: mName(o.form.moduleId), fields: o.form.fieldIds.map((id) => fName(o.form.moduleId, id)) }); break
      case 'view.create': v.views.push({ name: o.view.name, module: mName(o.view.moduleId), type: o.view.type }); break
      case 'dashboard.create': v.dashboards.push({ name: o.dashboard.name, widgets: o.dashboard.widgets.map((w) => w.title) }); break
      case 'workflow.create': showWorkflow(o.workflow,o.workflow.name); break
      case 'dataflow.create': v.dataFlows.push({ name: o.flow.name ?? o.flow.id, from: `${mName(o.flow.source.objectId)} › ${fName(o.flow.source.objectId, o.flow.source.fieldId)}`, to: `${mName(o.flow.target.objectId)} › ${fName(o.flow.target.objectId, o.flow.target.fieldId)}` }); break
      case 'module.update': v.changes.push(o.patch.archived ? `Archive ${mName(o.moduleId)}` : `Change ${mName(o.moduleId)}: ${Object.entries(o.patch).map(([k, x]) => `${k} → ${text(x)}`).join(', ')}`); break
      case 'field.update': v.changes.push(`Change ${mName(o.moduleId)} › ${fName(o.moduleId, o.fieldId)}: ${Object.keys(o.patch).join(', ')}`); break
      case 'field.delete': v.changes.push(`Remove ${mName(o.moduleId)} › ${fName(o.moduleId, o.fieldId)}`); break
      case 'records.create': v.changes.push(`Add ${o.records.length} record${o.records.length === 1 ? '' : 's'} to ${mName(o.moduleId)}`); break
      case 'records.bulk': v.changes.push(o.recordId ? `Update ${o.recordLabel ?? 'one record'} in ${mName(o.moduleId)}` : `${o.action === 'update' ? 'Update' : o.action === 'archive' ? 'Archive' : 'Bring back'} the matching records in ${mName(o.moduleId)}`); break
      case 'records.dedupe': v.changes.push(`Merge records in ${mName(o.moduleId)} with the same ${fName(o.moduleId, o.matchFieldId)}`); break
      case 'module.clone': v.changes.push(`Copy ${mName(o.moduleId)} as ${o.name}`); break
      case 'object.clone': v.changes.push(`Copy the ${o.kind} ${o.objectId} as ${o.name}`); break
      case 'object.update': if(o.kind==='workflow'&&o.reviewedWorkflow)showWorkflow(o.reviewedWorkflow,o.objectId); v.changes.push(`Edit the ${o.kind} ${o.objectId}: ${Object.keys(o.patch).join(', ')}`); break
      case 'object.delete': v.changes.push(`Remove the ${o.kind} ${o.objectId}`); break
      case 'workflow.enable': if(o.enabled&&o.reviewedWorkflow)showWorkflow(o.reviewedWorkflow,o.workflowId); v.changes.push(`Switch the workflow ${o.workflowId} ${o.enabled ? 'on' : 'off'}`); break
      case 'dataflow.activate': v.changes.push(`Switch the data flow ${o.flowName ?? o.flowId} on`); break
      case 'dataflow.update': v.changes.push(`Edit the data flow ${o.flowName ?? o.flowId} (it is switched off until you turn it on)`); break
      case 'dataflow.delete': v.changes.push(`Remove the data flow ${o.flowName ?? o.flowId}`); break
      case 'dataflow.restore': v.changes.push(`Roll the data flow ${o.flowName ?? o.flowId} back`); break
    }
  }

  v.limitations.push(...(c.limitations ?? []), ...limitsIn(`${c.request ?? ''} ${v.assumptions.join(' ')}`, { workflows: v.workflows.length > 0, channels: c.request ?? '' }))

  const created = v.modules.filter((m) => m.isNew)
  const edge = (when: boolean, s: string) => { if (when) v.edgeCases.push(s) }
  edge(ops.some(o=>o.op==='workflow.create'&&!o.activateOnApproval),'Draft workflows are created switched off.')
  edge(ops.some(o=>o.op==='workflow.create'&&o.activateOnApproval),'Approving this plan turns on the listed active workflows for future events while the app is open.')
  edge(v.dataFlows.length > 0, 'Data flows are created switched off; existing records are not changed until you turn them on.')
  edge(v.pipelines.length > 0, 'A record with no stage does not appear in a pipeline column until you give it one.')
  edge(created.some((m) => m.fields.some((f) => f.type === 'Link')), 'Links are optional: a record can be saved before the record it belongs to exists.')
  edge(created.some((m) => m.fields.some((f) => f.type === 'Money')), 'Amounts are added up as they are: there is no currency conversion.')
  edge(created.some((m) => m.fields.some((f) => f.type === 'Email' || f.type === 'Phone')), 'The same person can be added twice: ask Genius to merge duplicates when it happens.')
  edge(created.some((m) => c.modules.some((x) => x.name.toLowerCase() === m.name.toLowerCase())), 'A module with the same name already exists; this plan creates a second one.')
  v.limitations = [...new Set(v.limitations)]
  return v
}

/** the names a person can refer to when they ask for a change to this plan */
export const planNames = (v: PlanView): string[] => [...v.modules.map((m) => m.name), ...[...v.pipelines, ...v.forms, ...v.views, ...v.dashboards, ...v.workflows, ...v.dataFlows].map((x) => x.name), ...v.modules.flatMap((m) => m.fields.map((f) => f.label))]
