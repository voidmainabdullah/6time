import { useCallback, useEffect, useState } from 'react'
import { useWsId } from '#/hooks/useData'
import { turnCapability } from '#/genius/service/turnClient'
import { GRANTABLE, HEALTH_COLOR, STATE_LABEL, actionsFor, heartbeatText, nextText, slugify, type StatusView } from '#/genius/agents/view'
import type { Agent } from '#/genius/agents/contracts'
import { Page } from '#/components/layout/Page'
import { Button } from '#/components/ui/Button'
import { Badge, EmptyState, PageHeader, Skeleton } from '#/components/ui/misc'
import { Input } from '#/components/ui/controls'
import { toast } from '#/utils/toast'

const msg = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Nothing was changed.')

/** Agents: independent identities with an inbox, a heartbeat and limits. They read and propose; you approve anything that changes. */
export function AgentsPage() {
  const ws = useWsId()
  const [agents, setAgents] = useState<Agent[] | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [status, setStatus] = useState<Record<string, StatusView>>({})
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState({ name: '', role: '', allow: ['studio.propose'] as string[], perHour: '60' })
  const [task, setTask] = useState('')

  const load = useCallback(async () => {
    if (!ws) return
    try { setAgents((await turnCapability<{ agents: Agent[] }>('studio', ws, 'agent.list', {})).agents) } catch (e) { setAgents([]); toast.error(msg(e)) }
  }, [ws])
  const loadStatus = useCallback(async (id: string) => {
    if (!ws) return
    try { const s = await turnCapability<StatusView>('studio', ws, 'agent.status', { agentId: id }); setStatus((m) => ({ ...m, [id]: s })) } catch (e) { toast.error(msg(e)) }
  }, [ws])
  useEffect(() => { void load() }, [load])
  useEffect(() => { if (open) void loadStatus(open) }, [open, loadStatus])

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true)
    try { await fn(); toast.success(done); await load(); if (open) await loadStatus(open) } catch (e) { toast.error(msg(e)) } finally { setBusy(false) }
  }
  const create = () => run(() => turnCapability('studio', ws!, 'agent.create', { id: slugify(form.name), name: form.name.trim(), role: form.role.trim(), allow: form.allow, limits: { max_turns_per_hour: Math.max(1, Number(form.perHour) || 60) } }).then(() => setForm({ name: '', role: '', allow: ['studio.propose'], perHour: '60' })), 'Agent created')
  const send = (a: Agent) => run(() => turnCapability('studio', ws!, 'agent.send', { agentId: a.id, key: `ui-${Date.now()}`, payload: { surface: 'automation', workspaceId: ws, input: { type: 'capability', capability: 'studio.propose', args: { request: task.trim() } } } }).then(() => setTask('')), 'Task queued')
  const control = (a: Agent, to: 'stopped' | 'idle') => run(() => turnCapability('studio', ws!, 'agent.control', { agentId: a.id, to }), to === 'stopped' ? 'Agent stopped' : 'Agent started')

  return (
    <Page title="Agents">
      <PageHeader icon="Cpu" title="Agents" description="Independent assistants with their own inbox, heartbeat and limits. They read and plan; nothing changes until you approve it." />
      <div className="mb-6 rounded-xl border border-line bg-surface p-4">
        <h3 className="mb-3 text-sm font-medium">New agent</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Input placeholder="Name, for example Support scout" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Agent name" />
          <Input placeholder="What it is for (optional)" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} aria-label="Agent role" />
        </div>
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-sm">
          {GRANTABLE.map((g) => (
            <label key={g.id} className="flex items-center gap-2">
              <input type="checkbox" checked={form.allow.includes(g.id)} onChange={(e) => setForm({ ...form, allow: e.target.checked ? [...form.allow, g.id] : form.allow.filter((x) => x !== g.id) })} />
              {g.label}
            </label>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-muted">Turns per hour <Input type="number" min={1} max={1000} value={form.perHour} onChange={(e) => setForm({ ...form, perHour: e.target.value })} className="w-24" /></label>
          <Button variant="primary" disabled={busy || !ws || slugify(form.name).length < 3 || !form.allow.length} onClick={() => void create()}>Create agent</Button>
        </div>
      </div>

      {agents === null ? <div className="space-y-2"><Skeleton className="h-16" /><Skeleton className="h-16" /></div>
        : !agents.length ? <EmptyState icon="Cpu" title="No agents yet" description="Create one above, then give it a task. It wakes when mail arrives and goes back to sleep when idle." />
        : <div className="space-y-3">
          {agents.map((a) => {
            const s = status[a.id]
            const isOpen = open === a.id
            return (
              <div key={a.id} className="rounded-xl border border-line bg-surface">
                <button type="button" className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left" onClick={() => setOpen(isOpen ? null : a.id)} aria-expanded={isOpen}>
                  <span className="font-medium">{a.name}</span>
                  <Badge color={s ? HEALTH_COLOR[s.health.health] : undefined}>{STATE_LABEL[a.state]}{s ? ` · ${s.health.health}` : ''}</Badge>
                  <span className="text-xs text-muted">agent:{a.id}</span>
                  <span className="ml-auto text-xs text-muted">{a.max_turns_per_hour} turns/hour · {a.restarts}/{a.max_restarts} restarts</span>
                </button>
                {isOpen && (
                  <div className="space-y-4 border-t border-line px-4 py-4">
                    {a.role && <p className="text-sm text-muted">{a.role}</p>}
                    {!s ? <Skeleton className="h-10" /> : (
                      <>
                        <div className="grid gap-2 text-sm sm:grid-cols-4">
                          <div>Heartbeat<div className="text-muted">{heartbeatText(s.health.heartbeatAgeS)}</div></div>
                          <div>Inbox<div className="text-muted">{s.counts.queued} waiting · {s.counts.deadLetters} undeliverable</div></div>
                          <div>Last hour<div className="text-muted">{s.counts.runsLastHour} runs · {s.counts.failuresLastHour} failed</div></div>
                          <div>Next<div className="text-muted">{nextText(s.next)}</div></div>
                        </div>
                        {s.health.reasons.length > 0 && <p className="text-sm text-muted">{s.health.reasons.join(' · ')}</p>}
                        <div>
                          <h4 className="mb-2 text-sm font-medium">Recent runs</h4>
                          {!s.history.length ? <p className="text-sm text-muted">No runs yet.</p> : (
                            <ul className="space-y-1 text-sm">
                              {s.history.map((h) => (
                                <li key={h.id} className="flex flex-wrap items-center gap-2">
                                  <Badge color={h.status === 'done' ? '#34a853' : h.status === 'failed' ? '#ea4335' : undefined}>{h.status}</Badge>
                                  <span className="text-muted">{new Date(h.started_at).toLocaleString()}</span>
                                  {h.capability && <span className="text-muted">{h.capability}</span>}
                                  {h.error && <span className="truncate text-muted">{h.error}</span>}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Input placeholder="Give it a task, for example: summarise new support tickets" value={task} onChange={(e) => setTask(e.target.value)} className="min-w-64 flex-1" aria-label="Task" />
                      <Button variant="primary" disabled={busy || !task.trim() || a.state === 'stopped' || a.state === 'quarantined'} onClick={() => void send(a)}>Send task</Button>
                      {actionsFor(a.state).map((x) => <Button key={x} disabled={busy} onClick={() => void control(a, x === 'stop' ? 'stopped' : 'idle')}>{x === 'stop' ? 'Stop' : a.state === 'quarantined' ? 'Release' : 'Start'}</Button>)}
                      <Button disabled={busy} onClick={() => void loadStatus(a.id)}>Refresh</Button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>}
    </Page>
  )
}
