import { SCHEMA_VERSION, BLUEPRINT_VERSION } from '#/genius/blueprint/schema'
import { sanitizeModelOutput } from '#/genius/ai/generate'
import type { GenerateResponse, GenerateWire, TransportFailure } from '#/genius/ai/wire'
import { MAX_DESIGN_CHARS } from '#/genius/ai/wire'
import { projectIdFor } from '#/genius/compiler/ids'
import { emptyConfig, hash53, revisionOf } from '#/genius/config/model'
import { salvageBlueprint, type Omitted } from '#/genius/service/salvage'
import { validateBlueprint, type ValidationOutcome } from '#/genius/validation'
import { errorSignature, type Issue } from '#/genius/validation/issues'
import type { PermissionKey, Role } from '#/types'

/**
 * studio.refine: refine the design a person has open, on the server. The server holds the draft (genius_drafts), makes the model
 * call, sanitises and stamps the answer, validates it with the same six-stage validator the browser uses, repairs it (bounded) and
 * keeps whatever passes (salvage). It only ever produces a draft: nothing touches the CRM, and applying still needs approval.
 *
 * The design is refined in a workspace with no modules of its own (that is the only case the browser refines in), so it is validated
 * against an empty configuration. The person's real authority is re-checked when the plan is approved, not here.
 */
export const MAX_REPAIRS = 2
const PERMISSIONS: PermissionKey[] = ['viewModules', 'createRecords', 'editRecords', 'deleteRecords', 'exportData', 'manageFields', 'manageForms', 'manageWorkflows', 'manageDashboards', 'accessSettings']
const designerRole: Role = { id: 'role_designer', name: 'Designer', permissions: Object.fromEntries(PERMISSIONS.map((k) => [k, true])) as Record<PermissionKey, boolean> }

export type Generate = (wire: GenerateWire) => Promise<GenerateResponse | TransportFailure>
export interface ErrorView { code: string; stage: string; path: string; message: string }
export type RefineResult =
  | { status: 'valid'; blueprint: unknown; repairs: number; omitted: Omitted[]; models: string[]; calls: number; normalizations: string[] }
  | { status: 'invalid'; blueprint: unknown; errors: ErrorView[]; repairs: number; models: string[]; calls: number; stoppedBecause?: string }
  | { status: 'question'; questions: unknown[]; assumptions: string[]; calls: number }
  | { status: 'failed'; code: string; message: string; retryable: boolean; calls: number }

const isFailure = (r: GenerateResponse | TransportFailure): r is TransportFailure => !('calls' in r)
const compact = (errors: Issue[]) => errors.slice(0, 15).map((e) => ({ stage: e.stage, code: e.code, path: e.path, message: e.message.replace(/expected one of .*$/i, 'not an allowed value').slice(0, 200), allowed: e.allowed, received: e.received, suggested: e.suggested, repair: e.repair.slice(0, 160) }))
const views = (errors: Issue[]): ErrorView[] => errors.slice(0, 30).map((e) => ({ code: e.code, stage: e.stage, path: e.path, message: e.message.slice(0, 240) }))

export interface RefineInput {
  workspaceId: string; userId: string; request: string; draft: unknown; selections?: unknown[]
  generate: Generate
  now?: () => Date
  newCorrelationId?: () => string
}

export async function refineDraft(i: RefineInput): Promise<RefineResult> {
  const now = i.now ?? (() => new Date())
  const correlationId = (i.newCorrelationId ?? (() => `rf_${now().getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`))()
  const designJson = JSON.stringify(i.draft)
  if (designJson.length > MAX_DESIGN_CHARS) return { status: 'failed', code: 'too_large', message: 'That design is too large to refine in one step. Nothing was changed.', retryable: false, calls: 0 }
  const projectId = projectIdFor(i.userId, i.workspaceId)
  const config = emptyConfig(i.workspaceId, [designerRole])
  const revision = revisionOf(config)
  const asOf = now().toISOString()
  const ctx = { config, tenantId: i.userId, workspaceId: i.workspaceId, projectId, actor: { userId: i.userId, role: designerRole as Role | undefined }, now: asOf }
  const validate = (raw: unknown): ValidationOutcome => validateBlueprint(raw, ctx)
  const models: string[] = []
  const normalizations: string[] = []
  let calls = 0

  const meta: NonNullable<GenerateWire['variable']['meta']> = { projectId, revisionId: revision, today: asOf.slice(0, 10) }
  const call = async (mode: 'generate' | 'repair', extra: Partial<GenerateWire['variable']>) => {
    calls++
    const wire: GenerateWire = { workspaceId: i.workspaceId, correlationId, operation: mode === 'repair' ? 'repair' : 'modify', kind: 'blueprint', mode, tier: mode === 'repair' ? 'strong' : 'strong', variable: { request: i.request, selections: i.selections ?? [], currentDesign: designJson, meta, ...extra } }
    const r = await i.generate(wire)
    if (!isFailure(r) && r.ok) r.models.forEach((m) => !models.includes(m) && models.push(m))
    return r
  }
  const fix = (raw: unknown, model: string) => {
    const clean = sanitizeModelOutput('blueprint', raw, normalizations, { name: i.request.slice(0, 80), timezone: 'UTC' }) as Record<string, any> | undefined
    if (!clean || typeof clean !== 'object') return clean
    const o = structuredClone(clean)
    if (o.meta && typeof o.meta === 'object') {
      o.meta.projectId = projectId; o.meta.revisionId = revision; o.meta.schemaVersion = SCHEMA_VERSION; o.meta.blueprintVersion = BLUEPRINT_VERSION
      o.meta.generation = { model: model.slice(0, 80), provider: 'gemini', generatedAt: asOf, correlationId, intent: 'modify' }
    }
    return o
  }

  const first = await call('generate', {})
  if (isFailure(first) || !first.ok) return { status: 'failed', code: first.code, message: first.message, retryable: first.retryable, calls }
  if (first.envelope.status === 'needs_clarification') return { status: 'question', questions: first.envelope.questions ?? [], assumptions: first.envelope.assumptions ?? [], calls }
  if (!first.envelope.blueprint) return { status: 'failed', code: 'bad_answer', message: 'The AI did not return a design. Nothing was changed.', retryable: true, calls }
  let raw = fix(first.envelope.blueprint, models.at(-1) ?? 'gemini')
  let outcome = validate(raw)
  const seenSig = new Set<string>()
  const seenRaw = new Set<string>([hash53(JSON.stringify(raw))])
  let repairs = 0
  let stoppedBecause: string | undefined
  while (!outcome.report.ok && repairs < MAX_REPAIRS) {
    const sig = errorSignature(outcome.report.errors)
    if (seenSig.has(sig)) { stoppedBecause = 'The same problems came back after a repair, so I stopped instead of looping.'; break }
    seenSig.add(sig)
    repairs++
    const res = await call('repair', { previous: raw, errors: compact(outcome.report.errors) })
    if (isFailure(res) || !res.ok) { stoppedBecause = res.message; break }
    const next = res.envelope.status === 'ok' ? res.envelope.blueprint : undefined
    if (!next) { stoppedBecause = 'The AI answered the repair with a question instead of a fix.'; break }
    raw = fix(next, models.at(-1) ?? 'gemini')
    const h = hash53(JSON.stringify(raw))
    if (seenRaw.has(h)) { stoppedBecause = 'The repair returned exactly the same output, so I stopped instead of looping.'; break }
    seenRaw.add(h)
    outcome = validate(raw)
  }
  if (outcome.report.ok) return { status: 'valid', blueprint: raw, repairs, omitted: [], models, calls, normalizations }

  // keep everything that checks out, set aside only the parts that still fail, and say which
  const saved = salvageBlueprint(raw, validate)
  if (saved) return { status: 'valid', blueprint: saved.raw, repairs, omitted: saved.omitted, models, calls, normalizations }
  return { status: 'invalid', blueprint: raw, errors: views(outcome.report.errors), repairs, models, calls, stoppedBecause }
}
