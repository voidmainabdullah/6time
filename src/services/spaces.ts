import type { CrmRecord, ID, Module, Workspace } from '#/types'

/**
 * The sidebar's "Spaces": every workspace with the modules that belong to it and how many records each holds.
 * Built from the stores, so a workspace or module that was just created shows up on the next render.
 */
export interface SpaceModule {
  module: Module
  /** live records in the module (not deleted, not archived) */
  count: number
  /** nested under another module of the same space */
  depth: 0 | 1
}
export interface Space {
  workspace: Workspace
  current: boolean
  modules: SpaceModule[]
}

export function spacesTree(workspaces: Workspace[], modules: Module[], records: CrmRecord[], currentId: ID | null | undefined): Space[] {
  const counts = new Map<ID, Map<ID, number>>()
  for (const r of records) {
    if (r.deletedAt || r.archived) continue
    if (!counts.has(r.workspaceId)) counts.set(r.workspaceId, new Map())
    const own = counts.get(r.workspaceId)!
    own.set(r.moduleId, (own.get(r.moduleId) ?? 0) + 1)
  }
  const bySpace = new Map<ID, Module[]>()
  for (const module of modules) {
    if (module.system || module.archived) continue
    if (!bySpace.has(module.workspaceId)) bySpace.set(module.workspaceId, [])
    bySpace.get(module.workspaceId)!.push(module)
  }
  return workspaces.map((workspace) => {
    const own = (bySpace.get(workspace.id) ?? []).sort((a, b) => a.order - b.order)
    const ids = new Set(own.map((m) => m.id))
    const top: Module[] = []
    const children = new Map<ID, Module[]>()
    for (const m of own) {
      if (!m.parentId || !ids.has(m.parentId)) top.push(m)
      else {
        if (!children.has(m.parentId)) children.set(m.parentId, [])
        children.get(m.parentId)!.push(m)
      }
    }
    const workspaceCounts = counts.get(workspace.id)
    const rows: SpaceModule[] = top.flatMap((m) => [
      { module: m, count: workspaceCounts?.get(m.id) ?? 0, depth: 0 as const },
      ...(children.get(m.id) ?? []).map((c) => ({ module: c, count: workspaceCounts?.get(c.id) ?? 0, depth: 1 as const })),
    ])
    return { workspace, current: workspace.id === currentId, modules: rows }
  })
}
