import { canonicalJson, sha256Hex } from '#/genius/service/sha256'
/** Standing approval handling over an injected store (the 1060 tables). Nothing in a model response or a chat "yes" creates one. */
export interface GrantStore {
  activateAtomic?(a: { workspaceId: string; lineageId: string; definition: unknown; digest: string; approver: string; portalId: string; limits: Limits; expiresAt: string }): Promise<{ id: string }>
  reserveChecked?(r: { grantId: string; workspaceId: string; portalId: string; tool: string; effectKey: string; digest: string; runKey: string }): Promise<Redeem>
  insertRevision(r: { workspaceId: string; lineageId: string; definition: unknown; digest: string; createdBy: string }): Promise<{ id: string; revision: number }>
  insertGrant(g: { workspaceId: string; revisionId: string; approver: string; portalId: string; limits: Limits; expiresAt: string }): Promise<{ id: string }>
  getGrant(id: string): Promise<{ id: string; workspaceId: string; revisionId: string; status: 'active' | 'paused' | 'revoked'; expiresAt: string; limits: Limits; digest: string; portalId: string } | null>
  setStatus(id: string, status: 'paused' | 'revoked'): Promise<void>
  reserve(effectKey: string, workspaceId: string, grantId: string): Promise<boolean>
  countToday(grantId: string): Promise<number>
}
export interface Limits { perRun: number; perDay: number; tools: string[] }
export const digestOf = (definition: unknown) => sha256Hex(canonicalJson(definition))

export async function approveRecurring(s: GrantStore, a: { workspaceId: string; lineageId: string; definition: unknown; approver: string; portalId: string; limits: Limits; expiresAt: string; fromChatCard: boolean; discussOnly: boolean; fullAccess: boolean }) {
  // only an explicit approval from the chat card, with write rights and outside Discuss Only, can create a standing grant
  if (!a.fromChatCard) throw new Error('a recurring grant needs the chat approval card')
  if (a.discussOnly) throw new Error('Discuss Only cannot activate a recurring workflow')
  if (!a.fullAccess) throw new Error('activation needs Full Access')
  if (!Number.isFinite(Date.parse(a.expiresAt)) || Date.parse(a.expiresAt) <= Date.now()) throw new Error('the grant must expire in the future')
  if (!Number.isInteger(a.limits.perRun) || a.limits.perRun < 1 || a.limits.perRun > 50 || !Number.isInteger(a.limits.perDay) || a.limits.perDay < 1 || a.limits.perDay > 1000 || !a.limits.tools.length || new Set(a.limits.tools).size !== a.limits.tools.length) throw new Error('invalid grant limits')
  const digest = await digestOf(a.definition)
  if (s.activateAtomic) return s.activateAtomic({ ...a, digest })
  const rev = await s.insertRevision({ workspaceId: a.workspaceId, lineageId: a.lineageId, definition: a.definition, digest, createdBy: a.approver })
  return s.insertGrant({ workspaceId: a.workspaceId, revisionId: rev.id, approver: a.approver, portalId: a.portalId, limits: a.limits, expiresAt: a.expiresAt })
}

export type Redeem = { ok: true } | { ok: false; reason: 'no_grant' | 'wrong_workspace' | 'not_active' | 'expired' | 'tool_not_allowed' | 'daily_limit' | 'definition_changed' | 'already_reserved' | 'wrong_portal' | 'run_limit' }
/** one persisted event, one approved step: re-loads the grant, re-checks everything, then reserves the effect atomically */
export async function redeem(s: GrantStore, r: { grantId: string; workspaceId: string; portalId: string; tool: string; effectKey: string; definition: unknown; runKey?: string }): Promise<Redeem> {
  if (s.reserveChecked) {
    if (!r.runKey) throw new Error('A stable run key is required')
    return s.reserveChecked({ ...r, runKey: r.runKey, digest: await digestOf(r.definition) })
  }
  const g = await s.getGrant(r.grantId)
  if (!g) return { ok: false, reason: 'no_grant' }
  if (g.workspaceId !== r.workspaceId) return { ok: false, reason: 'wrong_workspace' }
  if (g.portalId !== r.portalId) return { ok: false, reason: 'wrong_portal' }
  if (g.status !== 'active') return { ok: false, reason: 'not_active' }
  if (!Number.isFinite(Date.parse(g.expiresAt)) || Date.parse(g.expiresAt) <= Date.now()) return { ok: false, reason: 'expired' }
  if (!g.limits.tools.includes(r.tool)) return { ok: false, reason: 'tool_not_allowed' }
  if ((await digestOf(r.definition)) !== g.digest) return { ok: false, reason: 'definition_changed' }
  if ((await s.countToday(g.id)) >= g.limits.perDay) return { ok: false, reason: 'daily_limit' }
  return (await s.reserve(r.effectKey, r.workspaceId, g.id)) ? { ok: true } : { ok: false, reason: 'already_reserved' }
}
