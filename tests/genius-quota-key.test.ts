import { beforeEach, describe, expect, it } from 'vitest'
import { quotaFor, resetQuota } from '#/genius/server/handlers'

describe('quota follows the API key', () => {
  beforeEach(() => resetQuota())
  it('the same key shares one tracker, so requests still add up', () => {
    expect(quotaFor({ GEMINI_API_KEY: 'key-A' })).toBe(quotaFor({ GEMINI_API_KEY: ' key-A ' }))
  })
  it('a new key does not inherit the old key\'s 429 cooldown or spent budget', () => {
    const a = quotaFor({ GEMINI_API_KEY: 'key-A' })
    a.cooldown('gemini-x', 3_600_000)
    expect(a.check('gemini-x', 10)).toMatchObject({ ok: false, reason: 'cooldown' })
    const b = quotaFor({ GEMINI_API_KEY: 'key-B' })
    expect(b).not.toBe(a)
    expect(b.check('gemini-x', 10)).toEqual({ ok: true })
    // switching back to the first key still sees its own cooldown (nothing is hidden, only separated)
    expect(quotaFor({ GEMINI_API_KEY: 'key-A' }).check('gemini-x', 10)).toMatchObject({ ok: false })
  })
  it('changing a limit setting starts a fresh tracker too', () => {
    const a = quotaFor({ GEMINI_API_KEY: 'k', GEMINI_RPD_LIMIT: '100' })
    expect(quotaFor({ GEMINI_API_KEY: 'k', GEMINI_RPD_LIMIT: '200' })).not.toBe(a)
  })
})
