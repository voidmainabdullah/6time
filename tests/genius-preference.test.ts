import { describe, expect, it } from 'vitest'
import { currencyAnswer, preferenceLines, readCurrencyQuestion, readPreference, type Pref } from '#/genius/memory/preference'
import { withPreferences } from '#/server/genius/preferenceTurn'
import { ApiError } from '#/server/http'

const NOW = Date.parse('2026-12-26T10:00:00Z')
describe('reading a dated preference', () => {
  it.each([
    ['Use GBP', { value: 'GBP' }],
    ['please use dollars for all amounts.', { value: 'USD' }],
    ['From 1 March use USD', { value: 'USD', from: '2027-03-01T00:00:00.000Z' }],
    ['switch to EUR from 2026-07-01', { value: 'EUR', from: '2026-07-01T00:00:00.000Z' }],
    ['GBP was always wrong', { wrong: 'GBP' }],
    ['GBP was always wrong, it is USD', { wrong: 'GBP', value: 'USD' }],
  ])('%s', (t, want) => expect(readPreference(t, NOW)).toEqual(want))
  it.each(['Use GBP leads for the report', 'GBP was never wrong', 'use 50 USD', 'from 31 February use USD', 'convert everything to USD', 'hello', 'create an invoice in USD'])('leaves "%s" alone', (t) => expect(readPreference(t, NOW)).toBeNull())
  it('answers for February, March and today, and never speaks of converting', () => {
    const prefs: Pref[] = [{ key: 'currency', value: 'GBP', from: '2000-01-01T00:00:00Z', to: '2027-03-01T00:00:00Z' }, { key: 'currency', value: 'USD', from: '2027-03-01T00:00:00Z', to: null }]
    expect(currencyAnswer(readCurrencyQuestion('Which currency on 2027-02-15?', NOW)!, prefs)).toMatch(/GBP/)
    expect(currencyAnswer(readCurrencyQuestion('which currency do we use from 2 March 2027?', NOW)!, prefs)).toMatch(/USD/)
    expect(currencyAnswer(readCurrencyQuestion('what currency do we use today?', NOW)!, prefs)).toMatch(/GBP/)
    expect(preferenceLines(prefs).join()).toMatch(/never converted/)
  })
})

describe('a preference as a turn', () => {
  const env = (text: string) => ({ workspaceId: 'w1', input: { type: 'text', text } }) as never
  const run = async (call: (fn: string, a: any) => unknown, text: string) => {
    const out: any[] = []
    for await (const e of withPreferences({ repo: { call: async (fn: string, a: any) => call(fn, a) } } as never, env(text), async function* () { yield { t: 'ordinary' } as never }, NOW)) out.push(e)
    return out
  }
  it('is answered without the ordinary turn and says when memory is off', async () => {
    expect((await run(() => ({ saved: false, memoryOff: true }), 'Use GBP')).at(-1).data.response).toMatch(/Memory is off/)
    expect((await run(() => ({ saved: true, prefs: [{ key: 'currency', value: 'GBP', from: '2000-01-01T00:00:00Z', to: null }] }), 'Use GBP')).filter((e) => e.t === 'done')).toHaveLength(1)
  })
  it('goes on as always without migration 1020, and for every other message without asking the database', async () => {
    expect(await run(() => { throw new ApiError(503, 'database_not_ready', 'x') }, 'Use GBP')).toEqual([{ t: 'ordinary' }])
    let asked = 0
    expect(await run(() => { asked++ }, 'hello')).toEqual([{ t: 'ordinary' }])
    expect(asked).toBe(0)
  })
})
