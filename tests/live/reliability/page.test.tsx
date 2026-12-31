import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const apiStream = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api: vi.fn(async () => ({ ok: true })), apiStream }))

import { forceSemanticRouting, retryTurn, sendToStudio, useStudioStore, type ChatItem } from '#/stores/studioStore'

/** The part of the reliability set that happens on the page: what the person sees when the answer comes thrice, late or only in part. */
const VERSION = '1.0.0'
const WS = 'ws_page', TOTAL = 3
let ok = 0
const kept = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) })
const line = (o: object) => new TextEncoder().encode(`${JSON.stringify(o)}\n`)
function stream() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>
  const res = new Response(new ReadableStream<Uint8Array>({ start(c) { ctl = c } }))
  return { res, send: (...e: object[]) => e.forEach((x) => ctl.enqueue(line(x))), close: () => ctl.close(), cut: () => ctl.error(new TypeError('network reset')) }
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
const route = { t: 'route', intent: 'READ', ms: 5 }, finished = { t: 'activity', ev: { ms: 1, t: 'turn.done', turnId: 't' } }
const result = { t: 'result', data: { route: 'read', lifecycle: 'applied', ok: true, response: 'You have 4 customers.', actions: [] } }
const chat = () => useStudioStore.getState().sessions[WS]?.chat ?? []
const of = <K extends ChatItem['kind']>(kind: K) => chat().filter((c): c is Extract<ChatItem, { kind: K }> => c.kind === kind)
const running = () => !!useStudioStore.getState().sessions[WS]?.running

describe('page: one question, one status, one answer', () => {
  beforeEach(() => { apiStream.mockReset(); kept.clear(); forceSemanticRouting(false); useStudioStore.getState().reset(WS) })
  afterAll(() => console.info(`[genius-eval reliability v${VERSION}] page ${ok}/${TOTAL}`))

  it('three completions for one question are one card and one answer', async () => {
    const s = stream()
    apiStream.mockResolvedValueOnce(s.res)
    const sent = sendToStudio(WS, 'how many customers do I have')
    s.send(route, finished, result, finished, result, finished, result); s.close()
    await sent
    expect(of('user')).toHaveLength(1); expect(of('steps')).toHaveLength(1)
    expect(of('steps')[0].outcome).toBe('done')
    expect(of('assistant').map((c) => c.text)).toEqual(['You have 4 customers.'])
    ok++
  })
  it('a late answer: nothing is called done before it is there', async () => {
    const s = stream()
    apiStream.mockResolvedValueOnce(s.res)
    const sent = sendToStudio(WS, 'how many customers do I have')
    s.send(route); await tick(120)
    expect(running()).toBe(true); expect(of('steps')).toHaveLength(1)
    expect(of('steps')[0].outcome).not.toBe('done'); expect(of('assistant')).toHaveLength(0)
    s.send(finished, result); s.close(); await sent
    expect(running()).toBe(false); expect(of('assistant')).toHaveLength(1); expect(apiStream).toHaveBeenCalledTimes(1)
    ok++
  })
  it('a stream cut in the middle is not complete, and the retry replaces it', async () => {
    const s = stream(), again = stream()
    apiStream.mockResolvedValueOnce(s.res).mockResolvedValueOnce(again.res)
    const sent = sendToStudio(WS, 'what is a CRM')
    s.send({ ...route, intent: 'CHAT' }, { t: 'delta', text: 'A CRM keeps ' }); await tick(); s.cut(); await sent
    expect(of('steps').map((x) => x.outcome)).not.toContain('done')
    const broken = of('assistant').at(-1)!
    expect(broken.failure).toBeTruthy()
    again.send({ ...route, intent: 'CHAT' }, { t: 'delta', text: 'A CRM keeps customers.' }, { t: 'done', data: { ok: true, response: 'A CRM keeps customers.' } }); again.close()
    await retryTurn(WS, broken.id)
    expect(of('user')).toHaveLength(1); expect(of('assistant').map((c) => c.text)).toEqual(['A CRM keeps customers.'])
    const ids = apiStream.mock.calls.map((c) => (c[1] as { requestId: string }).requestId)
    expect(new Set(ids).size).toBe(1)
    ok++
  })
})
