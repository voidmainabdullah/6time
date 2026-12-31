import { ArrowLeft, Layers } from 'lucide-react'
import type { ChatItem } from '#/stores/studioStore'
import { rowsFromApproval, warningsOf, type Now } from '#/genius/present/changes'
import { approvalPhase, runPhase } from '#/genius/present/phase'
import { PhaseBadge } from './PhaseBadge'
import { rowsOfRun } from '#/genius/present/planRows'
import { ChangeTable } from './ChangeTable'
import { countText } from './ChangeSummary'
import { countRows } from '#/genius/present/changes'

type Run = Extract<ChatItem, { kind: 'serverRun' }>
type Approval = Extract<ChatItem, { kind: 'approval' }>

/**
 * Every value a plan writes, as rows, from the very operations the approval covers. It is for reading: the one approval is the card in
 * the chat, and this links back to it.
 */
export function PlannedChanges({ run, modules, now, onOpenApproval }: { run: Run | Approval; modules: Now['modules']; now?: Now; onOpenApproval?: () => void }) {
  const isRun = run.kind === 'serverRun'
  const rows = isRun ? rowsOfRun(run, now ?? { modules }) : rowsFromApproval(run.approval)
  const phase = isRun ? runPhase(run) : approvalPhase(run)
  const waiting = phase === 'awaiting_approval'
  const skipped = isRun && run.tally ? run.tally.duplicate + run.tally.invalid + run.tally.existing : 0
  const warnings = warningsOf(rows)
  return (
    <div className="mx-auto flex max-w-6xl flex-col p-5 text-[13px]" data-testid="planned-changes" data-phase={phase}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Layers size={16} className="text-muted" aria-hidden="true" />
        <h3 className="text-sm font-semibold">Review changes</h3>
        <PhaseBadge phase={phase} testId="review-state" />
        {isRun && run.approval && run.approval.planVersion > 1 && <span className="text-[11px] text-muted">version {run.approval.planVersion}</span>}
        {onOpenApproval && <button type="button" onClick={onOpenApproval} data-testid="go-to-approval" className="ml-auto flex h-8 items-center gap-1.5 rounded-lg border border-line px-3 text-[13px] transition hover:bg-surface"><ArrowLeft size={14} aria-hidden="true" />{waiting ? 'Go to approval in chat' : 'Show in chat'}</button>}
      </div>
      <p className="text-muted">{countText(countRows(rows, skipped))}. {waiting ? 'Nothing is applied yet. You approve or cancel this on its card in the chat; this page is for checking it.' : phase === 'completed' ? 'This is what was applied.' : phase === 'executing' || phase === 'verifying' || phase === 'synchronizing' ? 'It is being applied now.' : 'The card in the chat says what was done and what was not.'}</p>
      {warnings.length > 0 && <ul className="mt-2 list-disc space-y-0.5 pl-5 text-warning" data-testid="review-warnings">{warnings.map((w) => <li key={w.text} className="[overflow-wrap:anywhere]">{w.items.length > 5 ? `${w.items.length} items (${w.items.slice(0, 5).join(', ')}…)` : w.items.join(', ')}: {w.text}</li>)}</ul>}
      {isRun && run.approval?.summary && <p className="mt-2 text-muted">{run.approval.summary}</p>}
      <div className="mt-3"><ChangeTable rows={rows} /></div>
    </div>
  )
}
