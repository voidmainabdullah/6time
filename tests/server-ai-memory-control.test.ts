import { beforeEach, describe, expect, it } from 'vitest'
import { handleMemory } from '#/server/ai/api'
import { flushBackground, setWaitUntil } from '#/server/ai/background'
import { resetAiCaches } from '#/server/ai/cache'
import { resetMemoryHealth } from '#/server/ai/memoryRepo'
import { afterTurn, buildAiDeps, planTurn } from '#/server/ai/pipeline'
import { ctxFor, FakeDb, OWNER_ID } from './fakeSupabase'
import { fakePostgrest, SB_URL } from './fakePostgrest'

/** Memory Off, forgetting and correcting as the server's turn sees them; the database side is tests/sql/genius-recall.test.ts */
const FACT = '7b0c8f5e-0000-4000-8000-000000000001'
function world(rpc: Record<string, (b: Record<string, unknown>) => unknown> = {}) {
  const pg = fakePostgrest()
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const name = /\/rpc\/(\w+)/.exec(String(input))?.[1]
    if (name && rpc[name]) { const r = rpc[name](JSON.parse(String(init?.body))); return r instanceof Response ? r : new Response(JSON.stringify(r), { status: 200 }) }
    return pg.fetch(input, init)
  }) as typeof fetch
  return { pg, f, ...buildAiDeps({ supabaseUrl: SB_URL, serviceRoleKey: 's', geminiKey: '', userId: OWNER_ID, fetch: f }) }
}
const ctx = () => ({ ...ctxFor(new FakeDb(), OWNER_ID), config: { supabaseUrl: SB_URL, serviceRoleKey: 's', ai: {} } }) as never
beforeEach(() => { resetAiCaches(); resetMemoryHealth(); setWaitUntil(null) })
const ASK = 'remind me what we decided about the Acme price'
const seed = (w: ReturnType<typeof world>) => w.deps.repo!.upsertFact({ kind: 'fact', key: 'pricing', text: 'We decided the Acme price is 40 dollars per seat' })

describe('memory off', () => {
  it('recalls nothing and keeps nothing of the turn', async () => {
    let off = false
    const w = world({ genius_memory_state: () => ({ off, changedAt: null }) })
    await seed(w)
    expect((await planTurn(w.deps, w.principal, ASK)).memoryBlock).toContain('40 dollars')
    off = true
    const plan = await planTurn(w.deps, w.principal, ASK)
    expect(plan).toMatchObject({ off: true, memoryBlock: '', cached: null })
    afterTurn(w.deps, w.principal, { surface: 'geni', conversationRef: 'geni:w1:t', message: 'Remember that Globex renews in May', answer: 'Noted.', plan, outcome: 'ok' })
    await flushBackground()
    expect(w.pg.rows('ai_conversations')).toEqual([])
    expect(w.pg.rows('ai_facts')).toHaveLength(1)
    expect(JSON.stringify(w.pg.rows('ai_audit_log'))).not.toContain('Globex')
  })
  it('is assumed when it cannot be read, and not when the database is only older', async () => {
    const down = world({ genius_memory_state: () => new Response('{}', { status: 500 }) })
    await seed(down)
    expect(await planTurn(down.deps, down.principal, ASK)).toMatchObject({ off: true, memoryBlock: '' })
    const older = world()
    await seed(older)
    expect((await planTurn(older.deps, older.principal, ASK)).memoryBlock).toContain('40 dollars')
    // asking for something newer did not switch the memory itself off
    expect(older.deps.repo!.enabled).toBe(true)
  })
  it('a cached answer that used memory is not given after memory went off', async () => {
    let off = false
    const w = world({ genius_memory_state: () => ({ off, changedAt: null }) })
    await seed(w)
    const plan = await planTurn(w.deps, w.principal, ASK)
    afterTurn(w.deps, w.principal, { surface: 'geni', message: ASK, answer: '40 dollars per seat', plan, outcome: 'ok' })
    await flushBackground()
    expect((await planTurn(w.deps, w.principal, ASK)).cached?.answer).toBe('40 dollars per seat')
    off = true
    expect((await planTurn(w.deps, w.principal, ASK)).cached).toBeNull()
  })
})

describe('one fact, and all of it', () => {
  it('says which update is missing, and reports what did not happen as an error', async () => {
    const w = world()
    await expect(handleMemory(ctx(), { action: 'forgetFact', id: FACT }, w.f)).rejects.toMatchObject({ code: 'database_not_ready' })
    expect(await handleMemory(ctx(), { action: 'list' }, w.f)).toMatchObject({ enabled: true, controls: false, off: false })
    const down = world({ genius_fact_forget: () => new Response('{}', { status: 500 }), genius_fact_correct: () => ({ found: false }) })
    await expect(handleMemory(ctx(), { action: 'forgetFact', id: FACT }, down.f)).rejects.toMatchObject({ status: 502 })
    await expect(handleMemory(ctx(), { action: 'correct', id: FACT, text: 'x' }, down.f)).rejects.toMatchObject({ status: 404 })
    await expect(handleMemory(ctx(), { action: 'correct', id: FACT, text: 'my password is hunter2' }, down.f)).rejects.toMatchObject({ status: 422 })
  })
  it('always names the signed-in person to the database', async () => {
    const seen: Record<string, unknown>[] = []
    const w = world({ genius_fact_forget: (b) => { seen.push(b); return { found: true } }, genius_forget_all: (b) => { seen.push(b); return { facts: 1 } } })
    await handleMemory(ctx(), { action: 'forgetFact', id: FACT }, w.f)
    await handleMemory(ctx(), { action: 'forget', confirm: true }, w.f)
    expect(seen).toHaveLength(2)
    for (const b of seen) expect(b).toMatchObject({ p_tenant: OWNER_ID, p_user: OWNER_ID })
  })
  it('exports more than one page completely', async () => {
    const w = world()
    for (let i = 0; i < 1201; i++) await w.deps.repo!.appendTurn('user', `line ${i}`, { conversationRef: 'c' })
    const r = await handleMemory(ctx(), { action: 'export' }, w.f) as { data: { conversations: unknown[]; counts: Record<string, number> } }
    expect(r.data.conversations).toHaveLength(1201)
    expect(r.data.counts.conversations).toBe(1201)
  })
  // last: it uses up what this person may do in a minute
  it('twenty facts can be forgotten one by one; exporting everything again and again is held back', async () => {
    const w = world({ genius_memory_state: () => ({ off: false }), genius_fact_forget: () => ({ found: true, derived: 0 }) })
    for (let i = 0; i < 20; i++) { await handleMemory(ctx(), { action: 'forgetFact', id: FACT }, w.f); await handleMemory(ctx(), { action: 'list' }, w.f) }
    const all = await Promise.allSettled(Array.from({ length: 11 }, () => handleMemory(ctx(), { action: 'export' }, w.f)))
    expect(all.filter((r) => r.status === 'rejected').length).toBeGreaterThan(0)
  })
})
