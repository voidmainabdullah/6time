import type { Workflow } from '#/types'
import { hash53 } from '../config/model'
type Def = Pick<Workflow, 'moduleId' | 'trigger' | 'conditions' | 'actions'>
const body = (w: Def) => ({ m: w.moduleId, t: w.trigger, c: w.conditions, a: w.actions })
// JSONB sorts object keys. Path and array order still matter.
export function workflowHash(w: Def) {
  return hash53(
    JSON.stringify(body(w), (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  )
}
export function approvalMatches(w: Workflow) {
  return (
    !!w.approval?.hash && (w.approval.hash === workflowHash(w) || w.approval.hash === hash53(JSON.stringify(body(w))))
  )
}
export function mayRun(w: Workflow) {
  return w.enabled && (!(w.origin === 'ai' || w.consequential) || approvalMatches(w))
}
