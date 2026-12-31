import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CapabilityRegistry } from '#/genius/turn/registry'
import { classifyText } from '#/genius/turn/router'
import { KINDS, MAX_CAPABILITIES_PER_ROUTE, SURFACES } from '#/genius/turn/contracts'
import { CORPUS } from './fixtures/genius-turn-corpus'

/**
 * ADR-001 fitness functions. They keep the one metric that matters honest: the BYPASS-PATH COUNT, the number of code paths that
 * execute an AI task without passing through runTurn. The target is zero; a new bypass fails CI. Allow-lists only shrink.
 */
const SRC = join(process.cwd(), 'src')
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) ? [p] : [] })
const FILES = walk(SRC).filter((f) => !f.endsWith('routeTree.gen.ts'))
const rel = (f: string) => relative(SRC, f).replaceAll('\\', '/')
const read = (f: string) => readFileSync(f, 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

describe('single entry: runTurn', () => {
  it('has exactly two production call sites (the full path and the CHAT fast lane), and handleTurn three (the endpoint, intake, and the recovery resumer)', () => {
    const runTurnSites = FILES.filter((f) => /\brunTurn\(/.test(code(read(f))) && !f.endsWith('genius/turn/runTurn.ts')).map(rel)
    // the full path, and the CHAT fast lane (same runTurn, same gate; it only skips hydration)
    expect(runTurnSites).toEqual(['server/genius/fastPath.ts', 'server/genius/turn.ts'])
    const handleSites = FILES.filter((f) => /\bhandleTurn\(/.test(code(read(f))) && !f.endsWith('server/genius/turn.ts')).map(rel)
    // the endpoint, and the intake adapter that runs webhook deliveries through the same runTurn as a system principal
    expect(handleSites).toEqual(['server/genius/intake.ts', 'server/genius/recovery.ts', 'server/genius/turnEndpoint.ts'])
  })
  it('the endpoint is reached from the route and the server entry only, and neither does anything else with a turn', () => {
    const sites = FILES.filter((f) => /genius\/turnEndpoint'/.test(code(read(f)))).map(rel)
    expect(sites).toEqual(['routes/api.genius.turn.ts', 'server.ts'])
    for (const s of sites) expect(code(read(join(SRC, s)))).toMatch(/\(await import\('#\/server\/genius\/turnEndpoint'\)\)\.turnPost\(request\)/)
  })
  it('a conversation loads none of the execution code: the endpoint and what it imports up front never import the planner, graph or tools', () => {
    const seen = new Set<string>()
    const at = (p: string) => ['.ts', '.tsx', '/index.ts'].map((x) => join(SRC, `${p}${x}`)).find((f) => FILES.includes(f))
    const visit = (f: string) => {
      if (seen.has(f)) return
      seen.add(f)
      for (const m of code(read(f)).matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'"]*?from\s*)?'([^']+)'/gm)) {
        const next = m[1].startsWith('#/') ? at(m[1].slice(2)) : m[1].startsWith('.') ? at(relative(SRC, join(f, '..', m[1]))) : (seen.add(m[1]), undefined)
        if (next) visit(next)
      }
    }
    visit(join(SRC, 'server/genius/turnEndpoint.ts'))
    expect(seen.size).toBeGreaterThan(15) // the walk really follows imports
    expect([...seen].filter((s) => /langchain|langgraph|^react|xlsx|server\/genius\/(turn|execs|execute|intake)\.ts$|routeTree|\/stores\/|\/components\//.test(s))).toEqual([])
  })
  it('the legacy conversation step is no longer called runTurn', () => {
    expect(read(join(SRC, 'genius/intelligence/orchestrator.ts'))).toMatch(/export async function runChatTurn\(/)
  })
  it('the server issues the turn id: the envelope schema has no turnId', () => {
    expect(code(read(join(SRC, 'genius/turn/contracts.ts'))).split('export interface TurnRequest')[0]).not.toMatch(/turnId/)
  })
})

describe('bypass-path count', () => {
  // an AI executor is a module that calls a model or runs the CRM tools / execution graph on behalf of a message
  const EXECUTORS = /#\/server\/genius\/(assistant|execute|http|generate|specialists|mcp)'|#\/genius\/server\/handlers'|#\/server\/ai\/gemini'|#\/genius\/ai\/gemini'|#\/server\/ai\/gateway'/
  it('no route other than /api/genius/turn reaches an AI executor', () => {
    const bypass = FILES.filter((f) => rel(f).startsWith('routes/api.') && rel(f) !== 'routes/api.genius.turn.ts' && EXECUTORS.test(read(f))).map(rel)
    expect(bypass).toEqual([])
  })
  it('the legacy Genius HTTP routes are deleted', () => {
    for (const r of ['api.genius-execute', 'api.genius-data', 'api.genius-generate', 'api.genius-specialist', 'api.genius-mcp']) expect(() => statSync(join(SRC, `routes/${r}.ts`)), r).toThrow()
  })
  it('no client code calls a legacy Genius endpoint', () => {
    const calls = FILES.filter((f) => /\/api\/genius-(execute|data|generate|specialist|mcp)\b/.test(code(read(f)))).map(rel)
    expect(calls).toEqual([])
  })
  it('the machine-identity runtime route only executes grants a person approved (it never plans or calls a model)', () => {
    const s = code(read(join(SRC, 'routes/api.genius-runs.ts')))
    expect(s).toMatch(/runApprovedAction/)
    expect(s).not.toMatch(/callModel|handleGeniusExecute|handleGeniusData|proposeOps/)
  })
  /**
   * The one remaining local pipeline: the Studio store still drafts and previews in the browser through service/run. It cannot
   * apply a change without the server approval path, and its server step now goes through /turn. Migrating it is tracked here:
   * this list may only shrink, and an entry means a bypass remains.
   */
  /** named exception: selection refinement of an open draft. Exit: port validation and repair to the server (docs/adr). */
  const LOCAL_PIPELINE_IMPORTS = ['stores/studioStore.ts']
  it('only the tracked file imports the local Studio pipeline at runtime (types are free)', () => {
    const value = FILES.filter((f) => /import\s+\{[^}]*\b(runGenius|isDiscussion)\b[^}]*\}\s+from\s+'#\/genius\/service\/run'/.test(code(read(f)))).map(rel)
    expect(value).toEqual(LOCAL_PIPELINE_IMPORTS)
    expect(value.length).toBeLessThanOrEqual(1)
  })
  it('UI code never imports server modules at runtime', () => {
    const offenders = FILES.filter((f) => /^(components|pages|stores|hooks)\//.test(rel(f)) && /from '#\/server\//.test(code(read(f)).replace(/import type[^\n]*\n/g, ''))).map(rel)
    expect(offenders).toEqual([])
  })
  it('the browser fallback is gone: studioStore has no catch that runs a command locally after the server failed', () => {
    const s = read(join(SRC, 'stores/studioStore.ts'))
    // a failed server turn ends as a visible (retryable) failure line and is reported handled: nothing below it runs the request locally
    // (`put` shows it on the line a retry answers on)
    expect(s).toMatch(/put\(\{ \.\.\.failureItem\(info, retry\)[^\n]*\n\s*return true/)
    expect(s).toMatch(/No local fallback/)
  })
  it('the browser flag that disabled the server path is retired', () => {
    const s = code(read(join(SRC, 'genius/service/serverExec.ts')))
    expect(s).not.toMatch(/localStorage\.(getItem|setItem|removeItem)|setServerExecution/)
  })
})

describe('registry shape, bound to the real domain', () => {
  // the real registry needs a request context; its shape does not, so it is built over stubs
  const stub = new Proxy({}, { get: () => () => { throw new Error('not used') } }) as never
  async function real(): Promise<CapabilityRegistry> {
    const { buildRegistry } = await import('#/server/genius/turn')
    return buildRegistry({ ctx: { repo: stub, userId: 'u', config: {} } as never, workspaceId: 'ws1', snapshot: { modules: [] } })
  }
  it('every capability has a routing description, a valid id, and an idempotency key', async () => {
    const reg = await real()
    expect(reg.all().length).toBeGreaterThanOrEqual(12)
    for (const c of reg.all()) {
      expect(c.id, c.id).toMatch(/^(studio|crm|specialist|mcp|agent|exec|schedule|chat)\.[A-Za-z]+$/)
      expect(c.description.length, c.id).toBeGreaterThan(60)
      expect(typeof c.idempotencyKey, c.id).toBe('function')
    }
  })
  it('exactly one text entry per surface and kind, and never more than 20 visible capabilities', async () => {
    const reg = await real()
    for (const s of SURFACES) for (const k of KINDS) {
      const v = reg.visible(s, k)
      expect(v.length).toBeLessThanOrEqual(MAX_CAPABILITIES_PER_ROUTE)
      const entries = v.filter((c) => c.textEntry && (c.textSurfaces ?? c.surfaces).includes(s))
      if (s === 'studio' || s === 'chat' || s === 'crm') expect(entries.map((c) => c.id), `${s}/${k}`).toHaveLength(1)
      else expect(entries, `${s}/${k}`).toHaveLength(0) // automation and integration never take free text
    }
  })
  it('every capability that can write needs approval; only reads and owner-scoped state changes may need none', async () => {
    const reg = await real()
    for (const c of reg.all()) {
      const probe = c.id
      if (typeof c.effect === 'string' && c.effect !== 'read') expect(c.approval === 'none', `${probe} writes without approval`).toBe(false)
    }
  })
  it('the Studio generate step is a capability, not a route', async () => {
    const reg = await real()
    expect(reg.get('studio.generate')).toBeDefined()
    expect(reg.get('studio.generate')!.effect).toBe('read')
  })
})

describe('golden corpus (routing, no model call)', () => {
  it('classifies write intent with at least the recorded baseline accuracy, and never lets a question mutate', () => {
    let hit = 0
    const misses: string[] = []
    for (const u of CORPUS) {
      const r = classifyText(u.text)
      if (r.mutating === u.write) hit++
      else misses.push(`${u.text} -> ${r.kind}`)
      if (u.kinds) expect(u.kinds, u.text).toContain(r.kind)
    }
    // baseline measured at 166/166 (46 hand-written, 120 generated); a regression below 95% fails the build
    expect(hit / CORPUS.length, misses.join('; ')).toBeGreaterThanOrEqual(0.95)
    expect(CORPUS.filter((u) => !u.write && classifyText(u.text).mutating)).toEqual([])
  })
  it('discuss-only turns never mutate, for every write utterance in the corpus', () => {
    for (const u of CORPUS.filter((x) => x.write)) expect(classifyText(u.text, { discussOnly: true }).mutating, u.text).toBe(false)
  })
})
