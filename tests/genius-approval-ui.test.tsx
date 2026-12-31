import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => vi.fn())
vi.mock('#/lib/api', async (orig) => ({ ...(await orig<typeof import('#/lib/api')>()), api }))
vi.mock('#/crm/sync/engine', () => ({ pullWorkspace: vi.fn(async () => ({ ok: true, modules: 1 })), ensureWorkspaceOnServer: vi.fn(async () => true) }))

import { ApprovalCard } from '#/components/studio/ApprovalCard'
import { serializeChat } from '#/genius/service/chatPersist'
import type { PendingApproval } from '#/genius/turn/contracts'
import { ApiFailure } from '#/lib/api'
import { approveAction, cancelAction, pushApprovals, refreshAction, sendToStudio, useStudioStore, type ChatItem } from '#/stores/studioStore'

const WS = 'ws_approval'
type Card = Extract<ChatItem, { kind: 'approval' }>
const A: PendingApproval = {
  capability: 'crm.tool', args: { call: { name: 'update_record', arguments: { recordId: 'r1', values: { City: 'Rome' } } } }, token: 'tok.sig', expiresAt: new Date(Date.now() + 600_000).toISOString(),
  preview: { title: 'Change “Ada” in Leads', items: [{ id: 's1', tool: 'update_record', summary: 'Change “Ada” in Leads', destructive: false, changes: [{ label: 'City', before: 'London', after: 'Rome' }] }] },
}
const cards = () => (useStudioStore.getState().sessions[WS]?.chat ?? []).filter((c): c is Card => c.kind === 'approval')
const card = () => cards()[0]
const html = (c: Card) => renderToStaticMarkup(<ApprovalCard item={c} onApprove={() => undefined} onCancel={() => undefined} onRefresh={() => undefined} />)

describe('approval card', () => {
  beforeEach(() => { api.mockReset(); useStudioStore.getState().reset(WS); pushApprovals(WS, [A]) })

  it('shows before and after with approve and cancel, and calls nothing by itself', () => {
    const h = html(card())
    for (const t of ['Change “Ada” in Leads', 'City', 'London', 'Rome', 'Approve', 'Cancel']) expect(h).toContain(t)
    expect(h).not.toContain('tok.sig')
    expect(api).not.toHaveBeenCalled()
  })
  it('approve sends the same arguments with the token, once', async () => {
    api.mockResolvedValueOnce({ ok: true, step: { status: 'succeeded', summary: 'done' } })
    await Promise.all([approveAction(WS, card().id), approveAction(WS, card().id)])
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][1].body).toMatchObject({ surface: 'crm', input: { capability: 'crm.tool', args: { ...A.args, confirmation: 'tok.sig' } } })
    expect(card().state).toBe('applied')
    expect(html(card())).not.toContain('Approve')
  })
  it('a step the server reports as failed is never shown as applied', async () => {
    api.mockResolvedValueOnce({ ok: true, step: { status: 'failed', error: 'Stage move not allowed' } })
    await approveAction(WS, card().id)
    expect(card()).toMatchObject({ state: 'failed', message: expect.stringContaining('Stage move not allowed') })
  })
  it('cancel sends nothing and cannot be approved afterwards', async () => {
    cancelAction(WS, card().id)
    await approveAction(WS, card().id)
    expect(api).not.toHaveBeenCalled()
    expect(card().state).toBe('cancelled')
  })
  it('a stale approval can be previewed again, and the new preview needs its own click', async () => {
    api.mockRejectedValueOnce(new ApiFailure(409, 'approval_stale', 'This changed after you reviewed it.'))
    await approveAction(WS, card().id)
    expect(card().state).toBe('failed')
    api.mockResolvedValueOnce({ ok: true, needsConfirmation: true, approval: { ...A, token: 'new.sig' } })
    await refreshAction(WS, card().id)
    expect(api.mock.calls[1][1].body.input.args).toEqual(A.args)
    expect(card()).toMatchObject({ state: 'waiting', approval: { token: 'new.sig' } })
  })
  it('typing "yes" does not approve it: only the button does', async () => {
    await sendToStudio(WS, 'yes')
    expect(api.mock.calls.filter((c) => JSON.stringify(c).includes('tok.sig'))).toEqual([])
    expect(card().state).toBe('waiting')
  })
  it('the token is never saved with the chat', () => {
    const saved = serializeChat(useStudioStore.getState().sessions[WS].chat)
    expect(JSON.stringify(saved)).not.toContain('tok.sig')
    expect(saved[0]).toMatchObject({ kind: 'approval', state: 'expired' })
  })
  it('ignores a malformed approval from the wire', () => {
    useStudioStore.getState().reset(WS)
    pushApprovals(WS, [{ capability: 'crm.tool' } as never])
    expect(cards()).toEqual([])
  })
})

describe('local applies stay behind a person\'s confirmation', () => {
  const SRC = join(process.cwd(), 'src')
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) ? [p] : [] })
  const callers = (re: RegExp) => walk(SRC).filter((f) => re.test(readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))).map((f) => relative(SRC, f)).sort()

  it('the confirm functions are only reachable from the store\'s own gate and the page buttons', () => {
    expect(callers(/\bconfirm(Operate|Config|Record|Bulk)\(/)).toEqual(['pages/GeniusPage.tsx', 'stores/studioStore.ts'])
  })
  it('inside the store only the typed-confirmation gate refers to them, never a model result', () => {
    const s = readFileSync(join(SRC, 'stores/studioStore.ts'), 'utf8')
    const uses = s.split('\n').filter((l) => /\bconfirm(Operate|Config|Record|Bulk)\(ws\)/.test(l))
    expect(uses).toHaveLength(4)
    for (const l of uses) expect(l).toMatch(/confirm: \(\) => confirm/)
    const pages = readFileSync(join(SRC, 'pages/GeniusPage.tsx'), 'utf8')
    const all = pages.match(/confirm(?:Operate|Config|Record|Bulk)\(ws\)/g) ?? []
    expect(all).toHaveLength(4)
    expect(pages.match(/onConfirm=\{\(\) => (?:void )?confirm(?:Operate|Config|Record|Bulk)\(ws\)\}/g)).toHaveLength(all.length)
  })
  it('applying a design or switching on a workflow is only called from buttons and the confirmed bulk import', () => {
    expect(callers(/\bapplyProposal\(/)).toEqual(['genius/service/actions.ts', 'genius/service/bulkDraft.ts', 'pages/GeniusPage.tsx'])
    expect(callers(/\bactivateWorkflow\(/)).toEqual(['genius/service/actions.ts'])
  })
  it('approving an AI action is only wired to the card\'s button', () => {
    expect(callers(/\bapproveAction\(/)).toEqual(['components/studio/GeniusLauncher.tsx', 'pages/GeniusPage.tsx', 'stores/studioStore.ts'])
  })
})

describe('dependent connected app approvals',()=>{
  const first:PendingApproval={...A,capability:'mcp.call',token:'first.sig',args:{server:'cp_a',tool:'A',arguments:{}}}
  const next:PendingApproval={...A,capability:'mcp.call',token:'next.sig',args:{server:'cp_b',tool:'B',arguments:{}}}
  beforeEach(()=>{api.mockReset();useStudioStore.getState().reset(WS);pushApprovals(WS,[first])})
  it('a confirmed step adds only a new waiting approval; does not execute or duplicate it',async()=>{
    api.mockResolvedValueOnce({ok:true,next:{answer:'First provider accepted; review second.',approvals:[next,next]}})
    await Promise.all([approveAction(WS,card().id),approveAction(WS,card().id)])
    expect(api).toHaveBeenCalledTimes(1)
    expect(cards().map(c=>[c.approval.token,c.state])).toEqual([['first.sig','applied'],['next.sig','waiting']])
    expect(useStudioStore.getState().sessions[WS].chat.some(c=>c.kind==='assistant'&&c.text.includes('Nothing else will run'))).toBe(true)
    cancelAction(WS,cards()[1].id)
    await approveAction(WS,cards()[1].id)
    expect(api).toHaveBeenCalledTimes(1)
  })
  it('does not render a continuation when prior action was rejected or outcome unknown',async()=>{
    api.mockResolvedValueOnce({ok:false,isError:true,unsure:true,next:{answer:'Do next',approvals:[next]}})
    await approveAction(WS,card().id)
    expect(cards()).toHaveLength(1)
    expect(card().state).toBe('failed')
    expect(api).toHaveBeenCalledTimes(1)
  })
  it('does not render repeated, malformed or same-token follow-up',async()=>{
    api.mockResolvedValueOnce({ok:true,next:{answer:'Do next',approvals:[first]}})
    await approveAction(WS,card().id)
    expect(cards()).toHaveLength(1)
    expect(card().state).toBe('applied')
  })
})
