import { memo, useEffect, useMemo, useState } from 'react'
import { BarChart3, Bot, Boxes, Check, ClipboardCheck, Eye, FileText, Hammer, ListChecks, MessageSquare, PenTool, Play, RefreshCw, Route, Search, Send, ShieldCheck, Undo2, Users, Wand2, Wrench } from 'lucide-react'
import type { ChatItem } from '#/stores/studioStore'
import { DEFAULT_TOOL_REGISTRY, ThinkingState, type ToolDefinition } from '#/components/ui/ai-agent-response'
import { STUDIO_TOOL_PREFIX, studioTrace } from '#/genius/studioTrace'
import { STATUS_DONE_APPLIED, STATUS_DONE_PLAIN, STATUS_DONE_READY } from '#/utils/activityText'
import { PHASE_LABEL, turnPhase } from '#/genius/present/phase'
import { formatElapsed } from '#/utils/duration'
import { CopyDiagnostics } from './CopyDiagnostics'

type Steps = Extract<ChatItem, { kind: 'steps' }>

/** a ticking clock that only runs while `on`; the display stops on the exact value the task ended with */
export function useElapsed(item: Pick<Steps, 'running' | 'startedAt' | 'ms'>): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!item.running) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [item.running])
  return item.running ? Math.max(0, now - item.startedAt) : (item.ms ?? 0)
}

export function doneText(result: Steps['result']): string {
  return result === 'applied' ? STATUS_DONE_APPLIED : result === 'draft' ? STATUS_DONE_READY : STATUS_DONE_PLAIN
}

/** the headline: how long it has been going, or how it ended */
export function headline(item: Steps, elapsed: string): string {
  const phase = turnPhase(item)
  if (item.running) {
    const active = item.steps.filter(s=>s.status==='running').at(-1)
    return `${active?.key?.startsWith('task:') ? active.label : PHASE_LABEL[phase]} · ${elapsed}`
  }
  if (phase === 'awaiting_clarification') return 'Waiting for your answer'
  if (phase === 'failed') return `Stopped · ${elapsed}`
  if (phase === 'cancelled') return `Cancelled after ${elapsed}`
  // a turn that made a plan has only planned: the plan's own card says when it is done
  return phase === 'awaiting_approval' ? `Planned in ${elapsed}` : `Completed in ${elapsed}`
}

export const STRATEGY_LABEL: Record<string, string> = { single_agent: 'Single agent', parallel: 'Parallel', sequential: 'Sequential', orchestrator_workers: 'Orchestrator + workers', answer: 'Answer' }

const tool = (id: string, label: string, icon: ToolDefinition['icon']): [string, ToolDefinition] => [`${STUDIO_TOOL_PREFIX}${id}`, { name: `${STUDIO_TOOL_PREFIX}${id}`, label, icon }]

export const STUDIO_TOOL_REGISTRY: Record<string, ToolDefinition> = {
  ...DEFAULT_TOOL_REGISTRY,
  ...Object.fromEntries([
    tool('context', 'Modules', Boxes),
    tool('find', 'Search', Search),
    tool('handle', 'Search', Search),
    tool('design', 'Design', Wand2),
    tool('build', 'Build', Hammer),
    tool('validate', 'Check', ShieldCheck),
    tool('verify', 'Verify', ShieldCheck),
    tool('repair', 'Fix', Wrench),
    tool('prepare', 'Preview', Eye),
    tool('preview', 'Preview', Eye),
    tool('apply', 'Apply', PenTool),
    tool('summary', 'Summary', FileText),
    tool('core', 'Genius Core', Wand2),
    tool('agent', 'Agent', Bot),
    tool('intake', 'Request', Send),
    tool('classify', 'Route', Route),
    tool('gate', 'Policy', ShieldCheck),
    tool('analyze', 'Analyze', BarChart3),
    tool('plan', 'Plan', ListChecks),
    tool('assign', 'Agents', Users),
    tool('execute', 'Execute', Play),
    tool('approval', 'Approval', ClipboardCheck),
    tool('compensate', 'Roll back', Undo2),
    tool('respond', 'Respond', MessageSquare),
    tool('reconnect', 'Reconnect', RefreshCw),
  ]),
}

/** a message that is conversation, or not known to be more yet, is one line: what is happening now, or how long the answer took. Its steps are not a task */
const oneLine = (item: Steps) => (item.lane === 'open' || item.lane === 'chat') && (item.running || !item.outcome || item.outcome === 'done') && !item.steps.some(s=>s.key==='intent:understood'||s.key?.startsWith('task:'))

function QuickLine({ item }: { item: Steps }) {
  const ms = useElapsed(item)
  const now = item.steps.filter((s) => s.status === 'running').at(-1)
  return (
    <div className="rise-in flex flex-wrap items-center gap-1 text-[12.5px] text-muted tabular-nums" data-testid="activity-card" data-lane={item.lane} data-phase={turnPhase(item)} data-state={item.running ? 'running' : 'done'}>
      <p role="status" className="flex items-center gap-2">
        {item.running && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current motion-safe:animate-pulse" />}
        <span>{item.running ? (now?.label ?? 'Writing the reply') : `Answered in ${formatElapsed(ms)}${item.note ? `. ${item.note}` : ''}`}{item.running && ms >= 1000 ? ` · ${formatElapsed(ms)}` : ''}</span>
      </p>
      <CopyDiagnostics card={item} compact />
    </div>
  )
}

export const ActivityCard = memo(function ActivityCard({ item }: { item: Steps }) {
  return oneLine(item) ? <QuickLine item={item} /> : <ActivityRail item={item} />
})

/**
 * The activity of one Genius task as an agent activity rail: a shimmering header while it works, the thought block (the
 * pipeline working out the request), then one chip per real pipeline step with its status, detail and duration. It opens
 * while the task runs and folds itself when the task settles; the finished rail stays in the chat to be read again.
 */
function ActivityRail({ item }: { item: Steps }) {
  const ms = useElapsed(item)
  const elapsed = formatElapsed(ms)
  // a running step shows how long it has been going; the clock moves once a second, not on every tick
  const tick = item.running ? Math.floor(ms / 1000) : 0
  const nodes = useMemo(() => studioTrace({ steps: item.steps, running: item.running, outcome: item.outcome, now: item.running ? item.startedAt + tick * 1000 : undefined }), [item.steps, item.running, item.outcome, item.startedAt, tick])
  const waiting = !item.running && item.outcome === 'waiting'
  const finished = !item.running && (!item.outcome || item.outcome === 'done')
  return (
    <div className="rise-in" data-testid="activity-card" data-phase={turnPhase(item)} data-state={item.running ? 'running' : (item.outcome ?? 'done')}>
      {item.strategy && <span data-testid="strategy-badge" title="How Genius organised this request" className="mb-1 inline-block rounded-full border border-border px-2 py-px text-[11px] leading-[16px] text-muted">{STRATEGY_LABEL[item.strategy] ?? item.strategy}</span>}
      <ThinkingState nodes={nodes} tools={STUDIO_TOOL_REGISTRY} working={item.running} workingLabel={headline(item, elapsed)} defaultExpanded={waiting} footer={<CopyDiagnostics card={item} />} />
      {finished && (
        <p className="rise-in mt-0.5 flex items-center gap-1.5 pl-[3px] text-[12.5px] text-muted"><Check size={13} className="text-success" />{doneText(item.result)}</p>
      )}
    </div>
  )
}
