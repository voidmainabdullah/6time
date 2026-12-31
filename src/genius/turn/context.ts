import { boundedHistoryText } from '#/genius/intelligence/promptPurifier'
import { assembleContext, estimateTokens, type ContextItem } from '#/genius/intelligence/memory'
import type { AssembledTurnContext, Principal } from './contracts'

/**
 * ContextAssembler (ADR-001 step 2): the ONE place a turn's context is built. Memory, the live schema snapshot and session state
 * share a token budget, and every item is checked against the caller's permissions BEFORE the model sees it. Capabilities receive
 * the result and never assemble their own.
 */
export interface SchemaSnapshot { modules: { id: string; name: string; fields: { id: string; label: string; type: string }[] }[] }
export interface ContextSource {
  source: string
  text: string
  trust: ContextItem['trust']
  priority: number
  /** the permission needed to see this item; absent means any member */
  requires?: string
}

export interface AssembleInput {
  principal: Principal
  history?: string[]
  schema?: SchemaSnapshot
  extra?: ContextSource[]
  /** tokens for everything together (default 6000) */
  budget?: number
}

export const DEFAULT_BUDGET = 6000
/** a capability needing this can see the schema snapshot; without it the snapshot stays out of the model's context */
export const SCHEMA_PERMISSION = 'schema.read'

const allowed = (p: Principal, requires?: string) => !requires || p.permissions.includes(requires) || p.permissions.includes('*')

export function schemaText(s: SchemaSnapshot): string {
  return s.modules.slice(0, 60).map((m) => `${m.name}: ${m.fields.slice(0, 40).map((f) => `${f.label} (${f.type})`).join(', ')}`).join('\n')
}

export function assembleTurnContext(i: AssembleInput): AssembledTurnContext {
  const budget = i.budget ?? DEFAULT_BUDGET
  const items: ContextSource[] = []
  if (i.schema?.modules.length) items.push({ source: 'schema', trust: 'crm_data', priority: 60, text: schemaText(i.schema), requires: undefined })
  for (const x of i.extra ?? []) items.push(x)
  const permitted = items.filter((x) => allowed(i.principal, x.requires))
  const denied = items.filter((x) => !allowed(i.principal, x.requires)).map((x) => `denied:${x.source}`)

  // Reserve a bounded share for the actual conversation. A large CRM schema or recalled
  // facts must not crowd out the user's last instructions or their answer to a question.
  const history = i.history ?? []
  const reserved = Math.min(Math.floor(budget * 0.55), history.reduce((n, line) => n + estimateTokens(line), 0))
  const base = assembleContext(permitted.map(({ requires: _r, ...rest }) => rest), budget - reserved)
  let left = Math.max(0, budget - base.tokens)
  const kept: string[] = []
  for (const line of [...history].reverse()) {
    if (left < 32) break
    // Preserve both ends of a long line and leave room for earlier user/assistant turns.
    const cap = Math.min(left, Math.max(32, Math.floor((budget - base.tokens) / Math.min(4,history.length))))
    const excerpt = estimateTokens(line) > cap ? boundedHistoryText(line, cap * 3) : line
    const t = estimateTokens(excerpt)
    if (t > left) break
    left -= t
    kept.unshift(excerpt)
  }
  const droppedHistory = (i.history?.length ?? 0) - kept.length
  // earlier chat text is untrusted for injection purposes: flag it, never rewrite it
  const hist = kept.length ? assembleContext(kept.map((text, n) => ({ source: `history_${n}`, trust: 'memory' as const, text, priority: 1 })), Number.MAX_SAFE_INTEGER) : null
  return {
    history: kept,
    blocks: base.blocks,
    sources: [...base.included.map((x) => `${x.trust}:${x.source}`), ...(kept.length ? [`memory:history(${kept.length})`] : [])],
    tokens: base.tokens + kept.reduce((n, l) => n + estimateTokens(l), 0),
    injectionFlags: [...new Set([...base.injectionFlags, ...(hist?.injectionFlags ?? [])])],
    dropped: [...base.dropped.map((d) => d.source), ...denied, ...(droppedHistory > 0 ? [`history:${droppedHistory}`] : [])],
  }
}
