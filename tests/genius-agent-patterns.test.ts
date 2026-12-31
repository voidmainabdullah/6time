import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { chooseStrategy, runGuardrails, filterToolset, searchTools, checkHandoff, handoff, runSequential, runConcurrent, evaluateAndOptimize, mcpToCatalog } from '#/genius/agent/patterns'

const tool = (name: string, readOnly: boolean, permission?: string) => ({ name, description: `${name} thing. more`, schema: z.object({}), readOnly, permission, run: async () => 1 })
describe('agent patterns', () => {
  it('chooses the lowest complexity', () => {
    expect(chooseStrategy({ actionRequested: false, subtasks: 5, dependent: true })).toBe('answer')
    expect(chooseStrategy({ actionRequested: true, subtasks: 1, dependent: false })).toBe('single_agent')
    expect(chooseStrategy({ actionRequested: true, subtasks: 3, dependent: false })).toBe('parallel')
    expect(chooseStrategy({ actionRequested: true, subtasks: 3, dependent: true })).toBe('sequential')
  })
  it('Discuss Only blocks writes, including MCP', () => {
    const ctx = { discussOnly: true, permissions: ['mcp.x'] }
    expect(runGuardrails({ name: 'w', readOnly: false }, ctx).ok).toBe(false)
    const mcp = mcpToCatalog('x', [{ name: 'send', inputSchema: {} }, { name: 'get', inputSchema: {}, annotations: { readOnlyHint: true } }], async () => 1, () => z.object({}))
    expect(filterToolset(mcp, ctx).map((t) => t.name)).toEqual(['mcp.x.get'])
  })
  it('rejects missing permission and filters toolset', () => {
    const ts = [tool('a', true, 'records.read'), tool('b', true, 'schema.manage')]
    expect(filterToolset(ts, { discussOnly: false, permissions: ['records.read'] }).map((t) => t.name)).toEqual(['a'])
    expect(searchTools(ts, 'b thing')[0].name).toBe('b')
  })
  it('prevents circular and too-deep handoffs', async () => {
    expect(() => checkHandoff(['core', 'data'], 'core')).toThrow(/circular/)
    expect(() => checkHandoff(['a', 'b', 'c'], 'd')).toThrow(/depth/)
    expect(await handoff(['core'], 'data', async (c) => c)).toEqual(['core', 'data'])
  })
  it('sequential stops at first failure; concurrent keeps partial results', async () => {
    const r = await runSequential(1, [{ name: 'a', run: async (x) => x + 1 }, { name: 'b', run: async () => { throw new Error('no') } }, { name: 'c', run: async () => 9 }])
    expect(r).toMatchObject({ ok: false, failedAt: 'b', outputs: { a: 2 } })
    const c = await runConcurrent([{ name: 'x', run: async () => 1 }, { name: 'y', run: async () => { throw new Error('bad') } }], 2)
    expect(c.map((z) => z.ok)).toEqual([true, false])
  })
  it('evaluator-optimizer is bounded', async () => {
    let n = 0
    const r = await evaluateAndOptimize({ produce: async () => ++n, evaluate: async () => ({ pass: false, issues: [{ severity: 'high', message: 'x' }] }), maxRevisions: 2 })
    expect(r.status).toBe('failed'); expect(n).toBe(3)
    const ok = await evaluateAndOptimize({ produce: async (f) => (f ? 'good' : 'bad'), evaluate: async (x) => ({ pass: x === 'good', issues: [] }) })
    expect(ok).toMatchObject({ status: 'passed', output: 'good', revisions: 1 })
  })
})

import { runReAct } from '#/genius/agent/react'
describe('guardrails wired into ReAct', () => {
  it('blocks a write under Discuss Only: not run, not proposed', async () => {
    let ran = 0
    const w = { name: 'w', description: 'w', schema: z.object({}), readOnly: false, run: async () => { ran++ } }
    let n = 0
    const r = await runReAct({ tools: [w], messages: [{ role: 'user', content: 'x' }], allowWrites: true, guard: { discussOnly: true, permissions: [] }, model: async () => (++n === 1 ? { calls: [{ name: 'w', args: {} }] } : { final: 'ok' }) })
    expect(ran).toBe(0); expect(r.proposals).toEqual([]); expect(r.steps[0].calls[0].error).toMatch(/Discuss Only/)
  })
})

import { routeSemantically } from '#/genius/agent/router'
describe('router toolset', () => {
  it('drops external write tools under Discuss Only and unpermitted ones', async () => {
    const seenTools: string[] = []
    const mcp = mcpToCatalog('crm', [{ name: 'send', inputSchema: {} }, { name: 'peek', inputSchema: {}, annotations: { readOnlyHint: true } }], async () => 1, () => z.object({}))
    const state = { hasModules: true, moduleCount: 1, workflowCount: 0, hasVersions: false, canChange: true, discussOnly: true } as never
    await routeSemantically({ request: 'hi', state, workspaceId: 'w', correlationId: 'c', extraTools: mcp, grants: ['mcp.crm'], transport: (async (w: { variable: { request: string } }) => { seenTools.push(w.variable.request); return { ok: false, message: 'x' } }) as never }).catch(() => undefined)
    const text = seenTools.join('')
    expect(text).toContain('mcp.crm.peek')
    expect(text).not.toContain('mcp.crm.send')
  })
})

describe('agent-as-tool in the ReAct loop', () => {
  const script = (...turns: Array<{ calls?: { name: string; args: unknown }[]; final?: unknown }>) => { let i = 0; return async () => turns[Math.min(i++, turns.length - 1)] }
  it('the manager calls a specialist like a tool and receives its answer', async () => {
    const seen: string[][] = []
    const r = await runReAct({
      tools: [], messages: [{ role: 'user', content: 'x' }],
      specialists: [{ id: 'analytics', description: 'figures', run: async (task, chain) => { seen.push(chain); return `42 for ${task}` } }],
      model: script({ calls: [{ name: 'ask_analytics', args: { task: 'deals by stage' } }] }, { final: 'done' }),
    })
    expect(r.status).toBe('final')
    expect(r.steps[0].calls[0]).toMatchObject({ name: 'ask_analytics', ok: true, result: '42 for deals by stage' })
    expect(seen).toEqual([['manager', 'analytics']])
  })
  it('rejects bad arguments and circular or too-deep delegation as observations, not crashes', async () => {
    const r = await runReAct({
      tools: [], messages: [{ role: 'user', content: 'x' }], chain: ['router', 'analytics'],
      specialists: [{ id: 'analytics', description: '', run: async () => 'no' }, { id: 'report', description: '', run: async () => 'ok' }],
      model: script({ calls: [{ name: 'ask_analytics', args: { task: 't' } }, { name: 'ask_report', args: {} }] }, { final: 'done' }),
    })
    expect(r.steps[0].calls[0].error).toMatch(/circular delegation/)
    expect(r.steps[0].calls[1].error).toMatch(/Invalid arguments/)
    const deep = await runReAct({ tools: [], messages: [{ role: 'user', content: 'x' }], chain: ['a', 'b', 'c'], specialists: [{ id: 'd', description: '', run: async () => 1 }], model: script({ calls: [{ name: 'ask_d', args: { task: 't' } }] }, { final: 'x' }) })
    expect(deep.steps[0].calls[0].error).toMatch(/depth limit/)
  })
  it('specialists are read-only tools, so Discuss Only still lets them answer but they can never write', async () => {
    const r = await runReAct({ tools: [], messages: [{ role: 'user', content: 'x' }], guard: { discussOnly: true, permissions: [] }, specialists: [{ id: 'report', description: '', run: async () => 'ok' }], model: script({ calls: [{ name: 'ask_report', args: { task: 't' } }] }, { final: 'x' }) })
    expect(r.steps[0].calls[0].ok).toBe(true)
  })
})
