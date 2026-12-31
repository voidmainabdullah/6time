import { humanFailureText } from '#/genius/intelligence/recovery'
import { PhaseBadge } from './PhaseBadge'
import type { ChatItem } from '#/stores/studioStore'
import { rowsFromApproval } from '#/genius/present/changes'
import { approvalPhase, PHASE_LABEL } from '#/genius/present/phase'
import { ChangeSummary } from './ChangeSummary'
import { Button } from '#/components/ui/Button'
import { cn } from '#/utils/id'
import { approvalItemView, approvalTitle } from '#/genius/present/approvalView'

type Item = Extract<ChatItem, { kind: 'approval' }>
const LABEL = (item: Item, external: boolean) => (item.unsure ? 'Not confirmed' : item.state === 'expired' ? 'Expired' : item.state === 'applied' && external ? 'Done' : PHASE_LABEL[approvalPhase(item)])
/** more changes than this are shown as a summary, with every value one click away; a message to somebody outside is always shown in full */
const FULL = 4

/** One proposed change: every value it would write, before and after. Nothing happens until Approve is pressed. */
export function ApprovalCard({ item, disabled, readOnly, onApprove, onCancel, onRefresh, onViewChanges }: { item: Item; disabled?: boolean; readOnly?: boolean; onApprove: () => void; onCancel: () => void; onRefresh: () => void; onViewChanges?: () => void }) {
  const { preview } = item.approval
  const destructive = preview.items.some((i) => i.destructive)
  const external = preview.items.some((i) => i.external)
  const many = preview.items.length > 1
  // without a place to see all of it, all of it stays here
  const short = !!onViewChanges && !external && preview.items.length > FULL
  return (
    <section id={`card-${item.id}`} tabIndex={-1} data-phase={approvalPhase(item)} className="rise-in w-full max-w-[min(100%,720px)] rounded-xl border border-line p-3 text-[13px]" aria-label="Change to approve" data-testid="approval-card" data-state={item.state}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 font-medium [overflow-wrap:anywhere]">{approvalTitle(preview)}</h3>
        <PhaseBadge phase={approvalPhase(item)} label={LABEL(item, external)} testId="approval-state" />
      </div>
      {short && <ChangeSummary rows={rowsFromApproval(item.approval)} onViewAll={onViewChanges} />}
      <ol className="mt-2 space-y-3" hidden={short}>
        {!short && preview.items.map((i) => { const view = approvalItemView(i, item.approval.args); return (
          <li key={i.id}>
            {many && <p className={cn('font-medium [overflow-wrap:anywhere]', i.destructive && 'text-danger')}>{view.title}</p>}
            {view.rows.length > 0 && (
              <dl className="mt-1 divide-y divide-line rounded-lg border border-line">
                {view.rows.map((c, n) => (
                  <div key={n} className="px-3 py-2">
                    <dt className="text-xs text-muted">{c.label}</dt>
                    <dd className="mt-0.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {!i.external && i.tool !== 'create_record' && <><span className="sr-only">Before: </span><span className="text-muted">{c.before || 'empty'}</span><span aria-hidden="true" className="mx-1.5 text-muted">→</span><span className="sr-only">After: </span></>}
                      <span>{c.after || 'empty'}</span>
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </li>
        )})}
      </ol>
      {item.state === 'waiting' && preview.items.some(i => i.destructive && !i.external) && <p className="mt-2 text-xs text-muted">Records go to the trash and can be restored from there.</p>}
      {item.state === 'waiting' && external && <p className="mt-2 text-xs text-muted">This is sent to another service as soon as you approve it, and may not be reversible.</p>}
      {item.message && <p role={item.state === 'failed' ? 'alert' : undefined} className="mt-2 whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{item.unsure?(/^HubSpot did not confirm every requested contact in this batch\./.test(item.message)?humanFailureText(item.message,'unknown'):'I could not verify whether the provider completed this action. Check the connected app before trying again.'):item.state==='failed'||item.state==='expired'?humanFailureText(item.message,'unknown'):item.message}</p>}
      {item.state === 'waiting' && readOnly && <p className="mt-2 text-xs text-muted">Switch to Full Access to approve this change.</p>}
      {item.state === 'waiting' && (
        <div className="mt-3 flex gap-2">
          <Button variant={destructive ? 'danger' : 'primary'} size="md" onClick={onApprove} disabled={disabled || readOnly} data-testid="approval-approve">Approve</Button>
          <Button variant="ghost" size="md" onClick={onCancel} disabled={disabled}>Cancel</Button>
        </div>
      )}
      {item.refresh && (item.state === 'failed' || item.state === 'expired') && <Button className="mt-3" onClick={onRefresh} disabled={disabled || readOnly}>Preview again</Button>}
    </section>
  )
}
