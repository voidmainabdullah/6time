import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => vi.fn())
const apiStream = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api, apiStream }))

import { ServerRunCard } from '#/components/studio/ServerRunCard'
import { ApiFailure } from '#/lib/api'
import { approveServerRun, forceSemanticRouting, sendToStudio, useStudioStore } from '#/stores/studioStore'

const WS = 'ws_ui'
const store = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) })
const PLAN = { route: 'write', lifecycle: 'awaiting_approval', ok: true, response: 'Plan ready with 2 actions. Nothing has been changed. Approve to apply.', planHash: 'a'.repeat(64), ops: [{ id: 'm' }, { id: 'f' }], actions: [{ id: 'm', type: 'module.create', dependsOn: [], status: 'planned' }, { id: 'f', type: 'field.add', dependsOn: ['m'], status: 'planned' }] }
/** a streamed turn as the server sends it: newline-delimited JSON events */
const ndjson = (...events: object[]) => new Response(new ReadableStream({ start(c) { for (const e of events) c.enqueue(new TextEncoder().encode(`${JSON.stringify(e)}\n`)); c.close() } }))
const route = (intent: string) => ({ t: 'route', intent, ms: 12 })
const chat = () => useStudioStore.getState().sessions[WS]?.chat ?? []

describe('Genius UI -> server execution', () => {
  // these tests are about the server path behind the keyword rules; the router has its own tests (studio-semantic-routing)
  beforeEach(() => { api.mockReset(); apiStream.mockReset(); store.clear(); forceSemanticRouting(false); useStudioStore.getState().reset?.(WS) })

  it("with the path switched on, a command shows the server plan (nothing is executed by proposing)", async () => {
    store.set('genius.serverExecution', '1')
    apiStream.mockResolvedValueOnce(ndjson(route('MUTATE'), { t: 'result', data: PLAN }))
    await sendToStudio(WS, 'create a students module with a parent phone field')
    const card = chat().find((c) => c.kind === 'serverRun') as Extract<ReturnType<typeof chat>[number], { kind: 'serverRun' }>
    expect(card.lifecycle).toBe('awaiting_approval')
    expect(card.planHash).toBe('a'.repeat(64))
    // the browser sends the raw message and lets the server decide what it is: no routing words travel with it
    expect(apiStream).toHaveBeenCalledWith('/api/genius/turn', expect.objectContaining({ surface: 'studio', workspaceId: WS, stream: true, input: expect.objectContaining({ type: 'text', text: 'create a students module with a parent phone field' }) }), expect.any(AbortSignal), expect.anything())
    expect(api).not.toHaveBeenCalled() // nothing executed by proposing
  })

  it('approving sends the exact reviewed ops and hash, then shows the server-verified statuses', async () => {
    store.set('genius.serverExecution', '1')
    apiStream.mockResolvedValueOnce(ndjson(route('MUTATE'), { t: 'result', data: PLAN }))
    await sendToStudio(WS, 'create a students module with a parent phone field')
    const id = chat().find((c) => c.kind === 'serverRun')!.id
    api.mockResolvedValueOnce({ ...PLAN, lifecycle: 'applied', ok: true, runId: 'run_1', response: 'Applied 2 changes and confirmed each by reading it back. Nothing is published or sent.', actions: PLAN.actions.map((a) => ({ ...a, status: 'done' })) })
    await approveServerRun(WS, id)
    const [path, opts] = api.mock.calls[0]!
    expect(path).toBe('/api/genius/turn')
    expect(opts.body).toMatchObject({ surface: 'studio', input: { type: 'capability', capability: 'studio.approve', args: { planHash: 'a'.repeat(64), ops: PLAN.ops } } })
    const done = chat().find((c) => c.id === id) as any
    expect(done.lifecycle).toBe('applied')
    expect(done.actions.every((a: any) => a.status === 'done')).toBe(true)
    expect(done.runId).toBe('run_1')
    await approveServerRun(WS, id) // an applied card cannot be approved again
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('a server proposal error is shown and nothing is queued', async () => {
    store.set('genius.serverExecution', '1')
    apiStream.mockRejectedValueOnce(new ApiFailure(422, 'proposal_invalid', "The assistant's plan was incomplete. Nothing was changed."))
    await sendToStudio(WS, 'create a students module')
    expect(chat().some((c) => c.kind === 'serverRun')).toBe(false)
    expect(chat().some((c) => c.kind === 'assistant' && /Nothing was changed/.test(c.text))).toBe(true)
  })

  it('an unreachable server is a visible retryable error: the command is NOT run locally (no fallback past approval)', async () => {
    apiStream.mockRejectedValue(new ApiFailure(0, 'network', 'Could not reach the server.'))
    await sendToStudio(WS, 'create a students module with a parent phone field')
    expect(chat().some((c) => c.kind === 'serverRun')).toBe(false)
    expect(chat().some((c) => c.kind === 'assistant' && /nothing was changed/i.test(c.text) && !!c.retry && c.failure?.kind === 'network')).toBe(true)
    // nothing else was drafted or applied in the browser
    expect(chat().some((c) => c.kind !== 'user' && c.kind !== 'assistant' && c.kind !== 'steps')).toBe(false)
    apiStream.mockReset()
  })

  it('a conversational message streams back: the first words show before the answer is finished, and nothing is planned', async () => {
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    const enc = (o: object) => new TextEncoder().encode(`${JSON.stringify(o)}\n`)
    apiStream.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(c) { ctl = c } })))
    const done = sendToStudio(WS, 'hey there')
    await Promise.resolve(); await Promise.resolve()
    ctl.enqueue(enc(route('CHAT'))); ctl.enqueue(enc({ t: 'delta', text: 'Hel' }))
    await new Promise((r) => setTimeout(r, 20))
    expect((chat().find((c) => c.kind === 'assistant') as { text: string } | undefined)?.text).toBe('Hel') // visible while the model is still writing
    ctl.enqueue(enc({ t: 'delta', text: 'lo!' })); ctl.enqueue(enc({ t: 'done', data: { route: 'conversation', response: 'Hello!' } })); ctl.close()
    await done
    expect(chat().filter((c) => c.kind === 'assistant').map((c) => (c as { text: string }).text)).toEqual(['Hello!'])
    expect(chat().some((c) => c.kind === 'serverRun')).toBe(false)
    // the live activity card of the turn settles as done
    expect(chat().filter((c) => c.kind === 'steps').map((c) => (c as { outcome?: string; running: boolean }).outcome)).toEqual(['done'])
    expect(api).not.toHaveBeenCalled()
    expect(useStudioStore.getState().sessions[WS]?.running).toBe(false)
  })

  it('a question about the data is answered by the server from the workspace (no browser guesswork)', async () => {
    apiStream.mockResolvedValueOnce(ndjson(route('READ'), { t: 'result', data: { route: 'read', lifecycle: 'applied', ok: true, response: 'You have 12 students.', actions: [] } }))
    await sendToStudio(WS, 'how many students do I have?')
    expect(chat().some((c) => c.kind === 'assistant' && /12 students/.test(c.text))).toBe(true)
  })

  it('server data answers arrive as a typed report in the chat; conversation falls back to the existing path', async () => {
    store.set('genius.serverExecution', '1')
    const report = { type: 'report', title: 'Fees report', generatedAt: '2026-12-12T10:00:00Z', summary: 'Fees overview', kpis: [{ label: 'sum of Amount in Fees', value: '1,250' }] }
    apiStream.mockResolvedValueOnce(ndjson(route('READ'), { t: 'result', data: { route: 'read', lifecycle: 'applied', ok: true, response: 'Fees overview', presentation: report, actions: [] } }))
    await sendToStudio(WS, 'Analyze my Fees data. Do not modify anything.')
    const a = chat().find((c) => c.kind === 'assistant' && (c as any).presentation) as any
    expect(a.presentation.type).toBe('report')
    expect(chat().some((c) => c.kind === 'serverRun')).toBe(false)
  })

  it('the card renders every action with its status and dependencies; approve only while awaiting approval', () => {
    const item = { id: 'c', kind: 'serverRun' as const, request: 'x', ops: [], planHash: 'a'.repeat(64), lifecycle: 'failed', response: 'Partly applied (1 of 3 done). Nothing is published.', actions: [{ id: 'a', type: 'module.create', dependsOn: [], status: 'done' }, { id: 'b', type: 'field.add', dependsOn: ['x'], status: 'failed', error: 'That module does not exist.' }, { id: 'c', type: 'workflow.create', dependsOn: ['b'], status: 'blocked' }] }
    const html = renderToStaticMarkup(<ServerRunCard item={item} onApprove={() => {}} onCancel={() => {}} />)
    expect(html).toContain('data-status="done"')
    expect(html).toContain('data-status="failed"')
    expect(html).toContain('data-status="blocked"')
    expect(html).toContain('That module does not exist.')
    expect(html).not.toContain('server-run-approve')
    expect(renderToStaticMarkup(<ServerRunCard item={{ ...item, lifecycle: 'awaiting_approval' }} onApprove={() => {}} onCancel={() => {}} />)).toContain('server-run-approve')
  })
})

describe('the server decides whether a message is a change', () => {
  beforeEach(() => { api.mockReset(); apiStream.mockReset(); store.clear(); forceSemanticRouting(false); useStudioStore.getState().reset?.(WS) })
  it('a build message the server answers as conversation is never drafted or applied by the browser', async () => {
    apiStream.mockResolvedValueOnce(ndjson(route('READ'), { t: 'result', data: { route: 'conversation', lifecycle: 'applied', ok: true, response: 'x', actions: [] } }))
    await sendToStudio(WS, 'create a students module with a parent phone field').catch(() => undefined)
    const s = useStudioStore.getState().sessions[WS]
    expect(s?.chat.some((c) => c.kind === 'serverRun')).toBe(false)
    expect(s?.config ?? null).toBeNull()
    expect(s?.recordDraft ?? null).toBeNull()
  })
})
