import { describe, expect, it } from 'vitest'
import { understand, nextQuestion } from '#/genius/salesRule/intent'
import { checkDecision } from '#/genius/salesRule/decision'
import { simulate } from '#/genius/salesRule/simulate'
import { approveRecurring, redeem, digestOf, type GrantStore } from '#/genius/salesRule/grants'
import { advance, nextPoll, newDeals, pollHealth } from '#/genius/salesRule/poll'
import { buildReport } from '#/genius/salesRule/report'
import { salesRuleEnabled } from '#/genius/salesRule/flag'
import type { DealRule } from '#/genius/salesRule/core'
const text = 'Whenever a new lead enters HubSpot with a deal over USD 50,000, assign it to a senior rep, create a follow-up task, notify the sales team in Slack, send a personalized Gmail follow-up, and give me a daily report.'
describe('intent', () => {
  it('splits the acceptance request into separate jobs and asks one question', () => {
    const u = understand(text)
    expect(u.mode).toBe('recurring')
    expect(u.tasks.map((t) => t.kind)).toEqual(['assign', 'task', 'slack', 'email', 'report'])
    expect(u.tasks.find((t) => t.kind === 'report')?.recurring).toBe(true)
    expect(nextQuestion(u, [])).toMatch(/new contact, a new deal/)
    expect(nextQuestion(u, ['lead'])).toMatch(/senior/)
    expect(nextQuestion(u, ['lead', 'senior rep'])).toBeNull()
  })
  it('tells apart questions, one-time work and simulations, in Roman Urdu too', () => {
    expect(understand('What is a HubSpot deal?').mode).toBe('question')
    expect(understand('send an email to Sam').mode).toBe('once')
    expect(understand('dry run this first').mode).toBe('simulation')
    expect(understand('jab bhi naya deal aaye Slack par batao').mode).toBe('recurring')
  })
})
describe('decision invariants', () => {
  const tools = new Set(['HUBSPOT_UPDATE_DEAL', 'HUBSPOT_CREATE_TASK'])
  const step = (id: string, tool: string, dependsOn: string[] = []) => ({ id, action: 'task', tool, dependsOn, retry: 'safe' })
  const base = { kind: 'propose', scope: 'recurring', constraints: [], requiredOutcomes: [], unresolved: [] }
  it('cannot activate without a verified trigger or with open questions', () => {
    expect(checkDecision({ ...base, steps: [step('a', 'HUBSPOT_CREATE_TASK')] }, tools)).toEqual({ ok: true, canActivate: false })
    const trig = { source: 'polling', object: 'deals', event: 'created', verified: true }
    expect(checkDecision({ ...base, trigger: trig, steps: [step('a', 'HUBSPOT_CREATE_TASK')] }, tools)).toEqual({ ok: true, canActivate: true })
    expect(checkDecision({ ...base, trigger: trig, unresolved: ['currency'], steps: [step('a', 'HUBSPOT_CREATE_TASK')] }, tools)).toEqual({ ok: true, canActivate: false })
  })
  it('rejects unknown tools, missing dependencies, cycles and unknown fields', () => {
    expect(checkDecision({ ...base, steps: [step('a', 'HUBSPOT_DELETE_CONTACT')] }, tools).ok).toBe(false)
    expect(checkDecision({ ...base, steps: [step('a', 'HUBSPOT_CREATE_TASK', ['zzz'])] }, tools).ok).toBe(false)
    expect(checkDecision({ ...base, steps: [step('a', 'HUBSPOT_CREATE_TASK', ['b']), step('b', 'HUBSPOT_CREATE_TASK', ['a'])] }, tools).ok).toBe(false)
    expect(checkDecision({ ...base, authorized: true, steps: [step('a', 'HUBSPOT_CREATE_TASK')] }, tools).ok).toBe(false)
  })
})
const rule: DealRule = { pipelineId: 'P', currency: 'USD', minAmountExclusive: '50000.00', activatedAtMs: 0, settleWindowMs: 900_000, reps: ['A', 'B'], timeZone: 'Asia/Karachi' }
describe('simulation', () => {
  it('shows matched, excluded and waiting deals and does not consume rotation', () => {
    const d = (id: string, o = {}) => ({ id, pipelineId: 'P', createdAtMs: 1000, amount: '60000', currency: 'USD', eligibleContactIds: ['c'], ...o })
    const r = simulate(rule, [d('1'), d('2'), d('3', { currency: 'GBP' }), d('4', { amount: '50000' }), d('5', { currency: null })], 2000)
    expect(r.rows.filter((x) => x.owner).map((x) => x.owner)).toEqual(['A', 'B'])
    expect(r.summary).toEqual({ qualifies: 2, 'excluded:other_currency': 1, 'excluded:below_threshold': 1, waiting: 1 })
  })
})
const memory = () => {
  const grants = new Map<string, any>(), effects = new Set<string>(); let n = 0
  const s: GrantStore = {
    insertRevision: async () => ({ id: 'rev' + ++n, revision: 1 }),
    insertGrant: async (g) => { const id = 'g' + ++n; grants.set(id, { id, ...g, status: 'active', limits: g.limits, digest: '', portalId: g.portalId }); return { id } },
    getGrant: async (id) => grants.get(id) ?? null,
    setStatus: async (id, st) => { grants.get(id).status = st },
    reserve: async (k) => (effects.has(k) ? false : (effects.add(k), true)),
    countToday: async () => effects.size,
  }
  return { s, grants }
}
describe('standing grants', () => {
  const def = { steps: ['task'], threshold: '50000.00' }
  const a = (o = {}) => ({ workspaceId: 'w', lineageId: 'l', definition: def, approver: 'u', portalId: 'p', limits: { perRun: 3, perDay: 2, tools: ['HUBSPOT_CREATE_TASK'] }, expiresAt: new Date(Date.now() + 864e5).toISOString(), fromChatCard: true, discussOnly: false, fullAccess: true, ...o })
  it('refuses to create a grant from anything but the chat card with write rights', async () => {
    const { s } = memory()
    await expect(approveRecurring(s, a({ fromChatCard: false }))).rejects.toThrow(/chat approval/)
    await expect(approveRecurring(s, a({ discussOnly: true }))).rejects.toThrow(/Discuss Only/)
    await expect(approveRecurring(s, a({ fullAccess: false }))).rejects.toThrow(/Full Access/)
  })
  it('redeems once per effect and rechecks status, tool, portal, workspace, limits and definition', async () => {
    const { s, grants } = memory()
    const { id } = await approveRecurring(s, a())
    grants.get(id).digest = await digestOf(def)
    const r = (o = {}) => redeem(s, { grantId: id, workspaceId: 'w', portalId: 'p', tool: 'HUBSPOT_CREATE_TASK', effectKey: 'k1', definition: def, ...o })
    expect(await r()).toEqual({ ok: true })
    expect(await r()).toEqual({ ok: false, reason: 'already_reserved' })
    expect(await r({ effectKey: 'k2', tool: 'HUBSPOT_DELETE_CONTACT' })).toEqual({ ok: false, reason: 'tool_not_allowed' })
    expect(await r({ effectKey: 'k3', definition: { ...def, threshold: '1' } })).toEqual({ ok: false, reason: 'definition_changed' })
    expect(await r({ effectKey: 'k4', workspaceId: 'other' })).toEqual({ ok: false, reason: 'wrong_workspace' })
    expect(await r({ effectKey: 'k5', portalId: 'x' })).toEqual({ ok: false, reason: 'wrong_portal' })
    expect(await r({ effectKey: 'k6' })).toEqual({ ok: true })
    expect(await r({ effectKey: 'k7' })).toEqual({ ok: false, reason: 'daily_limit' })
    await s.setStatus(id, 'revoked')
    expect(await r({ effectKey: 'k8' })).toEqual({ ok: false, reason: 'not_active' })
  })
})
describe('polling, report and switch', () => {
  it('overlaps windows, caps spans and only advances after a full durable read', () => {
    const st = { watermarkMs: 1_000_000, lastOkMs: null }
    const w = nextPoll(st, 1_000_000 + 10 * 60_000)!
    expect(w.fromMs).toBe(1_000_000 - 300_000)
    expect(nextPoll(st, 1_000_000 + 30_000)).toBeNull()
    expect(nextPoll(st, 1_000_000 + 3 * 86_400_000)!.capped).toBe(true)
    expect(advance(st, w, { allPagesRead: true, allStored: false, truncated: false }, 5)).toBe(st)
    expect(advance(st, w, { allPagesRead: true, allStored: true, truncated: true }, 5)).toBe(st)
    expect(advance(st, w, { allPagesRead: true, allStored: true, truncated: false }, 5).watermarkMs).toBe(w.toMs)
    expect(newDeals([{ id: 'b', createdAtMs: 1 }, { id: 'a', createdAtMs: 1 }, { id: 'c', createdAtMs: 0 }], new Set(['c'])).map((x) => x.id)).toEqual(['a', 'b'])
    expect(pollHealth({ watermarkMs: 0, lastOkMs: 0 }, 10_000, 1000)).toBe('stale')
  })
  it('reports a zero-activity day and counts deals once', () => {
    const empty = buildReport('2026-12-29', 18, 'Asia/Karachi', [])
    expect(empty.zeroActivity).toBe(true)
    const end = empty.endMs
    const r = buildReport('2026-12-29', 18, 'Asia/Karachi', [{ dealId: 'a', step: 'task', state: 'verified', atMs: end - 1000 }, { dealId: 'a', step: 'email', state: 'accepted', atMs: end - 500 }, { dealId: 'z', step: 'task', state: 'failed', atMs: end + 5 }])
    expect(r.deals).toBe(1)
    expect(r.byStep.task).toEqual({ verified: 1 })
  })
  it('is off unless the workspace is listed', () => {
    expect(salesRuleEnabled({}, 'w')).toBe(false)
    expect(salesRuleEnabled({ SALES_RULE_WORKSPACES: 'a, w' }, 'w')).toBe(true)
  })
})
describe('release safety regressions',()=>{
 it('deduplicates repeated IDs from the same page',()=>{
  expect(newDeals([{id:'a',createdAtMs:1},{id:'a',createdAtMs:1},{id:'b',createdAtMs:1}],new Set()).map(x=>x.id)).toEqual(['a','b'])
 })
 it('exposes foreign owner conflict as such',()=>{
  const x=simulate(rule,[{id:'d',pipelineId:'P',createdAtMs:1000,amount:'60000',currency:'USD',eligibleContactIds:['c'],ownerId:'foreign'}],2000)
  expect(x.rows[0].verdict).toEqual({kind:'review',reason:'foreign_owner'})
  expect(x.rows[0].effects).toEqual([])
 })
 it('recognizes a generic email send',()=>expect(understand('send an email to Sam').tasks[0].kind).toBe('email'))
 it('rejects invalid expiry and routes production through atomic reservation',async()=>{
  const {s}=memory()
  await expect(approveRecurring(s,{workspaceId:'w',lineageId:'l',definition:{},approver:'u',portalId:'p',limits:{perRun:1,perDay:2,tools:['t']},expiresAt:'bad',fromChatCard:true,discussOnly:false,fullAccess:true})).rejects.toThrow(/expire/)
  s.reserveChecked=async r=>r.runKey==='run'?{ok:false,reason:'run_limit'}:{ok:true}
  await expect(redeem(s,{grantId:'g',workspaceId:'w',portalId:'p',tool:'t',effectKey:'k',definition:{},runKey:'run'})).resolves.toEqual({ok:false,reason:'run_limit'})
 })
})
