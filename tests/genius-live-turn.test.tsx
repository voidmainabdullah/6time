import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => vi.fn())
const apiStream = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api, apiStream }))

import { ChatList } from '#/components/studio/ChatPanel'
import { ApiFailure } from '#/lib/api'
import { cancelStudio, forceSemanticRouting, retryTurn, sendToStudio, setDiscussOnly, useStudioStore, type ChatItem } from '#/stores/studioStore'

const WS = 'ws_live'
const store = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) })
const enc = (o: object) => new TextEncoder().encode(`${JSON.stringify(o)}\n`)
const ndjson = (...events: object[]) => new Response(new ReadableStream({ start(c) { for (const e of events) c.enqueue(enc(e)); c.close() } }))
/** a stream the test drives by hand */
function live() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>
  const res = new Response(new ReadableStream<Uint8Array>({ start(c) { ctl = c } }))
  return { res, send: (...e: object[]) => e.forEach((x) => ctl.enqueue(enc(x))), close: () => ctl.close(), fail: () => ctl.error(new TypeError('network reset')) }
}
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms))
const act = (ev: object) => ({ t: 'activity', ev: { ms: 1, ...ev } })
const route = (intent: string) => ({ t: 'route', intent, ms: 5 })
const chatActs = [act({ t: 'stage', stage: 'classify', status: 'running' }), act({ t: 'stage', stage: 'classify', status: 'done', detail: 'CHAT' }), route('CHAT'), act({ t: 'turn.admitted', turnId: 't1' }), act({ t: 'turn.routed', kind: 'converse', capability: 'chat.reply' }), act({ t: 'gate.allowed', capability: 'chat.reply', effect: 'read', rule: 'read', approval: 'none' }), act({ t: 'step.started', stepId: 'chat.reply' })]
const chat = () => useStudioStore.getState().sessions[WS]?.chat ?? []
const rails = () => chat().filter((c): c is Extract<ChatItem, { kind: 'steps' }> => c.kind === 'steps')
const assistants = () => chat().filter((c): c is Extract<ChatItem, { kind: 'assistant' }> => c.kind === 'assistant')
const sentIds = () => apiStream.mock.calls.map((c) => (c[1] as { requestId: string }).requestId)
const PLAN = (agents: object[] = []) => ({ route: 'write', lifecycle: 'awaiting_approval', ok: true, response: 'Plan ready. Nothing has been changed. Approve to apply.', planHash: 'b'.repeat(64), ops: [{ id: 'r' }], actions: [{ id: 'r', type: 'relation.add', dependsOn: [], status: 'planned' }], agents, strategy: 'orchestrator_workers' })
const mutateActs = (cap = 'studio.propose') => [act({ t: 'stage', stage: 'classify', status: 'running' }), act({ t: 'stage', stage: 'classify', status: 'done', detail: 'MUTATE' }), route('MUTATE'), act({ t: 'stage', stage: 'context', status: 'running' }), act({ t: 'stage', stage: 'context', status: 'done', detail: '5 modules' }), act({ t: 'turn.admitted', turnId: 't2' }), act({ t: 'turn.routed', kind: 'schema_change', capability: cap }), act({ t: 'gate.allowed', capability: cap, effect: 'read', rule: 'read', approval: 'none' }), act({ t: 'step.started', stepId: cap })]

describe('live Genius turns in the Studio chat', () => {
  beforeEach(() => { api.mockReset(); apiStream.mockReset(); store.clear(); forceSemanticRouting(false); useStudioStore.getState().reset(WS) })

  it('greeting: the activity card opens at once, moves with real stages, and the reply streams under it', async () => {
    const s = live()
    apiStream.mockResolvedValueOnce(s.res)
    const done = sendToStudio(WS, 'hi')
    await tick(0)
    // working before the server said anything: the request is in flight
    expect(rails()).toHaveLength(1)
    expect(rails()[0]).toMatchObject({ running: true })
    expect(rails()[0].steps.map((x) => [x.id, x.status])).toEqual([['intake', 'running']])
    expect(useStudioStore.getState().sessions[WS]?.running).toBe(true) // the Stop button shows
    s.send(...chatActs, { t: 'delta', text: 'Hello' })
    await tick()
    expect(rails()[0].steps.map((x) => [x.id, x.status])).toEqual([['intake', 'done'], ['classify', 'done'], ['gate', 'done'], ['respond', 'running']])
    expect(rails()[0].steps.find((x) => x.id === 'respond')!.detail).toMatch(/^first words after \d+/)
    expect(assistants()[0].text).toBe('Hello')
    s.send({ t: 'delta', text: '!' }, act({ t: 'turn.done', turnId: 't1' }), { t: 'done', data: { route: 'conversation', response: 'Hello!' } }); s.close()
    await done
    expect(rails()[0]).toMatchObject({ running: false, outcome: 'done', result: 'answer' })
    expect(rails()[0].steps.every((x) => x.status === 'done')).toBe(true)
    expect(assistants().map((a) => [a.text, a.incomplete])).toEqual([['Hello!', undefined]])
    expect(useStudioStore.getState().sessions[WS]?.running).toBe(false)
  })

  it('idea chat under Discuss Only: the flag travels to the server, and the answer is a plain reply', async () => {
    setDiscussOnly(WS, true)
    apiStream.mockResolvedValueOnce(ndjson(...chatActs, { t: 'delta', text: 'Nice idea: start with a waitlist.' }, act({ t: 'turn.done', turnId: 't1' }), { t: 'done', data: {} }))
    await sendToStudio(WS, 'I have an idea for a referral program')
    expect(apiStream.mock.calls[0][1]).toMatchObject({ input: { discussOnly: true, fullAccess: false, text: 'I have an idea for a referral program' } })
    expect(assistants()[0].text).toBe('Nice idea: start with a waitlist.')
    expect(chat().some((c) => c.kind === 'serverRun')).toBe(false)
  })

  it('build request / long multi-agent task: planning is visible while it runs, then the real agents and a Review & Apply card', async () => {
    const s = live()
    apiStream.mockResolvedValueOnce(s.res)
    const done = sendToStudio(WS, 'Build a CRM for my gym: members, trainers, classes, bookings and payments, with a revenue dashboard')
    await tick(0)
    s.send(...mutateActs(), { t: 'hb' }, { t: 'hb' })
    await tick()
    const mid = rails()[0]
    expect(mid.running).toBe(true)
    expect(mid.steps.map((x) => [x.id, x.status])).toEqual([['intake', 'done'], ['classify', 'done'], ['context', 'done'], ['gate', 'done'], ['plan', 'running']])
    expect(mid.steps.find((x) => x.id === 'context')!.detail).toBe('5 modules')
    s.send(act({ t: 'approval.required', planId: 'p', effects: ['write'] }), act({ t: 'turn.done', turnId: 't2' }), { t: 'result', data: PLAN([{ id: 'a1', agent: 'data', label: 'Data model agent', status: 'done', detail: '5 modules', opIds: [] }, { id: 'a2', agent: 'dash', label: 'Dashboard agent', status: 'done', detail: '1 dashboard', opIds: [] }, { id: 'a3', agent: 'wf', label: 'Workflow agent', status: 'skipped', detail: '', opIds: [] }]) }); s.close()
    await done
    const end = rails()[0]
    expect(apiStream.mock.calls[0][1]).toMatchObject({ input: { discussOnly: false, fullAccess: true } })
    expect(rails()).toHaveLength(1) // one card for the whole request, not a second planning rail
    expect(end).toMatchObject({ running: false, outcome: 'done', strategy: 'orchestrator_workers', result: 'draft' })
    expect(end.steps.map((x) => x.id)).toEqual(['intake', 'classify', 'context', 'gate', 'plan', 'approval', 'assign', 'agent', 'agent', 'agent', 'respond'])
    expect(end.steps.filter((x) => x.id === 'agent').map((x) => x.agent)).toEqual(['Data model agent', 'Dashboard agent', 'Workflow agent'])
    expect(chat().find((c) => c.kind === 'serverRun')).toMatchObject({ lifecycle: 'awaiting_approval', planHash: 'b'.repeat(64) })
    expect(api).not.toHaveBeenCalled() // nothing applied by proposing
  })

  it('relationship add: a change becomes a reviewable plan, never applied from the stream', async () => {
    apiStream.mockResolvedValueOnce(ndjson(...mutateActs(), act({ t: 'approval.required', planId: 'p', effects: ['write'] }), act({ t: 'turn.done', turnId: 't2' }), { t: 'result', data: PLAN() }))
    await sendToStudio(WS, 'Add a relationship: each deal belongs to one company')
    expect(chat().filter((c) => c.kind === 'serverRun')).toHaveLength(1)
    expect(rails()[0].steps.find((x) => x.id === 'approval')).toMatchObject({ status: 'done', label: 'Waiting for your approval' })
  })

  it('show latest leads (READ): retrieval and analysis progress, then the answer', async () => {
    apiStream.mockResolvedValueOnce(ndjson(route('READ'), act({ t: 'stage', stage: 'context', status: 'running' }), act({ t: 'stage', stage: 'context', status: 'done', detail: '3 modules' }), act({ t: 'turn.routed', kind: 'read', capability: 'studio.propose' }), act({ t: 'step.started', stepId: 'studio.propose' }), act({ t: 'turn.done', turnId: 't' }), { t: 'result', data: { route: 'read', lifecycle: 'applied', ok: true, response: 'Your 3 latest leads: Ana, Bo and Cy.', actions: [] } }))
    await sendToStudio(WS, 'show my latest leads')
    expect(rails()[0].steps.find((x) => x.id === 'analyze')).toMatchObject({ label: 'Analyzing your workspace', status: 'done' })
    expect(assistants().at(-1)!.text).toBe('Your 3 latest leads: Ana, Bo and Cy.')
  })

  it('analyze sales: a typed report arrives with the activity', async () => {
    const report = { type: 'report', title: 'Sales', generatedAt: '2026-12-21T10:00:00Z', summary: 'Sales overview', kpis: [{ label: 'Won', value: '12' }] }
    apiStream.mockResolvedValueOnce(ndjson(route('READ'), act({ t: 'turn.routed', kind: 'read', capability: 'studio.propose' }), act({ t: 'step.started', stepId: 'studio.propose' }), act({ t: 'turn.done', turnId: 't' }), { t: 'result', data: { route: 'read', lifecycle: 'applied', ok: true, response: 'Sales overview', presentation: report, actions: [] } }))
    await sendToStudio(WS, 'Analyze my sales')
    expect((assistants().at(-1) as { presentation?: { type: string } }).presentation?.type).toBe('report')
    expect(rails()[0]).toMatchObject({ outcome: 'done', result: 'answer' })
  })

  it('the exact no_plan 422 becomes a conversational clarification, with no fake review or duplicate failure',async()=>{
    const request='Add a relationship to Deals'
    apiStream.mockResolvedValueOnce(ndjson(...mutateActs(),{t:'error',status:422,code:'no_plan',message:'I understood the requested change, but could not prepare a valid plan. Nothing was changed.',retryable:false,traceId:'private_trace'}))
    await sendToStudio(WS,request)
    const a=assistants().at(-1)!
    expect(a.tone).toBeUndefined()
    expect(a.recovery).toMatchObject({kind:'clarify',code:'no_plan',status:422})
    expect(useStudioStore.getState().sessions[WS]?.openQuestion).toMatchObject({request,question:a.recovery!.question})
    expect(chat().some(c=>c.kind==='serverRun')).toBe(false)
    expect(rails()[0]).toMatchObject({outcome:'done',result:'plain'})
    const html=renderToStaticMarkup(<ChatList chat={chat()} running={false} waiting={false}/>)
    expect(html).not.toContain('This could not be completed')
    expect(html).not.toContain('private_trace')
    expect(html).not.toContain('no_plan')
 })
 it('uses the server-generated recovery text and keeps its question available without a second request',async()=>{
    const response='I need to know how the Candidates relationship should work. Which direction? Nothing was changed.'
    apiStream.mockResolvedValueOnce(ndjson(...mutateActs(),{t:'result',data:{ok:true,route:'conversation',lifecycle:'needs_input',response,actions:[],recovery:{kind:'clarify',question:'Which direction?',code:'no_plan',status:422}}}))
    await sendToStudio(WS,'Add a relationship for Candidates')
    expect(assistants().at(-1)?.text).toBe(response)
    expect(useStudioStore.getState().sessions[WS]?.openQuestion?.question).toBe('Which direction?')
    expect(apiStream).toHaveBeenCalledOnce()
    expect(api).not.toHaveBeenCalled()
 })
  it('Gemini timeout: a visible, retryable error with its code and trace id; not re-sent automatically', async () => {
    apiStream.mockResolvedValueOnce(ndjson(...chatActs, act({ t: 'step.failed', stepId: 'chat.reply', verification: false }), act({ t: 'turn.error', turnId: 't1' }), { t: 'error', status: 504, code: 'ai_timeout', message: 'The AI model took too long to answer. Nothing was changed.', retryable: true, traceId: 'trace_gem' }))
    await sendToStudio(WS, 'write me a long poem')
    expect(apiStream).toHaveBeenCalledTimes(1)
    const e = assistants().at(-1)!
    expect(e).toMatchObject({ tone: 'error', failure: { kind: 'timeout', code: 'ai_timeout', status: 504, traceId: 'trace_gem' } })
    expect(e.retry?.request).toBe('write me a long poem')
    expect(rails()[0]).toMatchObject({ outcome: 'failed' })
    expect(rails()[0].steps.find((x) => x.id === 'respond')!.status).toBe('error')
  })

  it('Supabase outage: a database error, kept apart from "could not reach the server"', async () => {
    apiStream.mockResolvedValueOnce(ndjson(route('READ'), act({ t: 'stage', stage: 'context', status: 'running' }), act({ t: 'stage', stage: 'context', status: 'failed' }), { t: 'error', status: 500, code: 'db_error', message: 'The database request failed. Please try again.', retryable: true }))
    await sendToStudio(WS, 'how many deals are open?')
    expect(assistants().at(-1)!.failure).toMatchObject({ kind: 'database', code: 'db_error' })
    expect(assistants().at(-1)!.text).not.toMatch(/reach the server/)
    expect(rails()[0].steps.find((x) => x.id === 'context')!.status).toBe('error')
  })

  it('403 and session expiry are not retried, automatically or by a button', async () => {
    apiStream.mockRejectedValueOnce(new ApiFailure(403, 'forbidden', 'nope'))
    await sendToStudio(WS, 'delete every module')
    expect(apiStream).toHaveBeenCalledTimes(1)
    expect(assistants().at(-1)).toMatchObject({ failure: { kind: 'forbidden' } })
    expect(assistants().at(-1)!.retry).toBeUndefined()
    apiStream.mockRejectedValueOnce(new ApiFailure(401, 'unauthorized', 'Please sign in again.'))
    await sendToStudio(WS, 'hello again')
    expect(assistants().at(-1)).toMatchObject({ failure: { kind: 'session_expired' } })
    expect(assistants().at(-1)!.retry).toBeUndefined()
  })

  it('interrupted stream: the partial answer stays, marked incomplete with a retry; the retry replaces it', async () => {
    const s = live()
    apiStream.mockResolvedValueOnce(s.res)
    const done = sendToStudio(WS, 'explain lead scoring')
    await tick(0)
    s.send(...chatActs, { t: 'delta', text: 'Lead scoring ranks' })
    await tick()
    s.fail()
    await done
    const cut = assistants()[0]
    expect(cut).toMatchObject({ text: 'Lead scoring ranks', incomplete: true, failure: { kind: 'interrupted' } })
    expect(rails()[0]).toMatchObject({ outcome: 'failed' })
    expect(apiStream).toHaveBeenCalledTimes(1) // text was on screen: not re-sent behind the person's back
    // Try again: the same request id, so the server replays the finished reply instead of a second model call
    apiStream.mockResolvedValueOnce(ndjson(route('CHAT'), { t: 'delta', text: 'Lead scoring ranks leads by fit.' }, { t: 'done', data: { turn: { replayed: true } } }))
    await retryTurn(WS, cut.id)
    expect(sentIds()[1]).toBe(sentIds()[0])
    expect(apiStream.mock.calls[1][1]).toMatchObject({ input: { text: 'explain lead scoring' } })
    expect(assistants().map((a) => [a.text, !!a.incomplete])).toEqual([['Lead scoring ranks leads by fit.', false]]) // the stale partial is gone
    expect(rails()).toHaveLength(1)
    expect(rails()[0]).toMatchObject({ outcome: 'done' })
  })

  it('same request retried: automatic retries and the manual retry all carry one request id; a deliberate new send gets a new one', async () => {
    apiStream.mockRejectedValue(new ApiFailure(0, 'network', 'Could not reach the server.'))
    await sendToStudio(WS, 'show my latest leads')
    expect(apiStream).toHaveBeenCalledTimes(3) // the first try and two quiet retries
    expect(rails()[0].steps.filter((x) => x.id === 'reconnect')).toHaveLength(2)
    const err = assistants().at(-1)!
    expect(err).toMatchObject({ tone: 'error', failure: { kind: 'network' } })
    expect(err.failure?.requestId).toBe(sentIds()[0])
    apiStream.mockReset()
    apiStream.mockResolvedValueOnce(ndjson(route('READ'), { t: 'result', data: { route: 'read', lifecycle: 'applied', ok: true, response: 'Ana, Bo and Cy.', actions: [] } }))
    await retryTurn(WS, err.id)
    const all = [err.failure!.requestId!, ...sentIds()]
    expect(new Set(all).size).toBe(1)
    expect(chat().some((c) => c.id === err.id)).toBe(false) // the stale error is cleared once the retry succeeded
    expect(assistants().map((a) => a.text)).toEqual(['Ana, Bo and Cy.'])
    expect(chat().filter((c) => c.kind === 'user').map((c) => (c as { text: string }).text)).toEqual(['show my latest leads']) // the retry is not a new message
    apiStream.mockResolvedValueOnce(ndjson(route('READ'), { t: 'result', data: { route: 'read', lifecycle: 'applied', ok: true, response: 'Ana, Bo and Cy.', actions: [] } }))
    await sendToStudio(WS, 'show my latest leads')
    expect(sentIds().at(-1)).not.toBe(all[0])
  })

  it('a retry that fails again replaces the old error instead of stacking a second one', async () => {
    apiStream.mockResolvedValue(ndjson(route('READ'), { t: 'error', status: 500, code: 'db_error', message: 'x', retryable: true }))
    await sendToStudio(WS, 'open deals')
    const first = assistants().at(-1)!
    await retryTurn(WS, first.id)
    expect(assistants().filter((a) => a.tone === 'error')).toHaveLength(1)
    expect(assistants().at(-1)!.retry?.requestId).toBe(first.retry?.requestId)
  })

  it('Stop ends the stream: the card says cancelled, nothing is shown as an error, and the composer is free again', async () => {
    apiStream.mockImplementationOnce(async (_p: string, _b: unknown, signal: AbortSignal) => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc(route('MUTATE'))); signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) } })))
    const done = sendToStudio(WS, 'build a CRM for a dentist')
    await tick()
    expect(useStudioStore.getState().sessions[WS]?.running).toBe(true)
    cancelStudio(WS)
    await done
    expect(useStudioStore.getState().sessions[WS]?.running).toBe(false)
    expect(rails()[0]).toMatchObject({ running: false, outcome: 'cancelled' })
    expect(assistants().some((a) => a.tone === 'error')).toBe(false)
    expect(apiStream).toHaveBeenCalledTimes(1)
  })
})

describe('the chat shows failures usefully', () => {
  const failure = { kind: 'interrupted' as const, code: 'stream_truncated', status: 0, traceId: 'abc123def', requestId: 'req_1234567890' }
  it('an incomplete answer keeps its text, says it is incomplete, offers Try again and the diagnostics', () => {
    const items: ChatItem[] = [{ id: 'a', kind: 'assistant', text: 'Half of it', incomplete: true, failure, retry: { request: 'x', requestId: 'req_1234567890' } }]
    const html = renderToStaticMarkup(<ChatList chat={items} waiting={false} running={false} onRetryItem={() => {}} />)
    expect(html).toContain('data-testid="incomplete-response"')
    expect(html).toContain('finish this reply: connection dropped')
    expect(html).toContain('data-testid="retry-response"')
    expect(html).toContain('Copy support details')
    expect(html).not.toContain('stream_truncated')
    expect(html).not.toContain('abc123def')
  })
  it('an error without a retry has no Try again; a retry in progress is disabled', () => {
    const forbidden: ChatItem = { id: 'b', kind: 'assistant', tone: 'error', text: 'You do not have permission.', failure: { kind: 'forbidden', code: 'forbidden', status: 403 } }
    expect(renderToStaticMarkup(<ChatList chat={[forbidden]} waiting={false} running={false} onRetryItem={() => {}} />)).not.toContain('retry-response')
    const busy: ChatItem = { id: 'c', kind: 'assistant', tone: 'error', text: 'x', failure, retry: { request: 'x', requestId: 'r' }, retrying: true }
    const html = renderToStaticMarkup(<ChatList chat={[busy]} waiting={false} running={true} onRetryItem={() => {}} />)
    expect(html).toContain('Retrying…')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="retry-response"/)
  })
})
