import type { ChatItem } from '#/stores/studioStore'
import { standingRequests, type StandingLine } from './standing'

/**
 * What this conversation has really done, as one line the assistant and the planner read with the chat: verified changes with the ids of
 * their records, what waits for approval and what did not finish. It is built only from recorded outcomes (never from what a reply
 * said), so "that customer" after an approval has something exact to point at. The server still checks every id against the database.
 */
export const STATE_MARK = '[Recorded in this workspace, newest first]'
/** requirements and limits from further back in the chat: they still hold, and they are not work to do again */
export const EARLIER_MARK = 'Said earlier by the person, oldest first. It was handled then: keep to these requirements unless they changed them since, and do not carry them out again:'
export interface TouchedRecord { id: string; module: string; label: string; did: 'added' | 'changed' | 'removed' }

const MAX_ACTIONS = 5
const names = (xs: string[], max = 4) => `${xs.slice(0, max).join('; ')}${xs.length > max ? `; and ${xs.length - max} more` : ''}`
const one = (r: TouchedRecord) => `${r.did} “${r.label}” in ${r.module} (record ${r.id})`
type Op = { op?: string; moduleId?: string; module?: { id?: string; name?: string }; field?: { label?: string }; records?: { id: string; values: Record<string, unknown> }[]; [k: string]: unknown }

export function workState(chat: readonly ChatItem[], moduleName: (id: string) => string | undefined = () => undefined, /** settled in earlier messages that are not loaded */ before: readonly StandingLine[] = []): string | null {
  const done: string[] = [], waiting: string[] = [], open: string[] = []
  for (let i = chat.length - 1; i >= 0 && i >= chat.length - 60; i--) {
    const c = chat[i]
    if (c.kind === 'approval') {
      if (c.state === 'waiting') waiting.push(c.approval.preview.title)
      else if (c.touched?.length && done.length < MAX_ACTIONS) done.push(names(c.touched.map(one), 6))
      else if (c.unsure) open.push(`not confirmed: ${c.approval.preview.title}`)
      else if (c.state === 'failed') open.push(`not done: ${c.approval.preview.title}`)
    } else if (c.kind === 'serverRun') {
      const ops = c.ops as Op[]
      if (c.lifecycle === 'awaiting_approval') { waiting.push(`a plan with ${ops.length} change${ops.length === 1 ? '' : 's'} (${c.request.slice(0, 120)})`); continue }
      if (!['applied', 'published', 'failed', 'blocked'].includes(c.lifecycle)) continue
      const ok = new Set(c.actions.filter((a) => a.status === 'done').map((a) => a.id))
      const did = ops.filter((o) => ok.has(String(o.id)))
      const parts = did.flatMap((o): string[] => {
        const mod = o.moduleId ? moduleName(o.moduleId) ?? o.moduleId : ''
        if (o.op === 'records.create') return (o.records ?? []).map((r) => one({ id: r.id, module: mod, label: String(Object.values(r.values)[0] ?? r.id), did: 'added' }))
        if (o.op === 'module.create') return [`created the module ${o.module?.name}`]
        if (o.op === 'field.add') return [`added the field ${o.field?.label} to ${mod}`]
        return [`${String(o.op).replace('.', ' ')}${mod ? ` in ${mod}` : ''}`]
      })
      if (parts.length && done.length < MAX_ACTIONS) done.push(names(parts, 6))
      const left = c.actions.filter((a) => a.status !== 'done').length
      if (left) open.push(`${left} step${left === 1 ? '' : 's'} of “${c.request.slice(0, 80)}” did not finish`)
    }
  }
  const earlier = standingRequests(chat, before)
  if (!done.length && !waiting.length && !open.length && !earlier.length) return null
  const said = earlier.length ? `\n${EARLIER_MARK}\n${earlier.map((x) => `- ${x}`).join('\n')}` : ''
  return [STATE_MARK, ...done.map((d, n) => `${n + 1}. ${d}`), waiting.length ? `Waiting for approval, NOT done: ${names(waiting)}` : '', open.length ? `Unfinished: ${names(open)}` : '', !done.length && !waiting.length && !open.length ? 'Nothing recorded yet.' : ''].filter(Boolean).join('\n').slice(0, 3500 - said.length) + said
}

/** the record ids of each recorded action, newest first, read back from that line */
export function recentRecords(history: readonly { content: string }[]): string[][] {
  const line = [...history].reverse().find((h) => h.content.startsWith(STATE_MARK))
  if (!line) return []
  return line.content.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => [...l.matchAll(/\(record ([A-Za-z0-9_-]{1,80})\)/g)].map((m) => m[1])).filter((g) => g.length)
}
/** how many records the newest action was about, including the ones the line leaves out */
export const latestCount = (history: readonly { content: string }[]): number => {
  const line = [...history].reverse().find((h) => h.content.startsWith(STATE_MARK))?.content.split('\n').find((l) => /^1\. /.test(l)) ?? ''
  return (line.match(/\(record /g)?.length ?? 0) + Number(/and (\d+) more/.exec(line)?.[1] ?? 0)
}
