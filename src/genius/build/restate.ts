import type { SchemaOp } from '#/server/genius/schemaOps'
import { LINE, type TopicId } from './discovery'
import { limitsIn, withdrawnLimits } from './planView'

/**
 * What a plan says about itself after it was changed by a message. The choices are compared in the operations before and after: a line is
 * restated only when the operations really differ, so it can neither go stale nor claim a change that was not made.
 */
export interface PlanNotes { confirmed: string[]; assumptions: string[]; limitations: string[] }
type Field = { id: string; label: string; type: string; currency?: string; options?: { id: string; label?: string }[] }

const fieldsOf = (ops: SchemaOp[]) => ops.flatMap((o): Field[] => (o.op === 'module.create' ? (o.module.fields as Field[]) : o.op === 'field.add' || o.op === 'formula.create' ? [o.field as unknown as Field] : []))
const list = (xs: (string | undefined)[], sep = ', ') => [...new Set(xs.filter((x): x is string => !!x))].join(sep)

function currencies(ops: SchemaOp[]): string {
  return list([...fieldsOf(ops).map((f) => f.currency), ...ops.map((o) => (o.op === 'field.update' ? (o.patch as { currency?: string }).currency : undefined))])
}
function stages(ops: SchemaOp[]): string {
  const p = ops.find((o) => o.op === 'pipeline.create')
  const inModule = p?.op === 'pipeline.create' ? fieldsOf(ops.filter((o) => (o.op === 'module.create' ? o.module.id : o.op === 'field.add' ? o.moduleId : '') === p.pipeline.moduleId)).find((f) => f.id === p.pipeline.stageFieldId) : undefined
  const field = inModule ?? fieldsOf(ops).find((f) => f.options?.length && /stage|status|pipeline/i.test(`${f.id} ${f.label}`))
  return list((field?.options ?? []).map((x) => x.label ?? x.id), ' > ')
}
const READ: Partial<Record<TopicId, (ops: SchemaOp[]) => string>> = {
  tracks: (ops) => list(ops.map((o) => (o.op === 'module.create' ? o.module.name : undefined))),
  stages: (ops) => stages(ops) || 'none',
  team: (ops) => (fieldsOf(ops).some((f) => f.type === 'user') ? 'records have a person field for their owner' : 'records have no owner field'),
  currency: currencies,
  automations: (ops) => list(ops.map((o) => (o.op === 'workflow.create' ? o.workflow.name : undefined))) || 'none',
}

export function restate(notes: PlanNotes, before: SchemaOp[], after: SchemaOp[], message: string): PlanNotes {
  let { confirmed, assumptions } = notes
  for (const [id, read] of Object.entries(READ) as [TopicId, (ops: SchemaOp[]) => string][]) {
    const now = read(after)
    if (now === read(before)) continue
    const about = (l: string) => l.startsWith(`${LINE[id]}:`)
    if (!confirmed.some(about) && !assumptions.some(about)) continue
    // it follows from what the person asked for now, so it is no longer something Genius assumed
    const line = now ? [`${LINE[id]}: ${now} (changed)`.slice(0, 400)] : []
    assumptions = assumptions.filter((l) => !about(l))
    confirmed = confirmed.some(about) ? confirmed.flatMap((l) => (about(l) ? line : [l])) : [...confirmed, ...line]
  }
  const gone = new Set(withdrawnLimits(message))
  return { confirmed, assumptions, limitations: [...new Set([...notes.limitations.filter((l) => !gone.has(l)), ...limitsIn(message, { edit: true })])] }
}
