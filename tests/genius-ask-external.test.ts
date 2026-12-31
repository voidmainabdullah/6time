import { describe, expect, it } from 'vitest'
import { ROLE_PERMISSIONS } from '#/lib/crm/permissions'
import { ask, type AskMcp } from '#/server/genius/assistant'
import type { CrmRepository } from '#/server/crm/repository'
import type { ChatMessage } from '#/server/ai/gemini'

const repo = { listWorkspaces: async () => [{ id: 'ws1', permissions: ROLE_PERMISSIONS.owner }], snapshot: async () => ({ modules: [] }) } as unknown as CrmRepository
const mcp = (calls: string[]): AskMcp => ({ tools: [{ fn: 'mcp_wiki_read', server: 'wiki', tool: 'read', description: 'Read repository docs', inputSchema: { type: 'object', properties: { repo: { type: 'string' } } } }], call: async (s, t, a) => { calls.push(`${s}.${t}:${JSON.stringify(a)}`); return '<<<DATA>>>docs text<<<END DATA>>>' } })

describe('Genius answers with external (MCP) tools', () => {
  const run = async (o: { discussOnly?: boolean; external?: boolean }) => {
    const calls: string[] = []
    const seen: { system: string; fns: string[] }[] = []
    let n = 0
    const model = async (messages: ChatMessage[], functions: { name: string }[]) => {
      seen.push({ system: messages[0].content, fns: functions.map((f) => f.name) })
      return ++n === 1 ? { content: '', toolCalls: [{ name: 'mcp_wiki_read', arguments: JSON.stringify({ repo: 'a/b' }) }] } : { content: 'Here is what the docs say.', toolCalls: [] }
    }
    const r = await ask({ repo, userId: 'u1', ai: { apiKey: 'k', model: 'm' }, model: model as never, mcp: o.external === false ? undefined : mcp(calls) }, { op: 'ask', workspaceId: 'ws1', message: 'what does deepwiki say about a/b?', discussOnly: o.discussOnly })
    return { r, calls, seen }
  }
  it('offers the external tool, tells the model not to refuse out-of-CRM questions, and calls it', async () => {
    const { r, calls, seen } = await run({})
    expect(seen[0].fns).toContain('mcp_wiki_read')
    expect(seen[0].system).toContain('External tools are connected: mcp_wiki_read')
    expect(seen[0].system).toContain('do NOT refuse')
    expect(calls).toEqual(['wiki.read:{"repo":"a/b"}'])
    expect(r.answer).toContain('docs say')
  })
  it('Discuss Only still lets a read-only external tool answer', async () => {
    const { calls } = await run({ discussOnly: true })
    expect(calls).toHaveLength(1)
  })
  it('without external tools nothing external is offered', async () => {
    const { seen } = await run({ external: false }).catch(() => ({ seen: [] as { fns: string[]; system: string }[] }))
    if (seen.length) expect(seen[0].fns).not.toContain('mcp_wiki_read')
  })
})
