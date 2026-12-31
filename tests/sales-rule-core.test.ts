import { describe, expect, it } from 'vitest'
import { chooseOwner, compareDecimal, correction, effectKey, judgeDeal, nextBusinessDay, reportWindow, tally, type DealFacts, type DealRule } from '#/genius/salesRule/core'
const rule: DealRule = { pipelineId: 'P', currency: 'USD', minAmountExclusive: '50000.00', activatedAtMs: 1000, settleWindowMs: 15 * 60_000, reps: ['A', 'B'], timeZone: 'Asia/Karachi' }
const deal = (o: Partial<DealFacts> = {}): DealFacts => ({ id: 'd1', pipelineId: 'P', createdAtMs: 2000, amount: '50000.01', currency: 'USD', eligibleContactIds: ['c1'], ...o })
describe('deal threshold rule', () => {
  it('compares decimals exactly', () => {
    expect(compareDecimal('50000.01', '50000.00')).toBe(1)
    expect(compareDecimal('50000', '50000.00')).toBe(0)
    expect(compareDecimal('49999.999999', '50000')).toBe(-1)
    expect(compareDecimal('5e4', '50000')).toBeNull()
  })
  it('applies the boundary, currency and activation rules', () => {
    expect(judgeDeal(rule, deal(), 3000).kind).toBe('qualifies')
    expect(judgeDeal(rule, deal({ amount: '50000.00' }), 3000)).toEqual({ kind: 'excluded', reason: 'below_threshold' })
    expect(judgeDeal(rule, deal({ amount: '90000', currency: 'GBP' }), 3000)).toEqual({ kind: 'excluded', reason: 'other_currency' })
    expect(judgeDeal(rule, deal({ createdAtMs: 500 }), 3000)).toEqual({ kind: 'excluded', reason: 'before_activation' })
    expect(judgeDeal(rule, deal({ pipelineId: 'Q' }), 3000)).toEqual({ kind: 'excluded', reason: 'other_pipeline' })
  })
  it('waits for missing facts, then reports them unresolved', () => {
    expect(judgeDeal(rule, deal({ currency: '' }), 2000 + 60_000)).toEqual({ kind: 'waiting', missing: ['currency'] })
    expect(judgeDeal(rule, deal({ currency: null, eligibleContactIds: [] }), 2000 + 16 * 60_000)).toEqual({ kind: 'unresolved', missing: ['currency', 'contact'] })
    expect(judgeDeal(rule, deal({ amount: null }), 2000 + 60_000)).toEqual({ kind: 'waiting', missing: ['amount'] })
  })
  it('never guesses between two contacts', () => {
    expect(judgeDeal(rule, deal({ eligibleContactIds: ['c1', 'c2'] }), 3000)).toEqual({ kind: 'review', reason: 'several_contacts' })
  })
})
describe('assignment, keys and reports', () => {
  it('keeps a valid owner, rotates fairly, sends foreign owners to review', () => {
    expect(chooseOwner(rule, 'B', 0)).toEqual({ kind: 'keep', ownerId: 'B' })
    expect([0, 1, 2, 3].map((n) => (chooseOwner(rule, null, n) as { ownerId: string }).ownerId)).toEqual(['A', 'B', 'A', 'B'])
    expect(chooseOwner(rule, 'Z', 0)).toEqual({ kind: 'review', reason: 'foreign_owner' })
  })
  it('gives one stable key per logical effect', () => {
    const k = { workspaceId: 'w', portalId: 'p', lineageId: 'l', dealId: 'd1', action: 'task' as const }
    expect(effectKey(k)).toBe(effectKey({ ...k }))
    expect(effectKey(k)).not.toBe(effectKey({ ...k, dealId: 'd2' }))
  })
  it('finds the next business day', () => {
    expect(nextBusinessDay('2026-12-31')).toBe('2027-01-01')
    expect(nextBusinessDay('2027-01-01', [])).toBe('2027-01-04')
    expect(nextBusinessDay('2027-01-01', ['2027-01-04'])).toBe('2027-01-05')
  })
  it('builds non-overlapping 18:00 Asia/Karachi windows', () => {
    const a = reportWindow('2026-12-28', 18, 'Asia/Karachi'), b = reportWindow('2026-12-29', 18, 'Asia/Karachi')
    expect(a.endMs).toBe(b.startMs)
    expect(b.endMs - b.startMs).toBe(24 * 3600_000)
    expect(new Date(b.endMs).toISOString()).toBe('2026-12-29T13:00:00.000Z')
  })
  it('keeps 24h windows in a DST zone around the change and counts each deal once', () => {
    const w = reportWindow('2027-03-14', 18, 'America/New_York')
    expect(w.endMs - w.startMs).toBe(23 * 3600_000)
    const t = tally([{ dealId: 'a', step: 'email', state: 'accepted' }, { dealId: 'a', step: 'email', state: 'accepted' }, { dealId: 'b', step: 'email', state: 'failed' }])
    expect(t.email).toEqual({ accepted: 1, failed: 1 })
    expect(correction(t, tally([{ dealId: 'a', step: 'email', state: 'accepted' }, { dealId: 'b', step: 'email', state: 'verified' }]))).toEqual({ 'email.failed': -1, 'email.verified': 1 })
  })
})

describe('release regressions',()=>{
 it('missing pipeline waits instead of qualifying',()=>{
  const r={pipelineId:'p',currency:'USD',minAmountExclusive:'50000',activatedAtMs:0,settleWindowMs:900000,reps:['a'],timeZone:'UTC'}
  expect(judgeDeal(r,{id:'1',createdAtMs:1000,amount:'60000',currency:'USD',eligibleContactIds:['c']},2000)).toEqual({kind:'waiting',missing:['pipeline']})
 })
 it('reports only the latest state for a deal and step',()=>{
  expect(tally([{dealId:'d',step:'assign',state:'pending'},{dealId:'d',step:'assign',state:'verified'}])).toEqual({assign:{verified:1}})
 })
})
it('uses the first valid local slot during spring DST gaps and autumn folds',()=>{
 const gap=reportWindow('2027-03-14',2,'America/New_York')
 expect(new Date(gap.endMs).toISOString()).toBe('2027-03-14T07:00:00.000Z')
 const fold=reportWindow('2027-11-07',1,'America/New_York')
 expect(new Date(fold.endMs).toISOString()).toBe('2027-11-07T05:00:00.000Z')
})
