import { describe, expect, it } from 'vitest'
import { handleSpecialists } from '#/server/genius/specialists'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { ActivityCard } from '#/components/studio/ActivityCard'

const ctx = (permissions: string[]) => ({ userId: 'u-spec', repo: { listWorkspaces: async () => [{ id: 'ws1', permissions }] } }) as never
const asked: string[] = []
const agents = () => ({ read: async (cap: string, task: string) => { asked.push(`${cap}:${task}`); return { text: `done ${cap}` } } }) as never

describe('server specialists as router tools', () => {
  it('lists analytics, report and verify for a reader, nothing otherwise', async () => {
    expect(((await handleSpecialists(ctx(['records.read']), { op: 'list', workspaceId: 'ws1' }, agents)).specialists as { id: string }[]).map((s) => s.id)).toEqual(['analytics', 'report', 'verify'])
    expect((await handleSpecialists(ctx([]), { op: 'list', workspaceId: 'ws1' }, agents)).specialists).toEqual([])
  })
  it('runs the matching read capability', async () => {
    const r = await handleSpecialists(ctx(['records.read']), { op: 'run', workspaceId: 'ws1', id: 'verify', task: 'check flows' }, agents)
    expect(r.text).toBe('done verify'); expect(asked).toContain('verify:check flows')
  })
  it('refuses without permission, for non-members, and for a circular chain', async () => {
    await expect(handleSpecialists(ctx([]), { op: 'run', workspaceId: 'ws1', id: 'report', task: 't' }, agents)).rejects.toMatchObject({ status: 403 })
    await expect(handleSpecialists(ctx(['records.read']), { op: 'list', workspaceId: 'nope' }, agents)).rejects.toMatchObject({ status: 404 })
    await expect(handleSpecialists(ctx(['records.read']), { op: 'run', workspaceId: 'ws1', id: 'report', task: 't', chain: ['router', 'report'] }, agents)).rejects.toMatchObject({ code: 'circular_delegation' })
  })
})

describe('strategy badge', () => {
  const item = { id: 'a', kind: 'steps', steps: [], running: false, startedAt: 0, ms: 1000, outcome: 'done' } as never
  it('shows the architecture when there is one', () => {
    expect(renderToStaticMarkup(createElement(ActivityCard, { item: { ...(item as object), strategy: 'sequential' } as never }))).toContain('>Sequential<')
    expect(renderToStaticMarkup(createElement(ActivityCard, { item }))).not.toContain('strategy-badge')
  })
})

import { ServerRunCard } from '#/components/studio/ServerRunCard'
describe('Review & Apply details', () => {
  it('shows risk and what will change while an approval is pending, and nothing once it is decided', () => {
    const base = { id: 'x', kind: 'serverRun', request: 'r', ops: [], planHash: 'h', threadId: 't', response: 'Plan ready', actions: [], approval: { approvalId: 'a', planVersion: 2, planHash: 'h', summary: 's', risk: 'high', modules: { created: ['notes'], touched: ['deals'] }, fields: ['notes.name'], relationships: [], workflows: ['Reminder'], dataFlows: [], expectedOutcome: ['Automation "Reminder" is created switched off.'], permissions: [], expiresAt: '' } }
    const html = renderToStaticMarkup(createElement(ServerRunCard, { item: { ...base, lifecycle: 'awaiting_approval' } as never, onApprove: () => undefined, onCancel: () => undefined }))
    expect(html).toContain('approval-details'); expect(html).toContain('high · version 2'); expect(html).toContain('notes'); expect(html).toContain('switched off')
    expect(renderToStaticMarkup(createElement(ServerRunCard, { item: { ...base, lifecycle: 'applied' } as never, onApprove: () => undefined, onCancel: () => undefined }))).not.toContain('approval-details')
  })
})
