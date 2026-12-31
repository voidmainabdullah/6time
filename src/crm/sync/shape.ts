import { defaultPublicSettings, emptyViewConfig } from '#/services/defaults'
import type { Filter } from '#/types'

/**
 * Genius plans write forms, views and dashboards in the words of its operations (`fieldIds`, `filters`, `sort`, `groupByFieldId`); the
 * screens read `sections`, `config` and `groupBy`. Without this a pipeline asked "choose a field to group by", a "Won deals" view showed
 * every deal and a form showed every field. A setting in the plan's words is the newest one: it replaces the screen's own and is dropped.
 */
type Any = Record<string, any>
const list = (v: unknown): Any[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : [])
const OPS: Record<string, string> = { eq: 'equals', is: 'equals', neq: 'not_equals', gt: 'greater', lt: 'less', is_empty: 'empty', is_not_empty: 'not_empty' }
const filters = (v: unknown): Filter[] => list(v).flatMap((f, i) => {
  const fieldId = f.fieldId ?? f.field
  return typeof fieldId === 'string' ? [{ id: String(f.id ?? `flt_${i}`), fieldId, op: OPS[f.op] ?? f.op ?? 'equals', ...(f.value !== undefined ? { value: f.value } : {}) } as Filter] : []
})
const TYPES: Record<string, string> = { number: 'metric', kpi: 'metric', donut: 'pie', doughnut: 'pie', area: 'line', column: 'bar' }

function view(doc: Any): Any {
  const { filters: f, sort, sorts, groupByFieldId, stageFieldId, fieldIds, hiddenFieldIds, pipeline: _p, ...rest } = doc
  const group = groupByFieldId ?? stageFieldId
  const order = Array.isArray(sorts) ? sorts : sort
  return {
    order: 0, type: 'table', ...rest,
    config: {
      ...emptyViewConfig(), ...(doc.config ?? {}),
      // an empty list next to a config of its own is only the default the plan was saved with
      ...(Array.isArray(f) && (f.length || !doc.config) ? { filters: filters(f) } : {}),
      ...(Array.isArray(order) && (order.length || !doc.config) ? { sorts: list(order).map((s, i) => ({ id: String(s.id ?? `srt_${i}`), fieldId: s.fieldId ?? s.field, dir: s.dir === 'desc' ? 'desc' : 'asc' })) } : {}),
      ...(group ? { groupBy: group } : {}),
      ...(Array.isArray(fieldIds) ? { fieldOrder: fieldIds } : {}),
      ...(Array.isArray(hiddenFieldIds) ? { hiddenFieldIds } : {}),
    },
  }
}

function form(doc: Any): Any {
  const { fieldIds, published, ...rest } = doc
  return {
    submitLabel: 'Save', ...rest,
    sections: Array.isArray(fieldIds) && !Array.isArray(doc.sections) ? [{ id: `sec_${doc.id}`, title: '', columns: 1, items: fieldIds.map((fieldId: string) => ({ fieldId })) }] : (doc.sections ?? []),
    public: { ...defaultPublicSettings(String(doc.name ?? 'Form')), ...(doc.public ?? {}), ...(typeof published === 'boolean' ? { enabled: published } : {}) },
  }
}

const widget = (w: Any): Any => {
  const { groupByFieldId, dateFieldId, ...rest } = w
  return {
    agg: 'count', dateRange: 'all', w: 1, h: 1, ...rest, type: TYPES[w.type] ?? w.type, filters: filters(w.filters),
    ...(groupByFieldId ? { groupBy: groupByFieldId } : {}), ...(dateFieldId ? { dateField: dateFieldId } : {}),
  }
}

/** a saved object in the shape the screens read; anything already in that shape comes back the same */
export function appObject<T>(kind: string, doc: T): T {
  const d = doc as Any
  if (kind === 'view') return view(d) as T
  if (kind === 'form') return form(d) as T
  if (kind === 'dashboard') return { ...d, widgets: list(d.widgets).map(widget) } as T
  if (kind === 'workflow') return { ...d, enabled: d.enabled === true, conditions: list(d.conditions), actions: list(d.actions) } as T
  return doc
}
