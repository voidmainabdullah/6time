import { approvalItemView } from './approvalView'
import type { PendingApproval } from '#/genius/turn/contracts'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { typeName } from '#/genius/build/planView'

/**
 * The exact plan as spreadsheet rows: one row per value that is written, from the very operations (or signed preview) the approval
 * covers. The chat shows a short sample of these rows, Review changes shows all of them; both are the same list, so neither can say
 * something the other does not.
 */
export type ChangeOp = 'added' | 'updated' | 'removed' | 'unchanged'
export interface ChangeRow {
  id: string
  /** the thing this row belongs to: counted once, however many values it has */
  item: string
  op: ChangeOp
  /** Module, Field, Dropdown option, Relationship, Form, View, Pipeline, Dashboard, Widget, Workflow, Data flow, Calculation, Record, Message */
  kind: string
  module: string
  target: string
  property: string
  before: string
  after: string
  warning?: string
}
export interface ChangeCounts { total: number; created: number; updated: number; deleted: number; skipped: number }

type Opt = { id: string; label?: string }
export interface NowField { id: string; label: string; type: string; options?: Opt[]; required?: boolean; relation?: { moduleId: string }; [k: string]: unknown }
export interface NowModule { id: string; name: string; fields: NowField[]; [k: string]: unknown }
export interface NowObject { id: string; name: string; [k: string]: unknown }
export interface Now { modules: readonly NowModule[]; forms?: readonly NowObject[]; views?: readonly NowObject[]; dashboards?: readonly NowObject[]; workflows?: readonly NowObject[]; dataflows?: readonly NowObject[] }

type Any = Record<string, any>
const words = (k: string) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase())
export function plain(v: unknown): string {
  if (v === undefined || v === null || v === '') return ''
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === 'object' ? String((x as Any).label ?? (x as Any).name ?? (x as Any).title ?? JSON.stringify(x)) : plain(x))).join(', ')
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}

export function rowsFromOps(ops: readonly unknown[], now: Now): ChangeRow[] {
  const rows: ChangeRow[] = []
  const mods = new Map(now.modules.map((m) => [m.id, { ...m, fields: [...m.fields] }]))
  for (const o of ops as SchemaOp[]) if (o.op === 'module.create') mods.set(o.module.id, { id: o.module.id, name: o.module.name, fields: o.module.fields as unknown as NowField[] })
  for (const o of ops as SchemaOp[]) if (o.op === 'field.add' || o.op === 'formula.create') { const m = mods.get(o.moduleId); if (m && !m.fields.some((f) => f.id === o.field.id)) m.fields = [...m.fields, { ...(o.field as unknown as NowField), type: o.op === 'formula.create' ? 'formula' : (o.field as Any).type }] }
  const mName = (id?: string) => (id ? mods.get(id)?.name ?? words(id) : '')
  const fieldOf = (m?: string, f?: string) => mods.get(m ?? '')?.fields.find((x) => x.id === f)
  const fName = (m?: string, f?: string) => fieldOf(m, f)?.label ?? (f ? words(f) : '')
  const value = (m: string, f: string, v: unknown) => { const opts = fieldOf(m, f)?.options; return (Array.isArray(v) ? v : [v]).map((x) => opts?.find((o) => o.id === x)?.label ?? plain(x)).filter(Boolean).join(', ') }
  const ref = (r: unknown) => { const x = r as { objectId?: string; fieldId?: string } | undefined; return x?.objectId ? `${mName(x.objectId)} · ${fName(x.objectId, x.fieldId)}` : '' }
  /** any part of a definition in plain words: names for ids, a filter as a sentence, never raw data. An id that has a name is always shown by it */
  const tell = (m: string | undefined, v: unknown, depth = 0): string => {
    if (Array.isArray(v)) return v.map((x) => tell(m, x, depth)).filter(Boolean).join(', ')
    if (!v || typeof v !== 'object') return typeof v === 'string' ? (fieldOf(m, v)?.label ?? mods.get(v)?.name ?? (/^[a-z]+(_[a-z]+)+$/.test(v) ? words(v) : plain(v))) : plain(v)
    const o = v as Any
    const home = (o.moduleId ?? o.objectId ?? m) as string | undefined
    if (o.objectId && o.fieldId && !o.op) return ref(o)
    const f = (o.fieldId ?? o.field) as string | undefined
    if (f && o.op) return `${fName(home, f)} ${words(String(o.op)).toLowerCase()} ${value(home ?? '', f, o.value)}`.trim()
    if (typeof o.expr === 'string') return o.expr.replace(/\{([^{}]+)\}/g, (_x, id: string) => fName(home, id.trim()))
    if (depth > 3) return 'more settings'
    return Object.entries(o).filter(([k, x]) => k !== 'id' && x !== undefined && x !== null && x !== '' && !(Array.isArray(x) && !x.length)).map(([k, x]) => {
      if (k === 'fieldId' || k === 'field') return fName(home, String(x))
      if (k === 'moduleId' || k === 'objectId') return mName(String(x))
      if (k === 'type') return words(String(x))
      if (k === 'title' || k === 'label' || k === 'name') return String(x)
      if (k === 'value' && f) return `= ${value(home ?? '', f, x)}`
      if (k === 'values' && x && typeof x === 'object' && !Array.isArray(x)) return Object.entries(x as Any).map(([id, y]) => `${fName(home, id)} = ${value(home ?? '', id, y)}`).join(', ')
      return `${words(k)}: ${tell(home, x, depth + 1)}`
    }).filter(Boolean).join(' · ')
  }
  const widgetText = (w: Any) => {
    const e=w.engineWidget
    if(e){
      const s=e.source??{},a=e.advanced??{},c=e.calculation,m=s.entity??(typeof c==='object'?c.entity:undefined)??a.modules?.[0]
      return [words(String(e.type)),a.key?words(a.key):'',m?mName(m):'',s.aggregation?words(s.aggregation):'',s.field?fName(m,s.field):'',(s.groupBy??a.groupBy)?`Grouped by ${fName(m,s.groupBy??a.groupBy)}`:'',s.dateRange?`Period: ${tell(m,s.dateRange)}`:'',s.filters?.length?`Filters: ${tell(m,s.filters)}`:'',c&&typeof c==='object'?`Calculation: ${tell(m,c)}`:'',a.range?`Period: ${a.range}`:'',a.field?`Metric: ${fName(m,a.field)}`:'',a.scope?`Scope: ${a.scope}`:''].filter(Boolean).join(' · ')
    }
    return [w.agg ? words(String(w.agg)) : '', w.fieldId ? `of ${fName(w.moduleId, w.fieldId)}` : ''].filter(Boolean).join(' ') || mName(w.moduleId) || words(String(w.type))
  }
  /** the settings of a definition that no other row mentions, so nothing is approved unseen */
  const others = (item: string, base: Omit<ChangeRow, 'id' | 'item' | 'property' | 'after'>, m: string | undefined, o: Any, said: string[]) => {
    for (const [k, v] of Object.entries(o)) {
      if (said.includes(k) || k === 'id' || k === 'order' || v === false) continue
      const after = tell(m, v)
      if (after) push(item, { ...base, property: words(k), after })
    }
  }
  /** "{amount} * 0.1" names its fields by id between braces: a person reads their labels */
  const formula = (m: string | undefined, expr: string) => expr.replace(/\{([^{}]+)\}/g, (_x, id: string) => fName(m, id.trim()))
  const flowValue = (v: Any | undefined, target?: { objectId: string; fieldId: string }, from?: string) => {
    const as = (x: unknown) => (target ? value(target.objectId, target.fieldId, x) : plain(x)) || 'empty'
    switch (v?.kind) {
      case 'constant': return `Always ${as(v.value)}`
      case 'expression': return formula(from, String(v.expr))
      case 'map': return [...(v.map as Any[]).map((x) => `${plain(x.from)} becomes ${as(x.to)}`), v.default ? `anything else becomes ${as(v.default.to)}` : ''].filter(Boolean).join(', ')
      default: return 'The same value'
    }
  }
  const flowRows = (item: string, base: Omit<ChangeRow, 'id' | 'item' | 'property' | 'after'>, f: Any) => {
    if (f.source) push(item, { ...base, property: 'From', after: ref(f.source) })
    if (f.target) push(item, { ...base, property: 'Into', after: ref(f.target) })
    if (f.value) push(item, { ...base, property: 'Value written', after: flowValue(f.value, f.target, f.source?.objectId) })
    for (const c of (f.conditions ?? []) as Any[]) push(item, { ...base, property: 'Only if', after: tell(f.source?.objectId, c) })
    if (f.path?.length) push(item, { ...base, property: 'Through', after: (f.path as Any[]).map((p) => mName(p.objectId)).join(' → ') })
    others(item, base, f.source?.objectId, f, ['name', 'source', 'target', 'value', 'conditions', 'path'])
  }
  const things = { form: now.forms, view: now.views, dashboard: now.dashboards, workflow: now.workflows, dataflow: now.dataflows } as Record<string, readonly NowObject[] | undefined>
  const thing = (kind: string, id: string) => things[kind]?.find((x) => x.id === id)
  const flowName = (o: { flowId: string; flowName?: string }) => o.flowName ?? thing('dataflow', o.flowId)?.name ?? words(o.flowId)
  const push = (item: string, r: Omit<ChangeRow, 'id' | 'item'>) => rows.push({ id: `${item}#${rows.length}`, item, ...r })
  const field = (item: string, m: string, f: Any) => {
    const base = { op: 'added' as const, module: mName(m), target: String(f.label ?? f.id), before: '' }
    push(item, { ...base, kind: f.relation ? 'Relationship' : 'Field', property: 'Type', after: f.relation ? `Link to ${mName(f.relation.moduleId)}` : typeName(String(f.type)) })
    for (const o of (f.options ?? []) as Opt[]) push(item, { ...base, kind: 'Dropdown option', property: 'Option', after: o.label ?? o.id })
    if (f.required) push(item, { ...base, kind: 'Field', property: 'Required', after: 'Yes' })
    if (f.currency) push(item, { ...base, kind: 'Field', property: 'Currency', after: String(f.currency) })
    if (f.relation?.cardinality) push(item, { ...base, kind: 'Relationship', property: 'How many', after: words(String(f.relation.cardinality)) })
    if (f.relation?.lookupFieldId) push(item, { ...base, kind: 'Relationship', property: 'Shown as', after: fName(f.relation.moduleId, f.relation.lookupFieldId) })
    others(item, { ...base, kind: 'Field' }, m, f, ['name', 'label', 'type', 'options', 'required', 'currency', 'relation', 'width'])
  }

  for (const o of ops as SchemaOp[]) {
    const item = o.id
    switch (o.op) {
      case 'module.create':
        push(item, { op: 'added', kind: 'Module', module: o.module.name, target: o.module.name, property: 'Name', before: '', after: o.module.name })
        others(item, { op: 'added', kind: 'Module', module: o.module.name, target: o.module.name, before: '' }, o.module.id, o.module as Any, ['name', 'fields', 'icon', 'color'])
        for (const f of o.module.fields) field(`${item}/${f.id}`, o.module.id, f)
        break
      case 'field.add': field(item, o.moduleId, o.field); break
      case 'formula.create':
        push(item, { op: 'added', kind: 'Calculation', module: mName(o.moduleId), target: o.field.label, property: 'Formula', before: '', after: formula(o.moduleId, o.field.expression) })
        push(item, { op: 'added', kind: 'Calculation', module: mName(o.moduleId), target: o.field.label, property: 'Result', before: '', after: words(o.field.resultType) }); break
      case 'field.update': {
        const cur = fieldOf(o.moduleId, o.fieldId)
        for (const [k, v] of Object.entries(o.patch)) {
          if (v === undefined) continue
          if (k === 'options') {
            const was = cur?.options ?? [], will = (v as Opt[]) ?? []
            for (const x of will) { const old = was.find((y) => y.id === x.id); push(item, { op: !old ? 'added' : old.label === x.label ? 'unchanged' : 'updated', kind: 'Dropdown option', module: mName(o.moduleId), target: fName(o.moduleId, o.fieldId), property: 'Option', before: old?.label ?? '', after: x.label ?? x.id }) }
            for (const x of was) if (!will.some((y) => y.id === x.id)) push(item, { op: 'removed', kind: 'Dropdown option', module: mName(o.moduleId), target: fName(o.moduleId, o.fieldId), property: 'Option', before: x.label ?? x.id, after: '', warning: 'Records that use this option keep the old value, which is no longer in the list.' })
            continue
          }
          const show = (x: unknown) => (k === 'type' ? (x ? typeName(String(x)) : '') : k === 'relation' ? (x ? `Link to ${mName((x as { moduleId: string }).moduleId)}` : '') : k === 'expression' && typeof x === 'string' ? formula(o.moduleId, x) : plain(x))
          push(item, { op: 'updated', kind: k === 'relation' ? 'Relationship' : k === 'expression' ? 'Calculation' : 'Field', module: mName(o.moduleId), target: fName(o.moduleId, o.fieldId), property: words(k), before: show(cur?.[k]), after: show(v), ...(k === 'type' ? { warning: 'Saved values are kept as they are.' } : {}) })
        }
        break
      }
      case 'field.delete': push(item, { op: 'removed', kind: 'Field', module: mName(o.moduleId), target: fName(o.moduleId, o.fieldId), property: 'Type', before: typeName(String(fieldOf(o.moduleId, o.fieldId)?.type ?? 'field')), after: '', warning: 'The field disappears from forms, views and dashboards that use it.' }); break
      case 'module.update':
        for (const [k, v] of Object.entries(o.patch)) if (v !== undefined) push(item, { op: k === 'archived' && v === true ? 'removed' : 'updated', kind: 'Module', module: mName(o.moduleId), target: mName(o.moduleId), property: words(k), before: plain((mods.get(o.moduleId) as Any | undefined)?.[k]), after: plain(v), ...(k === 'archived' && v === true ? { warning: 'The module leaves the menu. Its records are kept and it can be brought back.' } : {}) })
        break
      case 'module.clone': push(item, { op: 'added', kind: 'Module', module: o.name, target: o.name, property: 'Copied from', before: '', after: `${mName(o.moduleId)} (structure only)` }); break
      case 'form.create':
        push(item, { op: 'added', kind: 'Form', module: mName(o.form.moduleId), target: o.form.name, property: 'Fields', before: '', after: o.form.fieldIds.map((f) => fName(o.form.moduleId, f)).join(', ') })
        others(item, { op: 'added', kind: 'Form', module: mName(o.form.moduleId), target: o.form.name, before: '' }, o.form.moduleId, o.form as Any, ['name', 'moduleId', 'fieldIds']); break
      case 'view.create':
        push(item, { op: 'added', kind: 'View', module: mName(o.view.moduleId), target: o.view.name, property: 'Layout', before: '', after: words(o.view.type) })
        if (o.view.groupByFieldId) push(item, { op: 'added', kind: 'View', module: mName(o.view.moduleId), target: o.view.name, property: 'Grouped by', before: '', after: fName(o.view.moduleId, o.view.groupByFieldId) })
        others(item, { op: 'added', kind: 'View', module: mName(o.view.moduleId), target: o.view.name, before: '' }, o.view.moduleId, o.view as Any, ['name', 'moduleId', 'type', 'groupByFieldId'])
        break
      case 'pipeline.create':
        push(item, { op: 'added', kind: 'Pipeline', module: mName(o.pipeline.moduleId), target: o.pipeline.name, property: 'Stages', before: '', after: (fieldOf(o.pipeline.moduleId, o.pipeline.stageFieldId)?.options ?? []).map((x) => x.label ?? x.id).join(' → ') || fName(o.pipeline.moduleId, o.pipeline.stageFieldId) })
        others(item, { op: 'added', kind: 'Pipeline', module: mName(o.pipeline.moduleId), target: o.pipeline.name, before: '' }, o.pipeline.moduleId, o.pipeline as Any, ['name', 'moduleId', 'stageFieldId']); break
      case 'dashboard.create':
        push(item, { op: 'added', kind: 'Dashboard', module: '', target: o.dashboard.name, property: 'Name', before: '', after: o.dashboard.name })
        for (const w of o.dashboard.widgets as Any[]) {
          const base = { op: 'added' as const, kind: 'Widget', module: mName(w.moduleId), target: String(w.title), before: '' }
          push(item, { ...base, property: words(String(w.engineWidget?.type??w.type)), after: widgetText(w) })
          others(item, base, w.moduleId, w, ['title', 'type', 'moduleId', 'agg', 'fieldId', 'w', 'h', 'color', 'icon'])
        }
        break
      case 'workflow.create': {
        const w = o.workflow as Any
        const base = { op: 'added' as const, kind: 'Workflow', module: mName(w.moduleId), target: String(w.name), before: '' }
        push(item, { ...base, property: 'Starts when', after: `${words(String(w.trigger?.type ?? ''))}${w.trigger?.fieldId ? `: ${fName(w.moduleId, w.trigger.fieldId)}` : ''}${w.trigger?.value !== undefined ? ` is ${value(w.moduleId, w.trigger.fieldId, w.trigger.value)}` : ''}` })
        for (const c of (w.conditions ?? []) as Any[]) push(item, { ...base, property: 'Only if', after: `${fName(w.moduleId, c.fieldId)} ${words(String(c.op)).toLowerCase()} ${value(w.moduleId, c.fieldId, c.value)}`.trim() })
        for (const a of (w.actions ?? []) as Any[]) push(item, { ...base, property: words(String(a.type)), after: tell(w.moduleId, { ...a, type: undefined }) || 'Runs' })
        push(item, { ...base, property: 'Switched on', after: o.activateOnApproval?'Yes, when approved in chat':'No, it is created switched off' })
        break
      }
      case 'workflow.enable': { const w = thing('workflow', o.workflowId); push(item, { op: 'updated', kind: 'Workflow', module: mName(w?.moduleId as string | undefined), target: w?.name ?? words(o.workflowId), property: 'Switched on', before: o.enabled ? 'No' : 'Yes', after: o.enabled ? 'Yes' : 'No', ...(o.enabled ? { warning: 'It starts running as soon as this is applied.' } : {}) }); break }
      case 'object.update': {
        const x = thing(o.kind, o.objectId)
        const m = x?.moduleId as string | undefined
        for (const [k, v] of Object.entries(o.patch)) {
          // widgets one by one, like the options of a dropdown: which are new, which change, which go
          if (k === 'widgets' && Array.isArray(v)) {
            const was = (x?.widgets as Any[] | undefined) ?? []
            // everything a widget is set to except where it sits and its colour, so a changed period or grouping is never called unchanged
            const full = (w: Any | undefined) => (w ? [words(String(w.engineWidget?.type??w.type)), widgetText(w), tell(w.moduleId, { ...w, id: undefined, title: undefined, type: undefined, moduleId: undefined, agg: undefined, fieldId: undefined, order: undefined, w: undefined, h: undefined, color: undefined, icon: undefined })].filter(Boolean).join(' · ') : '')
            for (const w of v as Any[]) { const old = was.find((y) => y.id === w.id); const before = full(old), after = full(w); push(item, { op: !old ? 'added' : before === after && old.title === w.title ? 'unchanged' : 'updated', kind: 'Widget', module: mName(w.moduleId), target: String(w.title ?? old?.title ?? w.id), property: old && old.title !== w.title ? `Was “${old.title}”` : 'Shows', before, after }) }
            for (const [index,w] of (v as Any[]).entries()) {const oldIndex=was.findIndex(y=>y.id===w.id);if(oldIndex<0)continue;const old=was[oldIndex];const describe=(q:Any,n:number)=>`Position ${n+1} · ${q.engineWidget?.layout?.w??q.w??1} × ${q.engineWidget?.layout?.h??q.h??1}`;const before=describe(old,oldIndex),after=describe(w,index);if(before!==after)push(item,{op:'updated',kind:'Widget',module:'',target:String(w.title??w.id),property:'Layout',before,after})}
            for (const w of was) if (!(v as Any[]).some((y) => y.id === w.id)) push(item, { op: 'removed', kind: 'Widget', module: mName(w.moduleId), target: String(w.title), property: 'Shows', before: full(w), after: '' })
            continue
          }
          push(item, { op: 'updated', kind: words(o.kind), module: mName(m), target: x?.name ?? words(o.objectId), property: words(k), before: tell(m, x?.[k]), after: tell(m, v) || 'Empty' })
        }
        break
      }
      case 'object.delete': { const x = thing(o.kind, o.objectId); push(item, { op: 'removed', kind: words(o.kind), module: mName(x?.moduleId as string | undefined), target: x?.name ?? words(o.objectId), property: 'Name', before: x?.name ?? words(o.objectId), after: '', warning: `This ${o.kind} is removed.` }); break }
      case 'object.clone': push(item, { op: 'added', kind: words(o.kind), module: '', target: o.name, property: 'Copied from', before: '', after: thing(o.kind, o.objectId)?.name ?? words(o.objectId) }); break
      case 'dataflow.create':
        flowRows(item, { op: 'added', kind: 'Data flow', module: mName(o.flow.target.objectId), target: String(o.flow.name), before: '' }, o.flow as Any)
        push(item, { op: 'added', kind: 'Data flow', module: mName(o.flow.target.objectId), target: String(o.flow.name), property: 'Switched on', before: '', after: 'No, it is created switched off' })
        break
      case 'dataflow.update': {
        const f = o.flow as Any
        const base = { op: 'updated' as const, kind: 'Data flow', module: mName(f.target?.objectId), target: flowName(o), before: 'Current version', warning: 'It stays switched off until it is activated again.' }
        if (f.name) push(item, { ...base, property: 'Name', after: String(f.name) })
        flowRows(item, base, f)
        break
      }
      case 'dataflow.delete': push(item, { op: 'removed', kind: 'Data flow', module: '', target: flowName(o), property: 'Name', before: flowName(o), after: '', warning: 'The data flow stops working.' }); break
      case 'dataflow.activate': push(item, { op: 'updated', kind: 'Data flow', module: '', target: flowName(o), property: 'Switched on', before: 'No', after: 'Yes', warning: 'It starts changing records as soon as this is applied.' }); break
      case 'dataflow.restore': push(item, { op: 'updated', kind: 'Data flow', module: '', target: flowName(o), property: 'Version', before: 'Current', after: o.version ? `Version ${o.version}` : 'Previous version', warning: 'It stays switched off until it is activated again.' }); break
      case 'records.bulk': {
        if (o.recordId) {
          const row = { op: 'updated' as const, kind: 'Record', module: mName(o.moduleId), target: o.recordLabel ?? 'One record' }
          for (const [k, v] of Object.entries(o.set ?? {})) push(item, { ...row, property: fName(o.moduleId, k), before: value(o.moduleId, k, o.was?.[k]), after: value(o.moduleId, k, v) })
          if (o.replace) push(item, { ...row, property: fName(o.moduleId, o.replace.fieldId), before: plain(o.was?.[o.replace.fieldId]), after: plain(o.was?.[o.replace.fieldId]).split(o.replace.find).join(o.replace.with) })
          break
        }
        const which = o.where.length ? o.where.map((w) => `${fName(o.moduleId, w.field)} ${words(w.op).toLowerCase()} ${value(o.moduleId, w.field, w.value)}`.trim()).join(' and ') : 'All records'
        const warning = 'The records that match when this is applied are the ones changed.'
        if (o.action !== 'update') push(item, { op: o.action === 'archive' ? 'removed' : 'updated', kind: 'Record', module: mName(o.moduleId), target: which, property: 'Archived', before: o.action === 'archive' ? 'No' : 'Yes', after: o.action === 'archive' ? 'Yes' : 'No', warning })
        for (const [k, v] of Object.entries(o.set ?? {})) push(item, { op: 'updated', kind: 'Record', module: mName(o.moduleId), target: which, property: fName(o.moduleId, k), before: 'Current values', after: value(o.moduleId, k, v), warning })
        if (o.replace) push(item, { op: 'updated', kind: 'Record', module: mName(o.moduleId), target: which, property: fName(o.moduleId, o.replace.fieldId), before: `“${o.replace.find}”`, after: `“${o.replace.with}”`, warning })
        break
      }
      case 'records.dedupe': push(item, { op: 'removed', kind: 'Record', module: mName(o.moduleId), target: `Records with the same ${fName(o.moduleId, o.matchFieldId)}`, property: 'Merged', before: 'Separate records', after: 'One record, the oldest', warning: 'The other copies are archived.' }); break
      case 'records.create': {
        const title = mods.get(o.moduleId)?.fields[0]?.id
        for (const r of o.records) {
          const name = plain((title && r.values[title]) ?? Object.values(r.values)[0]) || 'New record'
          for (const [k, v] of Object.entries(r.values)) push(`${item}/${r.id}`, { op: 'added', kind: 'Record', module: mName(o.moduleId), target: name, property: fName(o.moduleId, k), before: '', after: value(o.moduleId, k, v) })
        }
        break
      }
    }
  }
  return rows
}

const OUT = /^(send|email|reply|book|create_meeting|schedule|cancel_meeting)/
/** a signed change to records, or a message: who it goes to, what it says and through which service, word for word */
export function rowsFromApproval(a: Pick<PendingApproval, 'capability' | 'preview' | 'args'>): ChangeRow[] {
  return a.preview.items.flatMap((i) => {
    const op: ChangeOp = i.destructive ? 'removed' : i.tool === 'create_record' || i.external ? 'added' : 'updated'
    const kind = i.external || OUT.test(i.tool) ? 'Message' : 'Record'
    const view = approvalItemView(i, a.args)
    const module = i.external ? (view.email ? view.service || 'Email' : String((a.args as Any).server ?? 'Outside service')) : plain((i as Any).module)
    const warning = i.external ? 'This leaves Zedue as soon as it is approved, and may not be reversible.' : i.destructive ? 'It goes to the trash and can be restored from there.' : undefined
    const list = view.rows.length ? view.rows : [{ label: 'Action', before: '', after: view.title }]
    return list.map((c, n): ChangeRow => ({ id: `${i.id}#${n}`, item: i.id, op: !i.external && op === 'updated' && c.before === c.after ? 'unchanged' : op, kind, module, target: view.title, property: c.label, before: i.external || op === 'added' ? '' : c.before, after: c.after, ...(warning ? { warning } : {}) }))
  })
}

/** things, not values: a record with six filled fields is one created record */
export function countRows(rows: readonly ChangeRow[], skipped = 0): ChangeCounts {
  const byItem = new Map<string, Set<ChangeOp>>()
  for (const r of rows) byItem.set(r.item, (byItem.get(r.item) ?? new Set()).add(r.op))
  const c: ChangeCounts = { total: 0, created: 0, updated: 0, deleted: 0, skipped }
  for (const ops of byItem.values()) {
    if (ops.size === 1 && ops.has('unchanged')) continue
    c.total++
    // one edit can add an option and remove another: it changes something that exists
    if (ops.size === 1 && ops.has('added')) c.created++
    else if (ops.size === 1 && ops.has('removed')) c.deleted++
    else c.updated++
  }
  return c
}

/** a short sample with one row of every item first, and anything that removes or warns before the rest */
export function sampleRows(rows: readonly ChangeRow[], max = 8): ChangeRow[] {
  const weight = (r: ChangeRow) => (r.op === 'removed' ? 0 : r.warning ? 1 : 2)
  const first = new Set<string>()
  const lead: ChangeRow[] = [], rest: ChangeRow[] = []
  for (const r of rows) (first.has(r.item) ? rest : lead).push(r), first.add(r.item)
  lead.sort((a, b) => weight(a) - weight(b))
  return [...lead, ...rest].slice(0, max)
}
/** every different warning, with how many things it is about: never cut short by the sample */
export function warningsOf(rows: readonly ChangeRow[]): { text: string; items: string[] }[] {
  const by = new Map<string, Set<string>>()
  for (const r of rows) if (r.warning) by.set(r.warning, (by.get(r.warning) ?? new Set()).add(r.target))
  return [...by].map(([text, items]) => ({ text, items: [...items] }))
}

export interface RowQuery { search?: string; op?: ChangeOp | 'all'; kind?: string; module?: string; sort?: { by: 'op' | 'kind' | 'module' | 'target' | 'property' | 'before' | 'after'; dir: 1 | -1 }; group?: 'none' | 'module' | 'op' }
export function queryRows(rows: readonly ChangeRow[], q: RowQuery): ChangeRow[] {
  const s = q.search?.trim().toLowerCase()
  const out = rows.filter((r) => (!q.op || q.op === 'all' || r.op === q.op) && (!q.kind || q.kind === 'all' || r.kind === q.kind) && (!q.module || q.module === 'all' || r.module === q.module) && (!s || [r.kind, r.module, r.target, r.property, r.before, r.after].some((x) => x.toLowerCase().includes(s))))
  const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  const by = q.sort
  const key = q.group === 'module' ? 'module' : q.group === 'op' ? 'op' : null
  if (!by && !key) return out
  return out.map((r, i) => ({ r, i })).sort((a, b) => (key ? cmp(a.r[key], b.r[key]) : 0) || (by ? by.dir * cmp(a.r[by.by], b.r[by.by]) : 0) || a.i - b.i).map((x) => x.r)
}
