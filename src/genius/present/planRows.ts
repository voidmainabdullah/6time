import { readConfig } from '#/genius/config/storePort'
import type { SchemaOp } from '#/server/genius/schemaOps'
import type { ChatItem } from '#/stores/studioStore'
import { useDataFlowStore } from '#/stores/collections'
import { rowsFromOps, type ChangeRow, type Now, type NowField } from './changes'

type Run = Extract<ChatItem, { kind: 'serverRun' }>

/** what the plan touches, as it is now: kept on the card when it is approved, so "before" still says what was there after the run changed it */
export function nowOf(ws: string, ops: readonly unknown[]): Now {
  const cfg = readConfig(ws)
  const text = JSON.stringify((ops as SchemaOp[]).map((o) => (o.op === 'records.create' ? { moduleId: o.moduleId } : o)))
  const used = <T extends { id: string }>(xs: readonly T[]) => xs.filter((x) => text.includes(`"${x.id}"`))
  return {
    modules: used(cfg.modules).map((m) => ({ id: m.id, name: m.name, icon: m.icon, color: m.color, archived: m.archived, fields: m.fields.map((f) => ({ ...f }) as unknown as NowField) })),
    forms: used(cfg.forms) as never, views: used(cfg.views) as never, dashboards: used(cfg.dashboards) as never, workflows: used(cfg.workflows) as never,
    dataflows: used(useDataFlowStore.getState().items.filter((f) => f.workspaceId === ws)) as never,
  }
}

const cache = new WeakMap<object, { now: unknown; rows: ChangeRow[] }>()
/** the rows of one plan; the same list for the chat card and for Review changes */
export function rowsOfRun(run: Pick<Run, 'ops' | 'was'>, live: Now): ChangeRow[] {
  const now = run.was ?? live
  const hit = cache.get(run.ops)
  if (hit && hit.now === now) return hit.rows
  const rows = rowsFromOps(run.ops, now)
  cache.set(run.ops, { now, rows })
  return rows
}
