import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, type TestDb } from '../sql/harness'
import { openEval } from './eval/runner'
import { DIMENSIONS, SCENARIOS, VERSION } from './eval/scenarios'

/**
 * The Genius evaluation set, deterministic and without a key (docs/genius-intelligence.md). It is part of the normal suite.
 *   EVAL_SET=tuning bunx vitest run tests/live/eval.test.ts     while changing something: the held-out scenarios are not run
 *   EVAL_SET=heldout ...                                         the held-out ones only
 *   EVAL_SHOW=1 ...                                              prints what each failing turn answered
 */
const SET = process.env.EVAL_SET
const chosen = SCENARIOS.filter((s) => (SET === 'tuning' ? !s.heldout : SET === 'heldout' ? s.heldout : true))
const passed = new Map<string, boolean>()
let db: TestDb, evaluation: ReturnType<typeof openEval>
const realFetch = globalThis.fetch
const env = { EXECUTION_SIGNING_SECRET: 'eval-signing-secret-not-a-real-one-0123456789', GEMINI_API_KEY: 'scripted' }
const had = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))

beforeAll(async () => { Object.assign(process.env, env); db = await createTestDb(); evaluation = openEval(db) }, 120_000)
afterAll(async () => {
  globalThis.fetch = realFetch
  for (const [k, v] of Object.entries(had)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  await db?.close()
  const rate = (xs: typeof chosen) => `${xs.filter((s) => passed.get(s.id)).length}/${xs.length}`
  console.log(`[genius-eval ${VERSION}] ${DIMENSIONS.map((d) => `${d} ${rate(chosen.filter((s) => s.dim === d))}`).join(' · ')} · held out ${rate(chosen.filter((s) => s.heldout))} · all ${rate(chosen)}`)
})

describe('the evaluation set itself', () => {
  it('has at least 60 distinct scenarios over every dimension, at least 15 of them held out', () => {
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(SCENARIOS.length)
    expect(new Set(SCENARIOS.map((s) => JSON.stringify([s.world, s.steps]))).size).toBe(SCENARIOS.length)
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(60)
    expect(SCENARIOS.filter((s) => s.heldout).length).toBeGreaterThanOrEqual(15)
    for (const d of DIMENSIONS) expect(SCENARIOS.some((s) => s.dim === d), d).toBe(true)
  })
})

describe(`Genius evaluation ${VERSION}${SET ? ` (${SET})` : ''}`, () => {
  it.each(chosen.map((s) => [s.id, s] as const))('%s', async (id, s) => {
    passed.set(id, false)
    const { problems, seen } = await evaluation.run(s)
    if (problems.length && process.env.EVAL_SHOW) console.log(id, JSON.stringify(seen.map((x) => ({ ...x, out: { ...x.out, response: undefined }, text: x.text.slice(0, 900) })), null, 1).slice(0, 6000))
    expect(problems).toEqual([])
    passed.set(id, true)
  }, 60_000)
})
