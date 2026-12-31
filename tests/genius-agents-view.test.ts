import { describe, expect, it } from 'vitest'
import { GRANTABLE, actionsFor, heartbeatText, nextText, slugify } from '#/genius/agents/view'
import { buildRegistry } from '#/server/genius/turn'

describe('agents page view model', () => {
  it('makes safe ids from names and rejects empties', () => {
    expect(slugify('Support Scout!')).toBe('support-scout')
    expect(slugify('  --  ')).toBe('')
    expect(slugify('x'.repeat(80)).length).toBe(40)
  })
  it('offers start for stopped or quarantined agents and stop otherwise', () => {
    expect(actionsFor('quarantined')).toEqual(['start'])
    expect(actionsFor('stopped')).toEqual(['start'])
    expect(actionsFor('running')).toEqual(['stop'])
  })
  it('says things in words', () => {
    expect(heartbeatText(null)).toBe('no heartbeat yet')
    expect(heartbeatText(45)).toBe('45s ago')
    expect(heartbeatText(600)).toBe('10 min ago')
    expect(nextText({ do: 'wake', why: '2 message(s) waiting', batch: 1 })).toBe('Will wake: 2 message(s) waiting')
  })
  it('only offers capabilities that exist and cannot write', async () => {
    const reg = buildRegistry({ ctx: { repo: {} as never, userId: 'u', config: {} } as never, workspaceId: 'ws1', snapshot: { modules: [] } })
    for (const g of GRANTABLE) {
      const c = reg.get(g.id)
      expect(c, g.id).toBeDefined()
      expect(c!.effect, g.id).toBe('read')
    }
  })
})
