import { chooseOwner, judgeDeal, type DealFacts, type DealRule, type Verdict } from './core'
export interface SimRow { dealId: string; verdict: Verdict; owner?: string; effects: string[] }
/** a dry run: decides every sample deal with the same pure code as a real run, performs nothing, and does not use up rotation slots */
export function simulate(rule: DealRule, deals: DealFacts[], nowMs: number, rotationStart = 0): { rows: SimRow[]; summary: Record<string, number> } {
  let next = rotationStart // local copy: the stored counter is never touched
  const rows = deals.map((d): SimRow => {
    const verdict = judgeDeal(rule, d, nowMs)
    if (verdict.kind !== 'qualifies') return { dealId: d.id, verdict, effects: [] }
    const o = chooseOwner(rule, d.ownerId, next)
    if (o.kind === 'review') return { dealId: d.id, verdict: { kind: 'review', reason: 'foreign_owner' }, effects: [] }
    if (o.kind === 'assign') next++
    return { dealId: d.id, verdict, owner: o.ownerId, effects: [...(o.kind === 'assign' ? ['assign owner'] : []), 'create task', 'notify Slack', 'send email if recipient is eligible'] }
  })
  const summary: Record<string, number> = {}
  for (const r of rows) { const k = r.verdict.kind === 'excluded' ? `excluded:${r.verdict.reason}` : r.verdict.kind; summary[k] = (summary[k] ?? 0) + 1 }
  return { rows, summary }
}
