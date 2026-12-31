import { it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { directTool, safeRead } from '#/server/genius/externalPolicy'
import { removalContract } from '#/server/genius/removalContracts'

/**
 * Generator, not part of the suite (ZINVENTORY=1): re-runs the CURRENT admission policy over every catalogued tool id in
 * docs/COMPOSIO-TOOL-AUDIT.csv and writes one row per tool. Admission is not execution: live columns stay "untested".
 */
const EFFECT: [RegExp, string][] = [[/_(?:DELETE|PURGE|DESTROY)(?:_|$)/, 'permanent_delete'], [/_(?:TRASH|MOVE_TO_TRASH|MOVE_THREAD_TO_TRASH)(?:_|$)/, 'trash'], [/_ARCHIVE(?:_|$)/, 'archive'], [/_(?:UNTRASH|RESTORE|UNARCHIVE)(?:_|$)/, 'restore'], [/_(?:SEND|REPLY|FORWARD|POST)(?:_|$)/, 'send'], [/_(?:CREATE|ADD|INSERT|APPEND)(?:_|$)/, 'create'], [/_(?:UPDATE|EDIT|PATCH|SET|MODIFY|MOVE|RENAME)(?:_|$)/, 'update'], [/_(?:LIST|GET|FIND|FETCH|SEARCH|READ|RETRIEVE|DESCRIBE|LOOKUP|COUNT)(?:_|$)/, 'read']]
const effectOf = (tool: string) => EFFECT.find(([re]) => re.test(tool))?.[1] ?? 'other'
const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
it.runIf(!!process.env.ZINVENTORY)('per-tool inventory', () => {
  const lines = readFileSync(resolve(__dirname, '../docs/COMPOSIO-TOOL-AUDIT.csv'), 'utf8').trim().split('\n').slice(1)
  const out = ['app,toolkit,tool_id,effect,historical_policy,current_admission,grant_needed,removal_contract,discovery,schema_fit,model_selection,signed_mock_dispatch,live_evidence,blocker']
  const per = new Map<string, Record<string, number>>()
  for (const line of lines) {
    const [app, toolkit, tool, deprecated, , policy] = line.split(',')
    if (deprecated.trim().toLowerCase() === 'true') continue
    const admitted = directTool(toolkit, tool)
    const now = !admitted ? 'blocked' : safeRead(toolkit, tool, policy === 'read' ? true : undefined) ? 'read' : 'approval'
    const rc = removalContract(tool)
    const effect = rc?.effect ?? effectOf(tool)
    const grant = now === 'blocked' ? '' : now === 'read' ? 'records.read' : rc ? `schema.manage+${rc.permission}` : 'schema.manage'
    const blocker = now === 'blocked' ? (rc ? 'permanent deletion not configured (GENIUS_PERMANENT_DELETE_TOOLS)' : 'refused by reviewed policy (blocklist or not in documented set)') : 'live provider run not authorized in this environment'
    out.push([app, toolkit, tool, effect, policy, now, grant, rc ? `${rc.effect}${rc.recoverable ? ' (recoverable)' : ' (irreversible)'}` : '', now === 'blocked' ? 'excluded' : 'catalogue-admitted', 'untested', 'untested', rc?.tool === 'HUBSPOT_ARCHIVE_CONTACT' ? 'verified locally (fixture)' : 'untested', 'untested', blocker].map((x) => q(String(x))).join(','))
    const c = (per.get(toolkit) ?? per.set(toolkit, { read: 0, approval: 0, blocked: 0, changed: 0 }).get(toolkit))!
    c[now]++
    if (now !== policy) c.changed++
  }
  writeFileSync(resolve(__dirname, '../docs/assignment/evidence/per-tool.csv'), out.join('\n') + '\n')
  const totals = { read: 0, approval: 0, blocked: 0, changed: 0 }
  for (const c of per.values()) for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += c[k]
  writeFileSync(resolve(__dirname, '../docs/assignment/evidence/per-app-counts.csv'), ['toolkit,read,approval,blocked,changed_vs_historical', ...[...per].sort().map(([k, c]) => `${k},${c.read},${c.approval},${c.blocked},${c.changed}`), `TOTAL,${totals.read},${totals.approval},${totals.blocked},${totals.changed}`].join('\n') + '\n')
  console.log(JSON.stringify({ tools: out.length - 1, toolkits: per.size, ...totals }))
})
