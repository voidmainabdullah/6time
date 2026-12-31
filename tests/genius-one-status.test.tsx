import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { draftPhase, turnPhase } from '#/genius/present/phase'
import { OperateCard } from '#/components/studio/OperateCard'
import { BulkCard } from '#/components/studio/BulkCard'
import { headline } from '#/components/studio/ActivityCard'

const noop = () => {}
const step = { kind: 'delete', moduleId: 'm', moduleName: 'People', targets: [{ recordId: 'r', title: 'Ali' }] }
const operate = (results?: { ok: boolean; verified: boolean }[]) => ({ id: 'p', steps: [step, step], problems: [], notes: [], summary: 's', permission: { allowed: true }, status: results ? 'done' : 'draft', results: results?.map((r) => ({ kind: 'delete', detail: 'd', ...r })) }) as never
const html = (el: React.ReactElement) => renderToStaticMarkup(el)

describe('one status on every card', () => {
  it('an instruction whose steps failed is never called applied', () => {
    const card = (r?: { ok: boolean; verified: boolean }[], busy = false) => html(<OperateCard plan={operate(r)} busy={busy} onConfirm={noop} onCancel={noop} />)
    expect(card()).toContain('Awaiting approval')
    expect(card(undefined, true)).toContain('Executing')
    expect(card([{ ok: true, verified: true }, { ok: true, verified: true }])).toContain('Completed')
    const part = card([{ ok: true, verified: true }, { ok: false, verified: false }])
    expect(part).toContain('Partially completed'); expect(part).not.toContain('Applied')
    const none = card([{ ok: false, verified: false }, { ok: false, verified: false }])
    expect(none).toContain('Failed'); expect(none).not.toContain('Applied')
  })
  it('a pasted list that was not saved is never called added', () => {
    const draft = (outcome?: string) => ({ id: 'b', moduleName: 'People', rows: [{ n: 'Ali' }], newFields: [], problems: [], notes: [], permission: { allowed: true }, status: outcome ? 'saved' : 'draft', outcome }) as never
    const card = (o?: string) => html(<BulkCard draft={draft(o)} onDecide={noop} onConfirm={noop} onCancel={noop} />)
    expect(card()).toContain('Awaiting approval')
    expect(card('SUCCESS')).toContain('Added to People')
    expect(card('PARTIAL_SUCCESS')).not.toContain('Added to People')
    expect(card('FAILURE')).toContain('None of these records were saved')
  })
  it('sent but not confirmed is partial, and a refused draft is blocked', () => {
    expect(draftPhase({ status: 'done', results: [{ ok: true, verified: false }] })).toBe('partial')
    expect(draftPhase({ status: 'draft', stuck: true })).toBe('blocked')
  })
  it('a turn says what it is doing, and a plan is not called completed', () => {
    const t = (id: string) => turnPhase({ running: true, steps: [{ id: 'intake', status: 'done' }, { id, status: 'running' }] })
    expect([t('classify'), t('find'), t('plan'), t('execute'), t('verify')]).toEqual(['understanding', 'checking', 'planning', 'executing', 'verifying'])
    const item = { kind: 'steps', id: 'x', steps: [], running: false, startedAt: 0 } as { kind: 'steps'; id: string; steps: []; running: boolean; startedAt: number }
    expect(headline({ ...item, outcome: 'done', result: 'draft' }, '3s')).toBe('Planned in 3s')
    expect(headline({ ...item, outcome: 'done', result: 'answer' }, '3s')).toBe('Completed in 3s')
  })
})
