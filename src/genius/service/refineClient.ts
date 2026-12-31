import type { Question } from '#/genius/blueprint/schema'
import type { Blueprint } from '#/genius/blueprint/schema'
import type { Omitted } from './salvage'
import { submitProposal } from './builder'
import type { RunOutput, StepEvent } from './run'
import { saveDraftOnServer } from './serverExec'
import { turnCapability } from './turnClient'

/**
 * Refine the open design on the SERVER (studio.refine). The server returns a validated design; this turns it into the same proposal
 * the local pipeline produces, re-validated here against the live configuration, so the preview and the confirm flow are unchanged.
 * Returns null only when the server holds no draft and could not be given one: then the caller refines locally (a draft preview only;
 * applying anything still goes through server approval).
 */
type Served =
  | { ok: true; status: 'valid'; blueprint: unknown; repairs: number; omitted: Omitted[]; models: string[]; calls: number; turn?: { id: string } }
  | { ok: true; status: 'invalid'; blueprint: unknown; errors: unknown[]; repairs: number; models: string[]; calls: number; stoppedBecause?: string }
  | { ok: true; status: 'question'; questions: Question[]; assumptions: string[]; calls: number }
  | { ok: false; status: 'failed'; code: string; message: string; retryable: boolean; calls: number }
  | { ok: false; status: 'no_draft' }

export async function refineOnServer(ws: string, p: { proposalId: string; blueprint: Blueprint; request: string; selections: unknown[]; onStep?: (e: StepEvent) => void }): Promise<RunOutput | null> {
  const t0 = Date.now()
  const key = `refine#1`
  p.onStep?.({ id: 'design', key, label: 'Refining your design', status: 'running', startedAt: t0 })
  const call = () => turnCapability<Served>('studio', ws, 'studio.refine', { proposalId: p.proposalId, request: p.request, ...(p.selections.length ? { selections: p.selections } : {}) })
  let r = await call()
  if (r.status === 'no_draft') {
    // the server copy is missing or expired: send the one this person is looking at, then ask again
    await saveDraftOnServer(ws, p.proposalId, p.blueprint, 'draft')
    r = await call()
    if (r.status === 'no_draft') { p.onStep?.({ id: 'design', key, label: 'Refining your design', status: 'skipped', startedAt: t0, detail: 'refining here instead' }); return null }
  }
  const ms = Date.now() - t0
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, calls: 'calls' in r ? r.calls : 0, latencyMs: ms, source: 'gemini' as const }
  const base = { intent: 'modify' as const, correlationId: `srv_${t0.toString(36)}`, steps: [] as StepEvent[], usage }
  const done = (detail: string, status: StepEvent['status'] = 'done') => { const e: StepEvent = { id: 'design', key, label: 'Refining your design', status, startedAt: t0, ms, detail }; base.steps.push(e); p.onStep?.(e) }

  if (r.status === 'failed') { done(r.code, 'error'); return { ...base, kind: 'error', code: r.code, message: r.message, retryable: r.retryable } }
  if (r.status === 'question') { done('needs an answer'); return { ...base, kind: 'clarify', questions: r.questions, assumptions: r.assumptions } }
  done(r.status === 'valid' ? `${r.repairs ? `repaired ${r.repairs}x, ` : ''}all checks passed` : 'some checks still fail')
  const { proposal, outcome } = submitProposal(ws, { kind: 'build', raw: r.blueprint, request: p.request, intent: 'modify', correlationId: base.correlationId, usage, models: r.models, repairAttempts: r.repairs })
  return { ...base, kind: 'proposal', proposal, outcome, valid: outcome.report.ok, deterministic: false, ...(r.status === 'invalid' && r.stoppedBecause ? { stoppedBecause: r.stoppedBecause } : {}), ...(r.status === 'valid' && r.omitted.length ? { omitted: r.omitted } : {}) }
}
