import { z } from 'zod'

/**
 * An unfinished design as it is kept for good (migration 1030). Pure: what is remembered next to its revisions, and how the workspace
 * changed since a revision was made. Nothing in here can approve or run anything.
 */
const Line = z.string().max(600)
export const DesignRequirement = z.object({ text: Line, status: z.enum(['accepted', 'rejected']) }).strict()
/** what the page knows about the conversation a design came from */
export const DesignAbout = z.object({
  threadId: z.string().max(60).optional(),
  /** the draft this one continues */
  continues: z.string().max(100).optional(),
  objective: z.string().max(2000).optional(),
  instruction: z.string().max(4000).optional(),
  requirements: z.array(DesignRequirement).max(60).optional(),
  questions: z.array(Line).max(20).optional(),
}).strict()
export type DesignAbout = z.infer<typeof DesignAbout>

const Execution = z.object({ threadId: z.string().max(80), planHash: z.string().max(64).optional(), runId: z.string().max(80).optional(), lifecycle: z.string().max(40), at: z.string().max(40) })
export const DesignState = z.object({
  objective: z.string().default(''),
  requirements: z.array(DesignRequirement).default([]),
  questions: z.array(z.string()).default([]),
  modules: z.array(z.object({ id: z.string(), name: z.string(), fields: z.array(z.string()) })).default([]),
  relationships: z.array(z.string()).default([]),
  workflows: z.array(z.string()).default([]),
  executions: z.array(Execution).default([]),
  /** what was last confirmed by reading it back */
  outcome: z.object({ lifecycle: z.string(), verified: z.boolean(), text: z.string(), at: z.string() }).optional(),
  expiresAt: z.string().optional(),
})
export type DesignState = z.infer<typeof DesignState>

type Row = Record<string, unknown>
const list = (x: unknown): Row[] => (Array.isArray(x) ? (x.filter((v) => v && typeof v === 'object') as Row[]) : [])
const word = (x: unknown) => (typeof x === 'string' ? x : '')

/** the modules, fields, links and automations a design is about, read from the design itself */
export function partsOf(content: unknown): Pick<DesignState, 'modules' | 'relationships' | 'workflows'> {
  const modules = new Map<string, { id: string; name: string; fields: string[] }>()
  const at = (id: string, name = '') => { const m = modules.get(id) ?? { id, name: '', fields: [] }; if (name) m.name = name; modules.set(id, m); return m }
  const relationships: string[] = [], workflows: string[] = []
  const field = (m: string, f: Row) => {
    at(m).fields.push(word(f.label) || word(f.id))
    const to = (f.relation as Row | undefined)?.moduleId
    if (to) relationships.push(`${m}.${word(f.label) || word(f.id)} -> ${word(to)}`)
  }
  if (Array.isArray(content)) {
    for (const o of list(content)) {
      if (o.op === 'module.create') { const m = o.module as Row; at(word(m.id), word(m.name)); for (const f of list(m.fields)) field(word(m.id), f) }
      else if (o.op === 'workflow.create') workflows.push(word((o.workflow as Row).name))
      else if (typeof o.moduleId === 'string') { if (o.field && typeof o.field === 'object') field(o.moduleId, o.field as Row); else at(o.moduleId).fields.push(...(o.fieldId ? [word(o.fieldId)] : [])) }
    }
  } else if (content && typeof content === 'object') {
    const b = content as Row
    for (const m of list(b.modules)) { at(word(m.id), word(m.plural) || word(m.name)); for (const f of list(m.fields)) field(word(m.id), f) }
    for (const r of list(b.relationships)) relationships.push(`${word(r.sourceModuleId)}.${word(r.label)} -> ${word(r.targetModuleId)}`)
    for (const w of list(b.workflows)) workflows.push(word(w.name))
  }
  return { modules: [...modules.values()].slice(0, 100).map((m) => ({ ...m, fields: m.fields.slice(0, 100) })), relationships: relationships.slice(0, 200), workflows: workflows.slice(0, 100) }
}

/** modules as they were, or are: id -> name, version and field id -> label and type */
export type Base = Record<string, { name: string; version: number; fields: Record<string, [label: string, type: string]> }>
export const baseOf = (modules: readonly { id: string; name: string; version?: number; deletedAt?: string | null; archived?: boolean; fields: readonly unknown[] }[]): Base =>
  Object.fromEntries(modules.filter((m) => !m.deletedAt).map((m) => [m.id, { name: m.name, version: m.version ?? 0, fields: Object.fromEntries(list(m.fields).map((f) => [word(f.id), [word(f.label), word(f.type)] as [string, string]])) }]))

/** what changed in the modules a design is about since it was made, in words */
export function changesSince(then: Base, now: Base, content: unknown): string[] {
  const text = JSON.stringify(content), out: string[] = []
  const about = (id: string) => text.includes(JSON.stringify(id))
  for (const [id, a] of Object.entries(then)) {
    if (!about(id)) continue
    const b = now[id]
    if (!b) { out.push(`${a.name} was deleted.`); continue }
    if (a.name !== b.name) out.push(`${a.name} is now called ${b.name}.`)
    for (const [f, [label, type]] of Object.entries(a.fields)) {
      const x = b.fields[f]
      if (!x) out.push(`${b.name}: the field ${label} was removed.`)
      else {
        if (x[0] !== label) out.push(`${b.name}: ${label} is now called ${x[0]}.`)
        if (x[1] !== type) out.push(`${b.name}: ${x[0]} changed from ${type} to ${x[1]}.`)
      }
    }
    for (const [f, [label]] of Object.entries(b.fields)) if (!a.fields[f]) out.push(`${b.name}: the field ${label} was added.`)
  }
  // a module the design wanted to make that somebody made in the meantime
  const names = new Map(partsOf(content).modules.map((m) => [m.id, m.name.trim().toLowerCase()]))
  for (const [id, b] of Object.entries(now)) if (!then[id] && (names.has(id) || [...names.values()].includes(b.name.trim().toLowerCase()))) out.push(`${b.name} exists now.`)
  return out
}
