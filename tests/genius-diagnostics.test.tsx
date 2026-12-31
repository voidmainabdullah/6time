// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActivityCard } from '#/components/studio/ActivityCard'
import { clockOf, diagnosticsText, parseServerTiming, startClock, type CardTimes, type TurnDiag } from '#/genius/service/turnDiagnostics'
import { slowPart } from '#/genius/service/turnTimings'
import { turnStream } from '#/genius/service/turnClient'

const REQ = 'req_0123456789abcdef01234567', TRACE = 'a'.repeat(32), BUILD = 'apbu_XlqvJ9kxRY4Qo'
const card = (o: Partial<CardTimes> = {}): CardTimes => ({ running: false, outcome: 'done', ms: 22_000, startedAt: 1_766_664_000_000, steps: [], ...o })
const diag = (o: Partial<TurnDiag> = {}): TurnDiag => ({ request: REQ, trace: TRACE, tries: 1, refusals: 0, stages: {}, ...o })
/** the numbers of the stage table: every row but the total */
const table = (t: string) => {
  const rows = t.split('Stages, one after the other\n')[1].split('\n\n')[0].split('\n').map((l) => [l.slice(2, 56).trim(), Number(/(\d+) ms$/.exec(l)![1])] as const)
  return { total: rows.at(-1)![1], sum: rows.slice(0, -1).reduce((n, r) => n + r[1], 0), of: Object.fromEntries(rows) }
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('the copied text', () => {
  it('accounts for the whole time: the stages, taken apart where the host reported on itself, plus what is unaccounted, are the total', () => {
    const t = diagnosticsText(card({ diag: diag({ stages: { prepare: 20, session: 6000.4, wait: 11_540, route: 3, model: 1500, answer: 900 }, server: { auth: 260, config: 90, parse: 1, ready: 270, n: 1 }, host: { lookup: 3, build: 20, code: 8743, render: 11_487 }, build: BUILD }) }))
    const { total, sum, of } = table(t)
    expect(total).toBe(22_000); expect(sum).toBe(total)
    expect(of).toMatchObject({ 'Waiting for the sign-in token': 6000, 'Hosting: loading the server code': 8743, 'Hosting: starting the server': 11_487 - 8743 - 270, 'Server: checking the sign-in and the request': 270, 'Network, and what nobody reported': 53, Unaccounted: 22_000 - 20 - 6000 - 11_540 - 3 - 1500 - 900 })
    for (const s of [REQ, TRACE, BUILD, 'Status: completed', 'retries 0']) expect(t).toContain(s)
  })
  it.each([['more than the wait', { code: 9000, render: 20_000 }], ['nothing', undefined], ['less than the server', { code: 10, render: 5 }]])('still adds up when the host reports %s', (_n, host) => {
    const { total, sum } = table(diagnosticsText(card({ ms: 900, diag: diag({ stages: { prepare: 1.5, session: 2.5, wait: 1000 }, server: { ready: 300 }, host }) })))
    expect(sum).toBe(total); expect(total).toBeGreaterThanOrEqual(900)
  })
  it('a card without measurements still says how long it took and what its steps were', () => {
    const t = diagnosticsText(card({ ms: 1200, outcome: 'failed', steps: [{ id: 'design', status: 'error', ms: 1100 }] }))
    expect(t).toContain('Status: failed'); expect(t).toContain('design: error, 1100 ms'); expect(table(t)).toMatchObject({ total: 1200, sum: 1200 })
  })
  it('never holds a message, an email, a token, a key or an address, wherever one was put', () => {
    const secrets = ['my private message', 'ali@example.com', `${'eyJhbGciOiJIUzI1NiJ9'}.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJl`, 'sb_secret_0123456789abcdef', 'AIzaSyA0123456789abcdefghij', 'https://x.supabase.co/auth/v1/token?grant_type=refresh_token&apikey=abc']
    for (const s of secrets) {
      const bad = s as never
      const t = diagnosticsText(card({ outcome: bad, steps: [{ id: s, status: 'done', ms: 5 }, { id: 'intake', status: s }, { id: 'classify', status: 'done', ms: bad, label: s, detail: s, lines: [s] } as never], diag: { request: s, trace: s, build: s, tries: bad, refusals: bad, stages: { session: bad, [s]: 5 }, firstEvent: bad, firstText: bad, paint: bad, server: { auth: bad, [s]: 4 }, host: { code: bad, [s]: 4 }, signIn: { calls: bad, ms: bad }, net: { dns: bad, connect: bad, tls: bad, ttfb: bad, download: bad }, [s]: s } as never }))
      for (const part of [s, ...s.split(/[?&\s]/)].filter((x) => x.length > 7)) expect(t).not.toContain(part)
      expect(t).not.toMatch(/@|https?:|\?|eyJ|sb_|AIza/)
    }
  })
  it('reads only the known parts of the hosting header', () => {
    expect(parseServerTiming('lookup;dur=3, build;dur=0, code;dur=1376, render;dur=4811.4')).toEqual({ lookup: 3, build: 0, code: 1376, render: 4811 })
    expect(parseServerTiming('user;desc="ali@example.com", token;dur=5, code;dur=abc')).toBeUndefined()
    expect(parseServerTiming(null)).toBeUndefined()
  })
})

describe('the clock of a turn', () => {
  const line = (o: object) => new TextEncoder().encode(`${JSON.stringify(o)}\n`)
  const events = [{ t: 'received', took: { auth: 120, config: 40, ready: 130, n: 1, evil: 'x' } }, { t: 'route', intent: 'CHAT', ms: 1 }, { t: 'delta', text: 'my private answer' }, { t: 'done', data: {} }]
  const after = (ms: number, evs: object[] = events, headers = {}) => new Promise<Response>((r) => setTimeout(() => r(new Response(new ReadableStream({ start(c) { for (const e of evs) c.enqueue(line(e)); c.close() } }), { headers })), ms))
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }) })

  it('puts a slow start, a dropped try and its pause where they belong, and stops at the end', async () => {
    const started = Date.now(); let n = 0
    const transport = () => (n++ ? after(3000, events, { 'x-whop-build': BUILD, 'server-timing': 'code;dur=1500, render;dur=2900' }) : new Promise<Response>((_r, no) => setTimeout(() => no(new TypeError('dropped')), 2000)))
    await vi.advanceTimersByTimeAsync(40)
    const run = turnStream('studio', 'ws1', 'my private message', { requestId: REQ, startedAt: started, transport })
    await vi.advanceTimersByTimeAsync(1000)
    const during = clockOf(REQ)!.read()
    expect(Math.round(during.stages.wait!)).toBe(1000); expect(Math.round(during.stages.prepare!)).toBe(40)
    await vi.advanceTimersByTimeAsync(10_000); await run
    const d = clockOf(REQ)!.read()
    expect(d).toMatchObject({ tries: 2, build: BUILD, host: { code: 1500, render: 2900 }, server: { auth: 120, config: 40, ready: 130, n: 1 } })
    expect(d.server).not.toHaveProperty('evil')
    expect(Math.round(d.stages.retry!)).toBe(2600); expect(Math.round(d.stages.wait!)).toBe(3000)
    const t = diagnosticsText(card({ ms: 5640, diag: d }))
    expect(table(t)).toMatchObject({ total: 5640, sum: 5640, of: { Unaccounted: 0 } })
    expect(t).not.toMatch(/private/)
    await vi.advanceTimersByTimeAsync(5000)
    expect(clockOf(REQ)!.read().stages).toEqual(d.stages)
  })
  it('a refused token: the lost trip and the renewal each have their own line', async () => {
    const c = startClock('req_refused1', TRACE)
    c.try(1); c.sent(); await vi.advanceTimersByTimeAsync(4000); c.refused(); await vi.advanceTimersByTimeAsync(300); c.sent(); await vi.advanceTimersByTimeAsync(500); c.heard(); c.stop()
    const d = c.read()
    expect([d.stages.refused, d.stages.renew, d.stages.wait].map((x) => Math.round(x!))).toEqual([4000, 300, 500])
    expect(d.refusals).toBe(1)
  })
  it('a failed try before the answer is not called the AI model', () => {
    expect(slowPart({ trace: TRACE, tries: 2, session: 0, wait: 200, route: 7000, first: 7400, server: { ready: 100 } })).toBeUndefined()
    expect(slowPart({ trace: TRACE, tries: 1, session: 0, wait: 200, route: 210, first: 7400, server: { ready: 100 } })).toBe('7.2s was the AI model')
  })
})

describe('the button', () => {
  const item = (o: object) => ({ id: 'c1', kind: 'steps', steps: [{ id: 'intake', key: 'intake', label: 'Connecting to Genius', status: 'done', ms: 5 }], running: false, startedAt: Date.now() - 3000, ms: 3000, outcome: 'done', diag: diag({ stages: { prepare: 3000 } }), ...o }) as never
  const clipboard = (f?: (t: string) => Promise<void>) => { const w = vi.fn(f ?? (async () => undefined)); vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: w } })); return w }

  it.each([
    ['a finished conversation', { lane: 'chat' }, 'completed'],
    ['a conversation still running', { lane: 'open', running: true, ms: undefined, outcome: undefined }, 'in progress'],
    ['work still running', { lane: 'work', running: true, ms: undefined, outcome: undefined }, 'in progress'],
    ['finished work', { lane: 'work' }, 'completed'],
    ['a failure', { lane: 'open', outcome: 'failed' }, 'failed'],
    ['a cancelled request', { lane: 'open', outcome: 'cancelled' }, 'cancelled'],
  ])('is on the card of %s', async (_n, o, status) => {
    const w = clipboard()
    render(<ActivityCard item={item(o)} />)
    // the finished rail is folded: the button is in its details
    if (!screen.queryByTestId('copy-diagnostics')) fireEvent.click(screen.getAllByRole('button', { expanded: false })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }))
    await screen.findByRole('button', { name: 'Diagnostics copied' })
    expect(w).toHaveBeenCalledTimes(1); expect(w.mock.calls[0][0]).toContain(`Status: ${status}`)
  })
  it('falls back to the older way of copying when the clipboard is refused', async () => {
    clipboard(async () => { throw new Error('denied') })
    const exec = vi.fn(() => true); Object.assign(document, { execCommand: exec })
    render(<ActivityCard item={item({ lane: 'chat' })} />)
    fireEvent.click(screen.getByTestId('copy-diagnostics'))
    await screen.findByRole('button', { name: 'Diagnostics copied' })
    expect(exec).toHaveBeenCalledWith('copy')
  })
  it('shows the text to copy by hand when neither works', async () => {
    clipboard(async () => { throw new Error('denied') })
    Object.assign(document, { execCommand: () => false })
    render(<ActivityCard item={item({ lane: 'chat' })} />)
    fireEvent.click(screen.getByTestId('copy-diagnostics'))
    await waitFor(() => expect((screen.getByTestId('diagnostics-text') as HTMLTextAreaElement).value).toContain(REQ))
    expect(screen.queryByRole('button', { name: 'Diagnostics copied' })).toBeNull()
  })
})
