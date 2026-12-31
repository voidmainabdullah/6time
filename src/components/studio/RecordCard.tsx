import { Check, Info } from 'lucide-react'
import type { RecordDraft } from '#/genius/service/recordDraft'
import { Button } from '#/components/ui/Button'
import { Icon } from '#/components/ui/Icon'
import { draftPhase } from '#/genius/present/phase'
import { PhaseBadge } from './PhaseBadge'

/** The review for a record written from words: the exact values, what was assumed, and Confirm / Cancel. Nothing here saves; the buttons call the Studio store. */
export function RecordCard({ draft, onConfirm, onCancel, readOnly }: { readOnly?: boolean; draft: RecordDraft; onConfirm: () => void; onCancel: () => void }) {
  const saved = draft.status === 'saved'
  const blocked = draft.problems.length > 0 || !draft.permission.allowed
  const phase = draftPhase({ status: draft.status, outcome: draft.outcome, stuck: blocked })
  return (
    <div className="scroll-thin h-full overflow-y-auto p-4 sm:p-6" data-testid="record-card">
      <div className="mx-auto w-full max-w-[760px] space-y-4">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-subtle"><Icon name="UserPlus" size={17} className="text-link" /></span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-medium">New record in {draft.moduleName}</h2>
              <PhaseBadge phase={phase} testId="record-state" />
            </div>
            <p className="mt-1 text-[13px] text-muted">{draft.request}</p>
          </div>
        </div>
        <div className="overflow-hidden rounded-lg border border-line">
          <table className="w-full text-left text-[13px]" data-testid="record-values">
            <tbody>{draft.lines.map((l) => <tr key={l.label} className="border-b border-line last:border-0"><td className="section-label w-1/3 px-3 py-2 font-medium">{l.label}</td><td className="px-3 py-2">{l.value}</td></tr>)}</tbody>
          </table>
        </div>
        {draft.assumptions.length > 0 && <ul className="space-y-1 text-[13px] text-muted">{draft.assumptions.map((a, i) => <li key={i}>{a}</li>)}</ul>}
        {draft.problems.length > 0 && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-line bg-surface p-3 text-[13px]"><Info size={15} className="mt-0.5 shrink-0 text-muted" /><span>It cannot be added yet: {draft.problems.join('; ')}.</span></div>
        )}
        {!draft.permission.allowed && <div role="alert" className="flex items-start gap-2 rounded-xl border border-line bg-surface p-3 text-[13px]"><Info size={15} className="mt-0.5 shrink-0 text-muted" /><span>{draft.permission.message}</span></div>}
        <div className="flex flex-wrap items-center gap-2 pb-2">
          {saved ? (phase === 'completed' ? <span className="flex items-center gap-1.5 text-[13px] text-success"><Check size={15} />Added to {draft.moduleName}.</span> : <span className="text-[13px] text-muted">The saved record does not match everything above. The chat says which values to check.</span>) : (
            <>
              <Button variant="primary" size="md" icon="Check" onClick={onConfirm} disabled={blocked || readOnly}>Confirm</Button>
              <Button size="md" variant="ghost" onClick={onCancel}>Cancel</Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
