import { ACTION_REGISTRY, SUPPORTED_TRIGGERS } from '#/genius/registry'
import { resolveField } from '#/genius/service/salvage'
import { catalogFor, type ShapeModule } from './flowPlan'
import type { SchemaOp } from './schemaOps'

/**
 * Deterministic checks that a plan's operations make sense for the modules they touch, run BEFORE a plan is offered. They look at what each
 * operation actually says (which field a trigger watches, which value a condition compares, which field a dashboard widget adds up), not
 * at whether an operation exists. Where a label can safely be turned into the stored id (a field label, a dropdown option label) it is;
 * anything else is returned as a precise problem the owning specialist is shown.
 */
type Obj = Record<string, any>
export interface SemanticIssue { opId: string; code: 'proposal_semantic'; message: string }

const FILTER_OPS = new Set(['equals', 'not_equals', 'contains', 'not_contains', 'greater', 'less', 'empty', 'not_empty'])
const NUMERIC = new Set(['number', 'currency', 'percentage', 'rating'])
const CHOICE = new Set(['dropdown', 'radio'])
const FIELD_ACTIONS = new Set(['update_record', 'change_status', 'assign_user', 'add_tag'])

type Cat = ReturnType<typeof catalogFor>
const fieldOf = (cat: Cat, moduleId: string, fieldId: string | undefined) => (fieldId ? cat.field({ objectId: moduleId, fieldId }) : undefined)

/** a field reference that may be a label or a near name, as the real field id when exactly one field is meant */
function bindField(cat: Cat, moduleId: string, ref: string | undefined): { id?: string; note?: string } {
  if (!ref) return {}
  const obj = cat.object(moduleId)
  if (!obj || cat.field({ objectId: moduleId, fieldId: ref })) return { id: ref }
  const hit = resolveField(ref, obj.fields as unknown as Obj[], obj.name)
  return hit ? { id: hit.id, note: `"${ref}" is the existing field "${hit.id}" of ${obj.name}` } : {}
}
const optionId = (f: { options?: { id: string; label: string }[] } | undefined, v: unknown) => {
  if (!f?.options || typeof v !== 'string') return v
  return (f.options.find((o) => o.id === v) ?? f.options.find((o) => o.label.toLowerCase() === v.toLowerCase()))?.id ?? v
}

export function normalizeConfigOps(ops: SchemaOp[], modules: ShapeModule[]): { ops: SchemaOp[]; notes: string[] } {
  const cat = catalogFor(modules, ops)
  const notes: string[] = []
  const out = ops.map((o) => {
    if (o.op === 'workflow.create') {
      const w = structuredClone(o.workflow) as Obj
      const m = w.moduleId as string
      if (w.trigger?.fieldId) { const b = bindField(cat, m, w.trigger.fieldId); if (b.id) { w.trigger.fieldId = b.id; if (b.note) notes.push(b.note) } if (w.trigger.value !== undefined) w.trigger.value = optionId(fieldOf(cat, m, w.trigger.fieldId), w.trigger.value) }
      w.conditions = (Array.isArray(w.conditions) ? w.conditions : []).map((c: Obj, i: number) => {
        const ref = c.fieldId ?? c.field
        const b = bindField(cat, m, ref)
        const f = fieldOf(cat, m, b.id ?? ref)
        if (b.note) notes.push(b.note)
        return { id: c.id ?? `c${i + 1}`, fieldId: b.id ?? ref, op: c.op, ...(c.value !== undefined ? { value: Array.isArray(c.value) ? c.value.map((x: unknown) => optionId(f, x)) : optionId(f, c.value) } : {}) }
      })
      w.actions = (Array.isArray(w.actions) ? w.actions : []).map((a: Obj, i: number) => {
        const t = (a.type ?? a.kind) as string
        const target = t === 'create_record' ? (a.moduleId as string) : m
        const b = bindField(cat, target, a.fieldId ?? a.field)
        const f = fieldOf(cat, target, b.id ?? a.fieldId ?? a.field)
        if (b.note) notes.push(b.note)
        const act: Obj = { id: a.id ?? `a${i + 1}`, ...a, type: t }
        delete act.kind; delete act.field
        if (FIELD_ACTIONS.has(t)) act.fieldId = b.id ?? a.fieldId ?? a.field
        if (a.value !== undefined) act.value = optionId(f, a.value)
        return act
      })
      return { ...o, workflow: w } as SchemaOp
    }
    return o
  })
  return { ops: out, notes }
}

export function semanticIssues(ops: SchemaOp[], modules: ShapeModule[]): SemanticIssue[] {
  const cat = catalogFor(modules, ops)
  const issues: SemanticIssue[] = []
  const bad = (opId: string, message: string) => issues.push({ opId, code: 'proposal_semantic', message: `${message} Nothing was changed.` })
  for (const o of ops) {
    if (o.op === 'workflow.create') {
      const w = o.workflow as Obj
      const m = w.moduleId as string
      if (!cat.object(m)) continue // an unknown module is reported by the structural check
      const t = w.trigger?.type as string
      if (!(t in SUPPORTED_TRIGGERS) || !SUPPORTED_TRIGGERS[t as keyof typeof SUPPORTED_TRIGGERS].supported) bad(o.id, `The automation "${w.name}" uses a trigger this app cannot run (${t}). Use one of: ${Object.entries(SUPPORTED_TRIGGERS).filter(([, v]) => v.supported).map(([k]) => k).join(', ')}.`)
      if ((t === 'field_changed' || t === 'status_changed') && !w.trigger?.fieldId) bad(o.id, `The automation "${w.name}" watches a field change but names no field.`)
      if (w.trigger?.fieldId && w.trigger.value!==undefined) {
        const f=fieldOf(cat,m,w.trigger.fieldId)
        if(f&&CHOICE.has(f.type)&&!f.options?.some(x=>x.id===w.trigger.value))bad(o.id,`The trigger of "${w.name}" is set to an unknown option of ${f.label}.`)
      }
      if (w.trigger?.fieldId && !fieldOf(cat, m, w.trigger.fieldId)) bad(o.id, `The automation "${w.name}" watches ${m}.${w.trigger.fieldId}, which does not exist. Fields of ${m}: ${cat.object(m)!.fields.map((f) => f.id).join(', ')}.`)
      for (const c of (w.conditions ?? []) as Obj[]) {
        const f = fieldOf(cat, m, c.fieldId)
        if (!f) { bad(o.id, `A condition of "${w.name}" tests ${m}.${c.fieldId}, which does not exist.`); continue }
        if (!FILTER_OPS.has(c.op)) bad(o.id, `A condition of "${w.name}" uses the operator "${c.op}", which does not exist. Use one of: ${[...FILTER_OPS].join(', ')}.`)
        if (CHOICE.has(f.type) && typeof c.value === 'string' && !f.options?.some((x) => x.id === c.value)) bad(o.id, `A condition of "${w.name}" compares ${f.label} to "${c.value}", which is not one of its options (${f.options?.map((x) => x.id).join(', ')}).`)
        if ((c.op === 'greater' || c.op === 'less') && !NUMERIC.has(f.type) && f.type !== 'date' && f.type !== 'datetime') bad(o.id, `A condition of "${w.name}" uses greater/less on ${f.label} (${f.type}), which is not a number or date.`)
      }
      for (const a of (w.actions ?? []) as Obj[]) {
        if (!(a.type in ACTION_REGISTRY)) { bad(o.id, `The automation "${w.name}" uses the action "${a.type}", which does not exist. Use one of: ${Object.keys(ACTION_REGISTRY).join(', ')}.`); continue }
        if (FIELD_ACTIONS.has(a.type)) {
          const f = fieldOf(cat, m, a.fieldId)
          if (!f) { bad(o.id, `The action ${a.type} of "${w.name}" writes ${m}.${a.fieldId ?? '(no field)'}, which does not exist.`); continue }
          if (CHOICE.has(f.type) && typeof a.value === 'string' && !f.options?.some((x) => x.id === a.value)) bad(o.id, `The action ${a.type} of "${w.name}" sets ${f.label} to "${a.value}", which is not one of its options (${f.options?.map((x) => x.id).join(', ')}).`)
        }
        if (a.type === 'create_record') {
          if (!a.moduleId || !cat.object(a.moduleId)) bad(o.id, `The action create_record of "${w.name}" targets ${a.moduleId ?? '(no module)'}, which does not exist.`)
          else for (const [k, template] of Object.entries((a.values ?? {}) as Obj)) {
            if (!fieldOf(cat,a.moduleId,k)) bad(o.id,`The action create_record of "${w.name}" sets ${a.moduleId}.${k}, which does not exist.`)
            if(typeof template === 'string')for(const match of template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
              const source = match[1].trim()
              if (!['today','now','id','title','module','value'].includes(source)&&!fieldOf(cat,m,source)) bad(o.id,`The create-record mapping in "${w.name}" uses source field "${source}" which does not exist in the triggering module.`)
            }
          }
        }
      }
    }
    if (o.op === 'dashboard.create') {
      for (const w of o.dashboard.widgets as Obj[]) {
        if (!w.moduleId || !cat.object(w.moduleId)) continue
        if (w.fieldId && !fieldOf(cat, w.moduleId, w.fieldId)) bad(o.id, `The widget "${w.title}" uses ${w.moduleId}.${w.fieldId}, which does not exist. Fields of ${w.moduleId}: ${cat.object(w.moduleId)!.fields.map((f) => f.id).join(', ')}.`)
        const f = fieldOf(cat, w.moduleId, w.fieldId)
        if (f && (w.agg === 'sum' || w.agg === 'avg') && !NUMERIC.has(f.type) && f.type !== 'formula') bad(o.id, `The widget "${w.title}" adds up ${f.label}, which is ${f.type}, not a number.`)
      }
    }
    if (o.op === 'pipeline.create') {
      const f = fieldOf(cat, o.pipeline.moduleId, o.pipeline.stageFieldId)
      if (f && !CHOICE.has(f.type)) bad(o.id, `The pipeline "${o.pipeline.name}" uses ${f.label} (${f.type}) as its stage field; a stage field must be a dropdown.`)
    }
    if (o.op === 'view.create' && o.view.groupByFieldId) {
      const f = fieldOf(cat, o.view.moduleId, o.view.groupByFieldId)
      if (f && o.view.type === 'kanban' && !CHOICE.has(f.type)) bad(o.id, `The board "${o.view.name}" groups by ${f.label} (${f.type}); a board groups by a dropdown.`)
    }
  }
  return issues
}
