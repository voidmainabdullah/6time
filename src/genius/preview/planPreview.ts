import type { ConfigModel } from '#/genius/config/model'
import type { SchemaOp } from '#/server/genius/schemaOps'
import { appObject } from '#/crm/sync/shape'
import type { Dashboard, Field, Form, Module, View, Workflow } from '#/types'

/**
 * A waiting plan drawn on top of the project, for the preview only. The result lives in the preview frame's memory: nothing here is
 * saved, and the marks that say "new" or "updated" are data beside the design, never part of it.
 */
export type MarkKind = 'new' | 'updated' | 'removed'
export interface ChangeMark {
  /** stable: the plan and the operation it comes from, so the same change never announces itself twice */
  id: string
  change: MarkKind
  kind: 'module' | 'field' | 'form' | 'view' | 'widget'
  moduleId?: string
  targetId: string
  label: string
}

const EPOCH = '1970-01-01T00:00:00.000Z'
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
const toField = (f: Record<string, unknown>, order: number): Field => ({ width: 'full', order, name: slug(String(f.label ?? f.id)), ...f }) as unknown as Field
const newModule = (ws: string, m: { id: string; name: string; fields: Record<string, unknown>[] }, order: number): Module => ({ icon: 'Box', color: '#3b82f6', visible: true, archived: false, order, createdAt: EPOCH, updatedAt: EPOCH, ...m, workspaceId: ws, fields: m.fields.map((f, i) => toField(f, i)) }) as unknown as Module

export function planPreview(cfg: ConfigModel, ops: readonly unknown[], planId: string): { config: ConfigModel; marks: ChangeMark[] } {
  const ws = cfg.workspaceId
  const c: ConfigModel = { ...cfg, modules: [...cfg.modules], forms: [...cfg.forms], views: [...cfg.views], dashboards: [...cfg.dashboards], workflows: [...cfg.workflows] }
  const marks: ChangeMark[] = []
  const made = new Set<string>()
  const mark = (o: SchemaOp, m: Omit<ChangeMark, 'id'>) => marks.push({ id: `${planId}:${o.id}:${m.kind}:${m.targetId}`, ...m })
  const edit = (id: string, f: (m: Module) => Module) => { c.modules = c.modules.map((m) => (m.id === id ? f(m) : m)) }
  const find = (id: string) => c.modules.find((m) => m.id === id)
  // the preview draws one overview: the dashboard that changes is the one to look at
  const front = (d: Dashboard) => { c.dashboards = [d, ...c.dashboards.filter((x) => x.id !== d.id)] }
  const addField = (o: SchemaOp, moduleId: string, f: Record<string, unknown>) => {
    const m = find(moduleId)
    if (!m || m.fields.some((x) => x.id === f.id)) return
    edit(moduleId, (x) => ({ ...x, fields: [...x.fields, toField(f, x.fields.length)] }))
    // the field of a module that is itself new is not marked on its own: the module is
    if (!made.has(moduleId)) mark(o, { change: 'new', kind: 'field', moduleId, targetId: String(f.id), label: String(f.label ?? f.id) })
  }
  for (const o of ops as SchemaOp[]) {
    switch (o.op) {
      case 'module.create':
        if (find(o.module.id)) break
        c.modules.push(newModule(ws, o.module as never, c.modules.length)); made.add(o.module.id)
        mark(o, { change: 'new', kind: 'module', moduleId: o.module.id, targetId: o.module.id, label: o.module.name })
        break
      case 'module.clone': {
        const src = find(o.moduleId)
        if (!src || find(o.newId)) break
        c.modules.push({ ...src, id: o.newId, name: o.name, order: c.modules.length }); made.add(o.newId)
        mark(o, { change: 'new', kind: 'module', moduleId: o.newId, targetId: o.newId, label: o.name })
        break
      }
      case 'module.update': {
        if (!find(o.moduleId)) break
        const { archived, ...patch } = o.patch
        // a module that will be archived stays visible here, marked as going away
        edit(o.moduleId, (m) => ({ ...m, ...patch, ...(archived === false ? { archived: false } : {}) }))
        mark(o, { change: archived ? 'removed' : 'updated', kind: 'module', moduleId: o.moduleId, targetId: o.moduleId, label: find(o.moduleId)!.name })
        break
      }
      case 'field.add': addField(o, o.moduleId, o.field); break
      case 'formula.create': addField(o, o.moduleId, { ...o.field, type: 'formula', formula: o.field.expression, readOnly: true }); break
      case 'field.update': {
        const had = find(o.moduleId)?.fields.find((f) => f.id === o.fieldId)
        if (!had) break
        edit(o.moduleId, (m) => ({ ...m, fields: m.fields.map((f) => (f.id === o.fieldId ? ({ ...f, ...o.patch, ...(o.patch.relation ? { relation: { ...f.relation, ...o.patch.relation } } : {}) } as Field) : f)) }))
        mark(o, { change: 'updated', kind: 'field', moduleId: o.moduleId, targetId: o.fieldId, label: o.patch.label ?? had.label })
        break
      }
      case 'field.delete': { const had = find(o.moduleId)?.fields.find((f) => f.id === o.fieldId); if (had) mark(o, { change: 'removed', kind: 'field', moduleId: o.moduleId, targetId: o.fieldId, label: had.label }); break }
      case 'form.create':
        if (c.forms.some((f) => f.id === o.form.id)) break
        c.forms.push(appObject('form', { ...o.form, workspaceId: ws, published:false, createdAt: EPOCH, updatedAt: EPOCH }) as unknown as Form)
        mark(o, { change: 'new', kind: 'form', moduleId: o.form.moduleId, targetId: o.form.id, label: o.form.name })
        break
      case 'view.create': case 'pipeline.create': {
        const v = o.op === 'view.create' ? { ...o.view, groupBy: o.view.groupByFieldId } : { ...o.pipeline, type: 'kanban' as const, groupBy: o.pipeline.stageFieldId }
        if (c.views.some((x) => x.id === v.id)) break
        c.views.push({ id: v.id, workspaceId: ws, moduleId: v.moduleId, name: v.name, type: v.type, order: c.views.length, config: { filters: [], sorts: [], hiddenFieldIds: [], fieldOrder: [], columnWidths: {}, ...(v.groupBy ? { groupBy: v.groupBy } : {}) }, createdAt: EPOCH, updatedAt: EPOCH } as unknown as View)
        mark(o, { change: 'new', kind: 'view', moduleId: v.moduleId, targetId: v.id, label: v.name })
        break
      }
      case 'dashboard.create':
        if (c.dashboards.some((d) => d.id === o.dashboard.id)) break
        // the preview draws one overview: the new dashboard is the one to look at
        c.dashboards.unshift({ id: o.dashboard.id, workspaceId: ws, name: o.dashboard.name, createdAt: EPOCH, updatedAt: EPOCH, widgets: o.dashboard.widgets.map((w, i) => ({ w: 1, h: 1, agg: 'count', dateRange: 'all', ...w, filters: [], order: i })) } as unknown as Dashboard)
        for (const w of o.dashboard.widgets) mark(o, { change: 'new', kind: 'widget', targetId: w.id, label: w.title })
        break
      case 'workflow.create':
        c.workflows.push({ ...o.workflow, workspaceId: ws, enabled: false, conditions: [], createdAt: EPOCH, updatedAt: EPOCH } as unknown as Workflow); break
      case 'object.update': {
        if (o.kind === 'dashboard') {
          const d = c.dashboards.find((x) => x.id === o.objectId)
          if (!d) break
          const will = Array.isArray(o.patch.widgets) ? (o.patch.widgets as Dashboard['widgets']) : null
          const shown = will?.map((w, i) => ({ ...(d.widgets.find((x) => x.id === w.id) ?? { w: 1, h: 1, agg: 'count', dateRange: 'all', filters: [] }), ...w, order: i }) as unknown as Dashboard['widgets'][number])
          const gone = will ? d.widgets.filter((w) => !will.some((x) => x.id === w.id)) : []
          for (const w of shown ?? []) {
            const had = d.widgets.find((x) => x.id === w.id)
            if (!had) mark(o, { change: 'new', kind: 'widget', targetId: w.id, label: w.title })
            else if (JSON.stringify({ ...had, order: 0 }) !== JSON.stringify({ ...w, order: 0 })) mark(o, { change: 'updated', kind: 'widget', targetId: w.id, label: w.title })
          }
          for (const w of gone) mark(o, { change: 'removed', kind: 'widget', targetId: w.id, label: w.title })
          front({ ...d, ...(typeof o.patch.name === 'string' ? { name: o.patch.name } : {}), ...(shown ? { widgets: [...shown, ...gone.map((w, i) => ({ ...w, order: shown.length + i }))] } : {}) })
          break
        }
        const { id: _i, workspaceId: _w, enabled: _e, ...patch } = o.patch
        const list = o.kind === 'form' ? c.forms : o.kind === 'view' ? c.views : null
        const had = (list as { id: string; name: string; moduleId: string }[] | null)?.find((x) => x.id === o.objectId)
        if (!had) break
        // only the name is drawn: other parts are listed in Review changes, where every value is shown
        if (typeof patch.name === 'string') { const name = patch.name; if (o.kind === 'form') c.forms = c.forms.map((x) => (x.id === o.objectId ? { ...x, name } : x)); else c.views = c.views.map((x) => (x.id === o.objectId ? { ...x, name } : x)) }
        mark(o, { change: 'updated', kind: o.kind as 'form' | 'view', moduleId: had.moduleId, targetId: o.objectId, label: typeof patch.name === 'string' ? patch.name : had.name })
        break
      }
      case 'object.clone': {
        const copy = <T extends { id: string }>(list: readonly T[]) => { const src = list.find((x) => x.id === o.objectId); return src && !list.some((x) => x.id === o.newId) ? { ...src, id: o.newId, name: o.name } : null }
        if (o.kind === 'dashboard') {
          const d = copy(c.dashboards)
          // widgets of a copy keep their ids, and only the copy is drawn
          if (d) { front(d); for (const w of d.widgets) mark(o, { change: 'new', kind: 'widget', targetId: w.id, label: w.title }) }
        } else if (o.kind === 'form') {
          const f = copy(c.forms)
          if (f) { c.forms.push(f); mark(o, { change: 'new', kind: 'form', moduleId: f.moduleId, targetId: f.id, label: f.name }) }
        } else if (o.kind === 'view') {
          const v = copy(c.views)
          if (v) { c.views.push(v); mark(o, { change: 'new', kind: 'view', moduleId: v.moduleId, targetId: v.id, label: v.name }) }
        }
        break
      }
      case 'object.delete': {
        if (o.kind === 'dashboard') {
          const d = c.dashboards.find((x) => x.id === o.objectId)
          if (d) { front(d); for (const w of d.widgets) mark(o, { change: 'removed', kind: 'widget', targetId: w.id, label: w.title }) }
          break
        }
        const had = ((o.kind === 'form' ? c.forms : o.kind === 'view' ? c.views : []) as { id: string; name: string; moduleId: string }[]).find((x) => x.id === o.objectId)
        if (had) mark(o, { change: 'removed', kind: o.kind as 'form' | 'view', moduleId: had.moduleId, targetId: o.objectId, label: had.name })
        break
      }
    }
  }
  // drawn from the same shape the screens will read once it is saved
  c.dashboards = c.dashboards.map((d) => appObject('dashboard', d))
  return { config: c, marks }
}

/** the page of the preview where the first change can be seen (null: nothing of it is drawn) */
export const pageOfMarks = (marks: readonly ChangeMark[]): string | null => marks.find((m) => m.moduleId)?.moduleId ?? null
