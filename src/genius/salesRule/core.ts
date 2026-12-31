/**
 * Pure logic for the recurring "new high-value deal" rule. No I/O, no clock, no model: the scheduler, the worker and the
 * simulator all call these same functions so a dry run and a real run decide the same way.
 * Every value here (threshold, currency, pipeline, windows) comes from the approved rule revision, never from a default.
 */
export interface DealRule {
  pipelineId: string
  currency: string
  /** strictly greater than, as a decimal string such as "50000.00" */
  minAmountExclusive: string
  /** only deals created at or after this instant qualify (activation time) */
  activatedAtMs: number
  /** how long a deal may wait for amount, currency or contact before it is reported unresolved */
  settleWindowMs: number
  reps: string[]
  timeZone: string
}
export interface DealFacts {
  id: string
  pipelineId?: string | null
  createdAtMs: number
  amount?: string | null
  currency?: string | null
  eligibleContactIds: string[]
  ownerId?: string | null
}
export type Verdict =
  | { kind: 'qualifies' }
  | { kind: 'excluded'; reason: 'before_activation' | 'other_pipeline' | 'below_threshold' | 'other_currency' }
  | { kind: 'waiting'; missing: ('amount' | 'currency' | 'contact' | 'pipeline')[] }
  | { kind: 'unresolved'; missing: ('amount' | 'currency' | 'contact' | 'pipeline')[] }
  | { kind: 'review'; reason: 'several_contacts' | 'foreign_owner' }

const DEC = /^\d{1,15}(\.\d{1,6})?$/
/** compares two non-negative decimal strings exactly (no floats): -1, 0 or 1; null when either is not a plain decimal */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 | null {
  const x = a.trim(), y = b.trim()
  if (!DEC.test(x) || !DEC.test(y)) return null
  const [xi, xf = ''] = x.split('.'), [yi, yf = ''] = y.split('.')
  const n = Math.max(xf.length, yf.length)
  const p = BigInt(xi + xf.padEnd(n, '0')), q = BigInt(yi + yf.padEnd(n, '0'))
  return p === q ? 0 : p > q ? 1 : -1
}

export function judgeDeal(rule: DealRule, d: DealFacts, nowMs: number): Verdict {
  if (d.createdAtMs < rule.activatedAtMs) return { kind: 'excluded', reason: 'before_activation' }
  if (d.pipelineId?.trim() && d.pipelineId.trim() !== rule.pipelineId) return { kind: 'excluded', reason: 'other_pipeline' }
  const missing: ('amount' | 'currency' | 'contact' | 'pipeline')[] = []
  if (!d.pipelineId?.trim()) missing.push('pipeline')
  const amount = d.amount?.trim()
  const cmp = amount ? compareDecimal(amount, rule.minAmountExclusive) : null
  if (!amount || cmp === null) missing.push('amount')
  if (!d.currency?.trim()) missing.push('currency')
  // a clearly wrong currency or amount is an exclusion even while other facts are still missing: no waiting makes it qualify
  if (d.currency?.trim() && d.currency.trim().toUpperCase() !== rule.currency.toUpperCase()) return { kind: 'excluded', reason: 'other_currency' }
  if (cmp !== null && cmp <= 0) return { kind: 'excluded', reason: 'below_threshold' }
  if (!d.eligibleContactIds.length) missing.push('contact')
  if (missing.length) return nowMs - d.createdAtMs > rule.settleWindowMs ? { kind: 'unresolved', missing } : { kind: 'waiting', missing }
  if (d.eligibleContactIds.length > 1) return { kind: 'review', reason: 'several_contacts' }
  return { kind: 'qualifies' }
}

/** keeps a valid owner; otherwise the next rep in rotation. A foreign owner is a conflict that needs a person */
export function chooseOwner(rule: DealRule, ownerId: string | null | undefined, counter: number): { kind: 'keep' | 'assign'; ownerId: string } | { kind: 'review'; reason: 'foreign_owner' } {
  if (!rule.reps.length) return { kind: 'review', reason: 'foreign_owner' }
  if (ownerId) return rule.reps.includes(ownerId) ? { kind: 'keep', ownerId } : { kind: 'review', reason: 'foreign_owner' }
  return { kind: 'assign', ownerId: rule.reps[((counter % rule.reps.length) + rule.reps.length) % rule.reps.length] }
}

/** one logical effect, one key: stable across retries, reconnects and code versions. Revision is bound separately, not in the key. */
export const effectKey = (p: { workspaceId: string; portalId: string; lineageId: string; dealId: string; action: 'assign' | 'task' | 'slack' | 'email' }) =>
  ['deal-rule', p.workspaceId, p.portalId, p.lineageId, p.dealId, p.action].join(':')

/** the next business day at 10:00 in the zone, as wall-clock parts (the caller converts with its calendar and zone) */
export function nextBusinessDay(ymd: string, holidays: string[] = []): string {
  const d = new Date(ymd + 'T00:00:00Z')
  do d.setUTCDate(d.getUTCDate() + 1)
  while ([0, 6].includes(d.getUTCDay()) || holidays.includes(d.toISOString().slice(0, 10)))
  return d.toISOString().slice(0, 10)
}

/** wall-clock ymd and hour of an instant in a zone, so reports use the person's day and handle DST */
export function zoned(ms: number, timeZone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: +p.hour, minute: +p.minute }
}

/** the report slot a given instant belongs to: the window (previous report time, this one], closed at hh:00 local. Non-overlapping by construction. */
export function reportWindow(slotYmd: string, hour: number, timeZone: string): { startMs: number; endMs: number; key: string } {
  const at = (ymd: string) => {
    // find the instant whose local time in the zone is ymd hh:00 (searches around the UTC guess, so DST gaps still land on one instant)
    const guess = Date.parse(`${ymd}T${String(hour).padStart(2, '0')}:00:00Z`)
    // Earliest occurrence on an autumn fold; on a spring gap, the next valid
    // local hour instead of the unrelated UTC guess. The same slot always maps
    // to the same instant, including when it is the next report's start.
    for (let t = guess - 14 * 3600_000; t <= guess + 14 * 3600_000; t += 15 * 60_000) {
      const z = zoned(t, timeZone)
      if (z.ymd === ymd && z.hour >= hour) return t
    }
    throw new Error('No valid wall-clock report slot for this local date')
  }
  const prev = new Date(slotYmd + 'T00:00:00Z'); prev.setUTCDate(prev.getUTCDate() - 1)
  return { startMs: at(prev.toISOString().slice(0, 10)), endMs: at(slotYmd), key: `report:${timeZone}:${slotYmd}` }
}

export interface Outcome { dealId: string; state: 'verified' | 'accepted' | 'skipped' | 'failed' | 'unknown' | 'pending'; step: 'assign' | 'task' | 'slack' | 'email' }
/** distinct counts per step, each deal counted once per state; late changes show up as a correction against the earlier report */
export function tally(outcomes: Outcome[]) {
  const out: Record<string, Record<string, number>> = {}
  // Input ordering is chronological; the latest transition supersedes an earlier state.
  const latest = new Map<string, Outcome>()
  for (const o of outcomes) latest.set(`${o.step}|${o.dealId}`, o)
  for (const o of latest.values()) (out[o.step] ??= {})[o.state] = (out[o.step][o.state] ?? 0) + 1
  return out
}
export const correction = (before: Record<string, Record<string, number>>, after: Record<string, Record<string, number>>) =>
  Object.fromEntries(Object.keys({ ...before, ...after }).flatMap((s) => Object.keys({ ...before[s], ...after[s] }).map((st) => [`${s}.${st}`, (after[s]?.[st] ?? 0) - (before[s]?.[st] ?? 0)] as const)).filter(([, v]) => v !== 0))
