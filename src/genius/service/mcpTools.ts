import { z } from 'zod'
import { turnCapability } from './turnClient'
import { mcpToCatalog, type CatalogTool, type McpToolDescriptor } from '#/genius/agent/patterns'

/** Browser side of the mcp.* capabilities: the server holds the servers, tokens and connections; the browser only sees tool descriptors. */
type Loaded = { tools: CatalogTool[]; grants: string[] }
const memo = new Map<string, { at: number; v: Loaded }>()
export async function loadMcpTools(workspaceId: string): Promise<Loaded> {
  const hit = memo.get(workspaceId)
  if (hit && Date.now() - hit.at < 60_000) return hit.v
  const v = await fetchTools(workspaceId)
  memo.set(workspaceId, { at: Date.now(), v })
  return v
}
async function fetchTools(workspaceId: string): Promise<Loaded> {
  try {
    const r = await turnCapability<{ servers: { server: string; tools: McpToolDescriptor[] }[]; errors?: string[]; configured?: number }>('integration', workspaceId, 'mcp.tools', {})
    // visible in DevTools: why the tool list is empty (secret missing or malformed, server unreachable, ...)
    if (r.errors?.length) console.warn('[genius-mcp]', r.errors)
    const tools: CatalogTool[] = []
    for (const s of r.servers ?? []) {
      tools.push(...mcpToCatalog(s.server, s.tools, async (tool, args) => {
        const r = await turnCapability<{ ok?: boolean; result?: string; needsConfirmation?: boolean; approval?: unknown; steps?: { error?: string }[] }>('integration', workspaceId, 'mcp.call', { server: s.server, tool, arguments: args ?? {} })
        // a failed call comes back as a report, not as an exception: it must never read as an empty but successful result
        if (r.ok === false && !r.needsConfirmation) throw new Error(r.steps?.find((x) => x.error)?.error ?? 'The outside service could not do this.')
        if (!r.needsConfirmation) return r.result ?? ''
        // an external write: the server ran nothing and sent back what it would do. It becomes a card in the chat; only the person's click runs it
        const { pushApprovals } = await import('#/stores/studioStore')
        return pushApprovals(workspaceId, [r.approval]) ? 'Not run: it is waiting for the person to approve it in the chat.' : 'Not run: it needs an approval that could not be shown.'
      }, () => z.record(z.string(), z.unknown())))
    }
    return { tools, grants: [...new Set(tools.map((t) => t.permission!))] }
  } catch (e) {
    console.warn('[genius-mcp] could not load external tools', e instanceof Error ? e.message : e)
    return { tools: [], grants: [] }
  }
}
