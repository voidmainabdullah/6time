import { turnCapability } from './turnClient'
import type { Specialist } from '#/genius/agent/react'

/** Browser side of the specialist.* capabilities: the router's manager can consult the server's read specialists as tools (ask_analytics, ask_report, ask_verify). */
const memo = new Map<string, { at: number; v: Specialist[] }>()
export async function loadSpecialists(workspaceId: string): Promise<Specialist[]> {
  const hit = memo.get(workspaceId)
  if (hit && Date.now() - hit.at < 60_000) return hit.v
  let v: Specialist[] = []
  try {
    const r = await turnCapability<{ specialists: { id: string; description: string }[] }>('integration', workspaceId, 'specialist.list', {})
    v = (r.specialists ?? []).map((s) => ({
      id: s.id, description: s.description,
      run: async (task, chain) => (await turnCapability<{ text: string }>('integration', workspaceId, 'specialist.run', { id: s.id, task, chain: chain.slice(0, -1) })).text,
    }))
  } catch (e) { console.warn('[genius-specialist] could not load specialists', e instanceof Error ? e.message : e) }
  memo.set(workspaceId, { at: Date.now(), v })
  return v
}
