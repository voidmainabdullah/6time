import { Loader2 } from 'lucide-react'
import { PHASE_LABEL, phaseTone, type Phase } from '#/genius/present/phase'
import { cn } from '#/utils/id'

const TONE = { good: 'border-success/40 text-success', bad: 'border-danger/40 text-danger', warn: 'border-warning/40 text-warning', plain: 'border-line text-muted' }
const BUSY: ReadonlySet<Phase> = new Set(['executing', 'verifying', 'synchronizing'])

/** Where a piece of work is, the same words and colours on every card */
export function PhaseBadge({ phase, label, testId }: { phase: Phase; /** more exact words for the same phase */ label?: string; testId?: string }) {
  return (
    <span role="status" data-testid={testId} data-phase={phase} className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium', TONE[phaseTone(phase)])}>
      {BUSY.has(phase) && <Loader2 size={11} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}{label ?? PHASE_LABEL[phase]}
    </span>
  )
}
