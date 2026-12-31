import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => vi.fn())
const apiStream = vi.hoisted(() => vi.fn())
const runGenius = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api, apiStream }))
vi.mock('#/genius/service/run', async (orig) => ({ ...(await orig<typeof import('#/genius/service/run')>()), runGenius }))

import { dockAnswers, unanswered } from '#/components/studio/ChatPanel'
import { ServerRunCard } from '#/components/studio/ServerRunCard'
import type { Question } from '#/genius/blueprint/schema'
import type { PlanView } from '#/genius/build/planView'
import { ApiFailure } from '#/lib/api'
import { answerAsked, approveServerRun, forceSemanticRouting, sendToStudio, skipAsked, useStudioStore, type ChatItem } from '#/stores/studioStore'

const WS = 'ws_builder_ui'
type Run = Extract<ChatItem, { kind: 'serverRun' }>
const local = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => void local.set(k, v), removeItem: (k: string) => void local.delete(k) })
const ndjson = (...events: object[]) => new Response(new ReadableStream({ start(c) { for (const e of events) c.enqueue(new TextEncoder().encode(`${JSON.stringify(e)}\n`)); c.close() } }))
const streams = (data: object) => apiStream.mockResolvedValueOnce(ndjson({ t: 'route', intent: 'MUTATE', ms: 1 }, { t: 'result', data }))

const q = (id: string, question: string, options: string[], safeDefault?: string): Question => ({ id, question, why: '', options, ...(safeDefault ? { safeDefault } : {}) })
const TEAM = q('team', 'Who will use it?', ['Just me', 'A team'])
const MONEY = q('currency', 'Which currency do you work in?', ['USD', 'PKR'])
const asks = (...questions: Question[]) => ({ ok: true, route: 'write', lifecycle: 'needs_input', response: 'Before I plan this, a few questions.', actions: [], discovery: { questions, confirmed: [], assumptions: [] } })
const VIEW: PlanView = {
  modules: [{ name: 'Leads', isNew: true, fields: [{ label: 'Name', type: 'Text', required: true }, { label: 'Stage', type: 'Single choice', detail: 'New, Won' }] }, { name: 'Members', isNew: true, fields: [{ label: 'Fee', type: 'Currency (PKR)' }] }],
  pipelines: [{ name: 'Sales', module: 'Leads', stages: ['New', 'Won'] }], forms: [{ name: 'Enquiry', module: 'Leads', fields: ['Name'] }], views: [], dashboards: [{ name: 'Overview', widgets: ['Leads by stage'] }],
  workflows: [{ name: 'Follow up', module: 'Leads', trigger: 'When a record is created', conditions: ['Stage is New'], actions: ['Create a task'] }],
  dataFlows: [], changes: [], confirmed: ['Business: Gym (from your message)'], assumptions: ['Currency: all money is in PKR.'], limitations: ['Roles are set in Team settings.'], edgeCases: ['Two leads can share a phone number.'],
}
const plan = (hash: string, over: object = {}) => ({ ok: true, route: 'write', lifecycle: 'awaiting_approval', response: 'Plan ready.', planHash: hash.repeat(64), ops: [{ id: hash }], actions: [], plan: VIEW, ...over })
const session = () => useStudioStore.getState().sessions[WS]!
const cards = () => session().chat.filter((c): c is Run => c.kind === 'serverRun')
const texts = () => session().chat.flatMap((c) => (c.kind === 'assistant' ? [c.text] : []))
const bodies = () => api.mock.calls.map((c) => c[1].body.input)
const at = 'now'

beforeEach(() => { api.mockReset(); apiStream.mockReset(); runGenius.mockReset(); local.clear(); forceSemanticRouting(false); useStudioStore.getState().reset(WS) })

describe('ask: the builder\'s questions', () => {
  beforeEach(async () => { streams(asks(TEAM, MONEY)); await sendToStudio(WS, 'build a CRM for my gym') })

  it('are docked, with no plan card and nothing planned', () => {
    expect(session().asking?.map((x) => x.id)).toEqual(['team', 'currency'])
    expect(cards()).toHaveLength(0)
    expect(api).not.toHaveBeenCalled()
  })
  it('answers go back with the original request, then the plan is shown', async () => {
    api.mockResolvedValueOnce(plan('a'))
    answerAsked(WS, [{ questionId: 'team', question: TEAM.question, answer: 'A team', at }, { questionId: 'currency', question: MONEY.question, answer: 'PKR', at }])
    await vi.waitFor(() => expect(cards()).toHaveLength(1))
    expect(bodies()[0]).toMatchObject({ capability: 'studio.propose', args: { request: 'build a CRM for my gym', requirements: [{ id: 'team', answer: 'A team' }, { id: 'currency', answer: 'PKR' }] } })
    expect(bodies()[0].args.decideForMe).toBeUndefined()
    expect(session()).toMatchObject({ asking: null, building: null, running: false })
    expect(cards()[0].plan).toEqual(VIEW)
  })
  it('a second round keeps the first answers', async () => {
    api.mockResolvedValueOnce(asks(MONEY)).mockResolvedValueOnce(plan('a'))
    answerAsked(WS, [{ questionId: 'team', question: TEAM.question, answer: 'Just me', at }])
    await vi.waitFor(() => expect(session().asking?.map((x) => x.id)).toEqual(['currency']))
    await sendToStudio(WS, 'PKR')
    expect(bodies()[1].args.requirements.map((r: { id: string; answer: string }) => [r.id, r.answer])).toEqual([['team', 'Just me'], ['currency', 'PKR']])
    expect(apiStream).toHaveBeenCalledTimes(1)
  })
  it('Skip and "you decide" both leave the rest to Genius', async () => {
    api.mockResolvedValueOnce(asks(TEAM)).mockResolvedValueOnce(plan('a'))
    skipAsked(WS)
    await vi.waitFor(() => expect(session().asking).toHaveLength(1))
    expect(bodies()[0].args).toMatchObject({ decideForMe: true, requirements: [] })
    await sendToStudio(WS, 'PKR, you decide the rest')
    expect(bodies()[1].args.decideForMe).toBe(true)
    expect(bodies()[1].args.request).toContain('PKR')
  })
  it.each(['yes', 'thanks', 'hello'])('"%s" is not an answer: it asks again and sends nothing', async (m) => {
    await sendToStudio(WS, m)
    expect(api).not.toHaveBeenCalled(); expect(apiStream).toHaveBeenCalledTimes(1)
    expect(session().asking?.map((x) => x.id)).toEqual(['team', 'currency']); expect(session().building?.requirements).toEqual([])
    expect(texts().at(-1)).toContain(TEAM.question)
  })
  it('"no" drops the build', async () => {
    await sendToStudio(WS, 'cancel')
    expect(session()).toMatchObject({ asking: null, building: null })
    expect(api).not.toHaveBeenCalled()
  })
  it('a failed call brings the questions back', async () => {
    api.mockRejectedValue(new ApiFailure(422, 'proposal_invalid', 'The plan was incomplete. Nothing was changed.'))
    await sendToStudio(WS, 'a team, PKR')
    expect(session().asking?.map((x) => x.id)).toEqual(['team', 'currency'])
    expect(texts().some((t) => /couldn’t prepare a valid change/.test(t))).toBe(true)
  })
  it('a different request leaves the questions behind and is sent normally', async () => {
    streams(plan('b'))
    await sendToStudio(WS, 'create a CRM for a dental clinic')
    expect(apiStream).toHaveBeenCalledTimes(2)
    expect(session().asking).toBeNull()
  })
})

describe('no silent first option', () => {
  it('only a choice or a stated default counts as an answer', () => {
    const small = q('week', 'Week starts on?', ['Sunday', 'Monday'], 'Monday')
    expect(unanswered([TEAM, MONEY, small], { team: 'A team' }).map((x) => x.id)).toEqual(['currency'])
    expect(dockAnswers([TEAM, MONEY, small], { team: 'A team' }).map((a) => [a.questionId, a.answer])).toEqual([['team', 'A team'], ['week', 'Monday']])
  })
  it('questions of the local design beyond three are asked next, not dropped', async () => {
    const many = [TEAM, MONEY, q('stages', 'Which stages?', ['A', 'B']), q('track', 'What do you track?', ['X', 'Y'])]
    apiStream.mockResolvedValue(ndjson({ t: 'route', intent: 'FULL', ms: 1 }, { t: 'done' }))
    useStudioStore.getState().patch(WS, { request: 'x', asking: many.slice(0, 3), askLater: many.slice(3) })
    answerAsked(WS, many.slice(0, 3).map((x) => ({ questionId: x.id, question: x.question, answer: x.options[0], at })))
    expect(session().asking?.map((x) => x.id)).toEqual(['track'])
    expect(session().autoPending).toHaveLength(3)
    expect(runGenius).not.toHaveBeenCalled()
  })
})

describe('plan: shown, editable, and only applied by the button', () => {
  beforeEach(async () => { streams(plan('a', { threadId: 'th_a' })); await sendToStudio(WS, 'build a CRM for my gym') })

  it('the card lists everything in it', () => {
    const html = renderToStaticMarkup(<ServerRunCard item={cards()[0]} onApprove={() => {}} onCancel={() => {}} />)
    for (const t of ['Leads', 'Single choice', 'Currency (PKR)', 'New → Won', 'Enquiry', 'Leads by stage', 'When a record is created', 'Stage is New', 'Create a task', 'all money is in PKR', 'Roles are set', 'share a phone number', 'Business: Gym (from your message)', 'server-run-approve']) expect(html).toContain(t)
  })
  it('a follow-up message makes a new plan that replaces the old one', async () => {
    api.mockImplementation(async (_p: string, o: { body: { input: { capability: string } } }) => (o.body.input.capability === 'studio.propose' ? plan('b', { threadId: 'th_b' }) : { ok: true }))
    await sendToStudio(WS, 'add a birthday field to Members')
    const propose = bodies().find((b) => b.capability === 'studio.propose')
    expect(propose.args).toMatchObject({ request: 'add a birthday field to Members', revise: { request: 'build a CRM for my gym', ops: [{ id: 'a' }], assumptions: VIEW.assumptions, confirmed: VIEW.confirmed, limitations: VIEW.limitations, replaces: { threadId: 'th_a', planHash: 'a'.repeat(64) } } })
    expect(cards().map((c) => c.lifecycle)).toEqual(['cancelled', 'awaiting_approval'])
    expect(cards()[1]).toMatchObject({ planHash: 'b'.repeat(64), request: 'build a CRM for my gym' })
    expect(bodies().filter((b) => b.capability === 'studio.decide').map((b) => b.args)).toMatchObject([{ threadId: 'th_a', decision: 'reject' }])
    expect(apiStream).toHaveBeenCalledTimes(1)
  })
  it('a change that cannot be made keeps the old plan waiting', async () => {
    api.mockRejectedValue(new ApiFailure(422, 'no_plan', 'I could not tell what to change in the plan.'))
    await sendToStudio(WS, 'rename Leads to Prospects')
    expect(cards().map((c) => c.lifecycle)).toEqual(['awaiting_approval'])
    expect(texts().at(-1)).toMatch(/could not tell/)
  })
  it('a typed yes applies nothing; a typed no cancels', async () => {
    await sendToStudio(WS, 'yes')
    expect(api).not.toHaveBeenCalled()
    expect(texts().at(-1)).toMatch(/Press Approve/)
    api.mockResolvedValue({ ok: true })
    await sendToStudio(WS, 'no')
    expect(cards()[0].lifecycle).toBe('cancelled')
  })
})

describe('verify and repair', () => {
  it('a run that could not be read back is not shown as verified', async () => {
    streams(plan('a'))
    await sendToStudio(WS, 'build a CRM for my gym')
    api.mockResolvedValueOnce({ ...plan('a'), lifecycle: 'applied', unverified: true, response: 'The check could not run.' })
    await approveServerRun(WS, cards()[0].id)
    const html = renderToStaticMarkup(<ServerRunCard item={cards()[0]} onApprove={() => {}} onCancel={() => {}} />)
    expect(html).toContain('Not checked'); expect(html).not.toContain('text-success')
  })
  it('shows what is built, missing and failed, and offers the repair as its own plan', async () => {
    streams(plan('a'))
    await sendToStudio(WS, 'build a CRM for my gym')
    const report = { counts: { planned: 5, built: 3, missing: 1, failed: 1 }, byKind: {}, items: [{ opId: 'a', kind: 'field', name: 'Members › Fee', status: 'missing', reason: 'it is not in the module' }, { opId: 'b', kind: 'form', name: 'Enquiry', status: 'failed', reason: 'no such field' }] }
    api.mockResolvedValueOnce({ ...plan('a'), lifecycle: 'failed', report, repair: { ops: [{ id: 'fix' }], planHash: 'c'.repeat(64), summary: 'A correction is ready.', plan: VIEW } })
    await approveServerRun(WS, cards()[0].id)
    const html = renderToStaticMarkup(<ServerRunCard item={cards()[0]} onApprove={() => {}} onCancel={() => {}} />)
    for (const t of ['3 built', '1 missing', '1 failed', 'Members › Fee', 'no such field']) expect(html).toContain(t)
    // no thread (no durable run): the repair is still offered, approved by its own hash
    expect(cards()[1]).toMatchObject({ lifecycle: 'awaiting_approval', planHash: 'c'.repeat(64), plan: VIEW })
    expect(api).toHaveBeenCalledTimes(1)
  })
})

describe('approval cards survive misleading partial replies',()=>{
  it('replaces streamed prose with the exact structured plan on the same reply',async()=>{
    apiStream.mockResolvedValueOnce(ndjson({t:'route',intent:'CHAT',ms:1},{t:'delta',text:"I've proposed adding the Candidates field."},{t:'route',intent:'MUTATE',ms:2},{t:'result',data:plan('a',{threadId:'relationship_plan'})}))
    await sendToStudio(WS,'Add a Candidates relationship field to Companies')
    expect(cards()).toHaveLength(1)
    expect(cards()[0]).toMatchObject({threadId:'relationship_plan',lifecycle:'awaiting_approval'})
    expect(texts().join(' ')).not.toContain("I've proposed adding")
    expect(api).not.toHaveBeenCalled()
    expect(renderToStaticMarkup(<ServerRunCard item={cards()[0]} onApprove={()=>{}} onCancel={()=>{}}/>)).toContain('Approve')
  })
  it('does not present phantom approval as an actual plan',async()=>{
    apiStream.mockResolvedValueOnce(ndjson({t:'route',intent:'CHAT',ms:1},{t:'delta',text:"I've proposed adding a field. It's waiting for your approval."},{t:'done',data:{response:"I've proposed adding a field. It's waiting for your approval.",route:'conversation',lifecycle:'applied',actions:[]}}))
    await sendToStudio(WS,'Add a Candidates relationship field to Companies')
    expect(cards()).toHaveLength(0)
    expect(texts().at(-1)).toContain('could not prepare an actual approval card')
  })
})
