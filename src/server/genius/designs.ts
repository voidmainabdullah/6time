import { DesignState, baseOf, changesSince, partsOf, type Base, type DesignAbout } from '#/genius/threads/designs'
import type { CrmRepository } from '#/server/crm/repository'
import { ApiError } from '#/server/http'
import { permissionsFor } from './approval'
import { planHashOf } from '#/server/execution/grants'
import { shapeOf } from './execute'
import { checkOps } from './propose'
import type { SchemaOp } from './schemaOps'
import { withoutCredentials } from './threads'

/**
 * Unfinished designs, kept for good (migration 1030) next to the short-lived draft and approval they came from. Everything is read and
 * written as the signed-in person. Keeping one never holds up or fails the work itself, and without the migration nothing is kept.
 * An opened design is only ever a starting point: it is compared with the workspace as it is, and every change needs a new approval.
 */
export interface SavedDesign {
  id: string; kind: 'blueprint' | 'plan'; title: string; state: unknown; version: number; revision: number; latest: number; threadId: string | null; ref: string | null; planHash: string | null
  createdAt: string; updatedAt: string; content: unknown; base: Base; instruction: string; history: { revision: number; instruction: string; at: string }[]
}
export interface DesignListItem { id: string; kind: 'blueprint' | 'plan'; title: string; revision: number; updatedAt: string; outcome: DesignState['outcome'] | null }
export interface DesignCheck { changes: string[]; problems: string[]; missingPermissions: string[]; current: boolean }

const notReady = (e: unknown) => e instanceof ApiError && e.code === 'database_not_ready'
const clean = (s: string | undefined, n: number) => withoutCredentials(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
/** plans that are over: what they did (or not) is known */
const ENDED = new Set(['applied', 'failed', 'cancelled', 'blocked', 'partially_applied'])

export class Designs {
  constructor(private readonly repo: CrmRepository, private readonly ws: string) {}

  /** null without the migration */
  async list(): Promise<DesignListItem[] | null> {
    try { return await this.repo.call<DesignListItem[]>('genius_designs_list', { p_workspace: this.ws }) } catch (e) { if (notReady(e)) return null; throw e }
  }
  find(by: { id?: string; ref?: string; planHash?: string; revision?: number }): Promise<SavedDesign | null> {
    return this.repo.call<SavedDesign | null>('genius_design_open', { p_workspace: this.ws, p_id: by.id ?? null, p_ref: by.ref ?? null, p_plan_hash: by.planHash ?? null, p_revision: by.revision ?? null })
  }
  async remove(id: string): Promise<boolean> { return (await this.repo.call<boolean>('genius_design_delete', { p_workspace: this.ws, p_id: id })) === true }

  private async write(d: SavedDesign | null, id: string, kind: SavedDesign['kind'], change: (s: DesignState) => DesignState, x: { content?: unknown; instruction?: string; title?: string; threadId?: string; ref?: string; planHash?: string }) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = change(DesignState.parse(d?.state ?? {}))
      const base = x.content === undefined ? undefined : baseOf(((await this.repo.snapshot(this.ws)).modules ?? []) as never)
      const r = await this.repo.call<{ ok: boolean; deleted?: boolean }>('genius_design_save', {
        p_workspace: this.ws, p_id: d?.id ?? id, p_kind: kind, p_title: clean(x.title, 200), p_state: state, p_expected: d?.version ?? 0,
        p_content: x.content ?? null, p_instruction: clean(x.instruction, 4000), p_base: base ?? {}, p_thread: x.threadId ?? null, p_ref: x.ref ?? null, p_plan_hash: x.planHash ?? null,
      })
      if (r.ok) return true
      if (r.deleted) return false
      d = await this.find({ id: d?.id ?? id }) // somebody (another tab) saved in between: the same change on top of theirs
    }
    return false
  }

  /** a version of the design in the preview */
  async keepBlueprint(ref: string, blueprint: unknown, about: DesignAbout = {}) {
    const d = (await this.find({ ref })) ?? (about.continues ? await this.find({ ref: about.continues }) : null)
    const title = String((blueprint as { meta?: { name?: string } } | null)?.meta?.name ?? '')
    return this.write(d, `bp_${ref}`, 'blueprint', (s) => this.told({ ...s, ...partsOf(blueprint) }, about), { content: blueprint, instruction: about.instruction, title, threadId: about.threadId, ref })
  }
  /** what the person said about it, without a new version ("needs an answer") */
  async note(ref: string, about: DesignAbout) {
    const d = await this.find({ ref })
    return d ? this.write(d, d.id, d.kind, (s) => this.told(s, about), {}) : false
  }
  /** a plan that waits for approval; `replaces`: the operations of the plan it is a change to */
  async keepPlan(p: { threadId: string; planHash: string; ops: readonly SchemaOp[]; request: string; objective?: string; expiresAt?: string; summary?: string; replaces?: readonly SchemaOp[]; design?: SavedDesign }, about: DesignAbout = {}) {
    const d = p.design ?? (p.replaces ? await this.find({ planHash: await planHashOf([...p.replaces]) }) : null)
    return this.write(d, `plan_${p.threadId}`, 'plan', (s) => ({ ...this.told({ ...s, ...partsOf(p.ops) }, { objective: p.objective ?? p.request, questions: [], ...about }), expiresAt: p.expiresAt }), {
      content: p.ops, instruction: p.request, title: d ? undefined : p.objective ?? p.request, threadId: about.threadId, ref: p.threadId, planHash: p.planHash,
    })
  }
  /** what became of a plan */
  async keepOutcome(p: { threadId: string; planHash?: string; lifecycle: string; runId?: string; response?: string; verified?: boolean; ops?: readonly SchemaOp[]; newHash?: string; instruction?: string }) {
    const d = await this.find({ ref: p.threadId })
    if (!d) return false
    const at = new Date().toISOString()
    return this.write(d, d.id, d.kind, (s) => ({
      ...s, ...(p.ops ? partsOf(p.ops) : {}),
      executions: [...s.executions.filter((e) => e.threadId !== p.threadId || e.lifecycle !== p.lifecycle), { threadId: p.threadId, ...(p.planHash ? { planHash: p.planHash } : {}), ...(p.runId ? { runId: p.runId } : {}), lifecycle: p.lifecycle, at }].slice(-50),
      ...(ENDED.has(p.lifecycle) ? { outcome: { lifecycle: p.lifecycle, verified: !!p.verified, text: clean(p.response, 1500), at } } : {}),
    }), { ...(p.ops ? { content: p.ops, instruction: p.instruction ?? 'Edited before approval' } : {}), ...(p.newHash ? { planHash: p.newHash } : {}) })
  }
  private told(s: DesignState, a: DesignAbout): DesignState {
    const wants = new Map(s.requirements.map((r) => [r.text, r]))
    for (const r of a.requirements ?? []) { const text = clean(r.text, 600); if (text) wants.set(text, { text, status: r.status }) }
    return { ...s, objective: s.objective || clean(a.objective, 2000), requirements: [...wants.values()].slice(-200), questions: a.questions ? a.questions.map((q) => clean(q, 600)) : s.questions }
  }

  /** the design against the workspace and the person's role as they are now */
  async check(d: SavedDesign): Promise<DesignCheck> {
    const snap = await this.repo.snapshot(this.ws)
    const me = (await this.repo.listWorkspaces()).find((w) => w.id === this.ws)
    if (!me) throw new ApiError(404, 'workspace_not_found', 'That workspace does not exist or you are not a member.', { details: {} })
    const now = baseOf((snap.modules ?? []) as never), changes = changesSince(d.base, now, d.content)
    const problems: string[] = []
    let need: string[]
    if (d.kind === 'plan') {
      const ops = d.content as SchemaOp[]
      need = permissionsFor(ops)
      problems.push(...checkOps(ops, await shapeOf(this.repo, this.ws, snap)).map((i) => i.message.replace(/ Nothing was changed\.$/, '')))
      for (const o of ops) {
        if (o.op === 'module.create' && now[o.module.id]) problems.push(`${now[o.module.id].name} already exists.`)
        else if (o.op === 'module.create' && Object.values(now).some((m) => m.name.trim().toLowerCase() === o.module.name.trim().toLowerCase())) problems.push(`A module called ${o.module.name} already exists.`)
        if (o.op === 'field.add' && now[o.moduleId]?.fields[o.field.id]) problems.push(`${now[o.moduleId].name} already has the field ${o.field.label}.`)
      }
    } else {
      const b = d.content as { forms?: unknown[]; views?: unknown[]; pipelines?: unknown[]; workflows?: unknown[] }
      need = ['schema.manage', ...(b.forms?.length || b.views?.length || b.pipelines?.length ? ['views.manage'] : []), ...(b.workflows?.length ? ['workflows.manage'] : [])]
    }
    return { changes, problems: [...new Set(problems)], missingPermissions: need.filter((p) => !(me.permissions ?? []).includes(p as never)), current: !changes.length && !problems.length }
  }
}

/** keeping a design is extra: whatever goes wrong with it, the work it belongs to goes on */
export async function quietly(run: () => Promise<unknown>): Promise<void> {
  try { await run() } catch (e) { if (!notReady(e)) console.warn('[genius] a design was not kept:', e instanceof ApiError ? e.code : 'error') }
}
