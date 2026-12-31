import { approvalOf, effectOf, type ApprovalMode, type Capability, type Effect, type Principal, type TurnRequest } from './contracts'

/**
 * The policy gate: deterministic, tenant-scoped, DEFAULT DENY, forbid overrides permit. It never reads the prompt, and text
 * from CRM data or tool output cannot change its answer. The interface (`authorize`) is the seam where Cedar can replace this rule set.
 */
export interface AuthorizeInput {
  principal: Principal
  tenantId: string
  /** the workspace the request addresses */
  workspaceId: string
  capability: Pick<Capability<any>, 'id'>
  effect: Effect
  approval: ApprovalMode
  /** `verified`: the server checked this person's token for this exact change; `preview`: only the preview will run */
  confirmation?: 'preview' | 'verified'
  /** the person addressed this capability themselves (a button), rather than free text being routed to it */
  direct?: boolean
  /** the exact plan hash a human reviewed, when the call carries one */
  planHash?: string
  /** the decision for a pending plan (resuming a graph thread) */
  decision?: string
}

export type Decision = { allow: true; rule: string } | { allow: false; rule: string; reason: string }

interface Rule { id: string; effect: 'permit' | 'forbid'; when: (i: AuthorizeInput) => boolean; reason?: string }

const HASH = /^[0-9a-f]{64}$/

/**
 * Control actions a person starts with their own button: drafts, stopping or resuming runs, schedules and agents (which themselves can
 * never write). None of them changes a CRM record or calls an external tool. Being signed in approves nothing else.
 */
export const DIRECT_USER_ACTIONS: ReadonlySet<string> = new Set([
  'studio.saveDraft', 'studio.discardDraft', 'studio.refine', 'studio.deleteDesign', 'studio.cancel', 'studio.decide',
  'crm.salesStop', 'exec.control', 'schedule.create', 'schedule.enable', 'agent.create', 'agent.send', 'agent.control',
])

const personWrites = (i: AuthorizeInput) => i.principal.kind === 'user' && i.tenantId === i.workspaceId && i.effect !== 'read'

export const RULES: Rule[] = [
  { id: 'read-in-own-tenant', effect: 'permit', when: (i) => i.effect === 'read' && i.tenantId === i.workspaceId },
  { id: 'user-writes-with-approval', effect: 'permit', when: (i) => personWrites(i) && ((i.approval === 'token' && i.confirmation === 'verified') || (i.approval === 'planHash' && HASH.test(i.planHash ?? ''))) },
  { id: 'user-preview-only', effect: 'permit', when: (i) => personWrites(i) && i.approval === 'token' && i.confirmation === 'preview' },
  { id: 'direct-user-action', effect: 'permit', when: (i) => personWrites(i) && i.approval === 'user' && i.direct === true && DIRECT_USER_ACTIONS.has(i.capability.id) },
  // forbid beats permit
  { id: 'cross-tenant', effect: 'forbid', when: (i) => i.tenantId !== i.workspaceId, reason: 'The request addresses a different workspace than the one it was admitted for.' },
  { id: 'system-cannot-approve', effect: 'forbid', when: (i) => i.principal.kind !== 'user' && i.effect !== 'read', reason: 'Only a person can write or act externally: no human approved this plan.' },
  { id: 'system-cannot-decide', effect: 'forbid', when: (i) => i.principal.kind !== 'user' && !!i.decision, reason: 'A system principal cannot approve its own plan.' },
  { id: 'plan-needs-hash', effect: 'forbid', when: (i) => i.effect !== 'read' && i.approval === 'planHash' && !HASH.test(i.planHash ?? ''), reason: 'Applying a plan needs the plan hash the person reviewed.' },
  { id: 'agent-allowlist', effect: 'forbid', when: (i) => !!i.principal.allow && !i.principal.allow.includes(i.capability.id), reason: 'This agent is not allowed to use that capability.' },
  { id: 'no-anonymous', effect: 'forbid', when: (i) => !i.principal.id, reason: 'No authenticated principal.' },
]

export function authorize(i: AuthorizeInput): Decision {
  for (const r of RULES) if (r.effect === 'forbid' && r.when(i)) return { allow: false, rule: r.id, reason: r.reason ?? 'Forbidden.' }
  for (const r of RULES) if (r.effect === 'permit' && r.when(i)) return { allow: true, rule: r.id }
  return { allow: false, rule: 'default-deny', reason: 'No policy permits this.' }
}

/** convenience for the executor: derive the gate input from a capability, its parsed input and the admitted request */
export function gateInput<I>(req: TurnRequest, c: Capability<I>, input: I, extra: Pick<AuthorizeInput, 'planHash' | 'decision' | 'confirmation' | 'direct'> = {}): AuthorizeInput {
  return { principal: req.principal, tenantId: req.tenantId, workspaceId: req.workspaceId, capability: c, effect: effectOf(c, input), approval: approvalOf(c, input), ...extra }
}
