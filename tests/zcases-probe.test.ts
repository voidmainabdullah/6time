import { it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { zCases } from './zcases-fixtures'
import { route } from '#/genius/turn/router'
import { buildRegistry } from '#/server/genius/turn'
import { integrationNames } from '#/genius/integrations'
import { decidesForMe } from '#/genius/build/discovery'

/** Probe only (not part of the suite): prints how each Z case routes today. OUT=path writes JSON. */
const boom = new Proxy({}, { get: () => () => { throw new Error('no adapter') } }) as never
const reg = buildRegistry({ ctx: { repo: boom, userId: 'u', config: {} } as never, workspaceId: 'ws1', snapshot: { modules: [] } })
it.runIf(!!process.env.ZPROBE)('probe', () => {
  const out = zCases.map((c) => {
    let cap = ''
    try { cap = route(reg, { surface: 'studio', workspaceId: 'ws1', input: { type: 'text', text: c.prompt } } as never).capability.id } catch (e) { cap = 'ERR ' + (e as Error).message }
    return { id: c.id, cap, apps: integrationNames(c.prompt).join('+'), decides: decidesForMe(c.prompt) }
  })
  if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(out, null, 1))
  console.log(out.map((o) => `${o.id} ${o.cap} apps=${o.apps || '-'} decides=${o.decides}`).join('\n'))
})
