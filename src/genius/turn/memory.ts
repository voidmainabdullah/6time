import { factLine, type Fact, type LedgerPort } from '#/genius/memory/memstrata'
import type { ContextSource, SchemaSnapshot } from './context'

/**
 * Turn memory (ADR-001 step 2): what MemStrata already knows about the workspace, retrieved ONCE per READ / MUTATE / FULL turn and
 * handed to the ContextAssembler as one more permission-checked, budgeted source. It is optional and never blocks a turn: no ledger,
 * a slow ledger or a failing ledger all leave the turn running on the live schema alone, with the reason recorded.
 * CHAT never reaches this (it has no workspace context at all).
 */
export type MemoryStatus = 'ok' | 'empty' | 'disabled' | 'unavailable' | 'timeout'
export interface TurnMemory {
  status: MemoryStatus
  /** the fact lines the model may see (also given to the planner, so it does not query the ledger again) */
  facts: string[]
  sources: ContextSource[]
  /** why memory is off or failed; never contains a secret or a raw error */
  reason?: string
  ms: number
}

export const MEMORY_TIMEOUT_MS = 800
export const MAX_FACTS = 30

export interface RetrieveInput {
  ledger?: LedgerPort
  /** why there is no ledger (shown in the turn's context sources), e.g. a missing server key */
  disabledReason?: string
  /** the VERIFIED workspace: the caller has already checked the person is a member */
  workspaceId: string
  request: string
  /** may still be loading: the ledger is read in parallel with the snapshot, and the snapshot only narrows the subjects */
  schema?: SchemaSnapshot | Promise<SchemaSnapshot>
  timeoutMs?: number
  now?: () => number
  /** what the person asking said about themselves (dated preferences), read as them; never fails */
  personal?: () => Promise<string[]>
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** the subjects a request is about: the workspace itself and the modules it names (all modules when it names none) */
export function subjectsFor(request: string, schema?: SchemaSnapshot): string[] {
  const text = ` ${norm(request)} `
  const mods = schema?.modules ?? []
  const named = mods.filter((m) => [m.name, m.id].some((n) => { const k = norm(n); return k && (text.includes(` ${k} `) || text.includes(` ${k.replace(/s$/, '')} `)) }))
  return ['workspace', ...(named.length ? named : mods).slice(0, 25).map((m) => `module:${m.id}`)]
}

export async function retrieveTurnMemory(i: RetrieveInput): Promise<TurnMemory> {
  const now = i.now ?? Date.now
  const t0 = now()
  const done = (status: MemoryStatus, facts: string[] = [], reason?: string): TurnMemory => ({
    status, facts, reason, ms: now() - t0,
    sources: facts.length ? [{ source: 'ledger', trust: 'memory', priority: 40, text: `Known about this workspace (current truth, with source):\n${facts.map((f) => `- ${f}`).join('\n')}` }] : [],
  })
  const limit = i.timeoutMs ?? MEMORY_TIMEOUT_MS
  const personal = i.personal ? Promise.race([i.personal().catch(() => []), new Promise<string[]>((r) => setTimeout(() => r([]), limit))]) : Promise.resolve<string[]>([])
  if (!i.ledger) { const own = await personal; return done(own.length ? 'ok' : 'disabled', own, own.length ? undefined : i.disabledReason ?? 'memory is not configured') }
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), i.timeoutMs ?? MEMORY_TIMEOUT_MS) })
  try {
    // one bounded query for the workspace, filtered here: the ledger is asked once per turn, not once per subject
    const got = await Promise.race([i.ledger.query(i.workspaceId, { limit: 400 }), deadline])
    if (got === 'timeout') return done('timeout', [], `memory took longer than ${i.timeoutMs ?? MEMORY_TIMEOUT_MS} ms`)
    const subjects = new Set(subjectsFor(i.request, await Promise.resolve(i.schema).catch(() => undefined)))
    const own = await personal
    const facts = own.concat((got as Fact[])
      .filter((f) => f.workspaceId === i.workspaceId && subjects.has(f.subject))
      .sort((a, b) => b.confidence - a.confidence || Date.parse(b.validFrom) - Date.parse(a.validFrom))
      .slice(0, MAX_FACTS)
      .map(factLine))
    return done(facts.length ? 'ok' : 'empty', facts)
  } catch {
    return done('unavailable', [], 'memory could not be read')
  } finally {
    clearTimeout(timer)
  }
}

/** one short label for the turn's context sources and activity, e.g. "memory: 4 facts" or "memory off (no service key)" */
export const memoryLabel = (m: TurnMemory): string =>
  m.status === 'ok' ? `memory: ${m.facts.length} fact${m.facts.length === 1 ? '' : 's'}` : m.status === 'empty' ? 'memory: nothing known yet' : `memory ${m.status === 'disabled' ? 'off' : m.status}${m.reason ? ` (${m.reason})` : ''}`
