import { ChevronDown, ShieldCheck, Eye } from 'lucide-react'

export type AccessMode = 'full' | 'read'
export interface AccessControl {
  mode: AccessMode
  onChange: (mode: AccessMode) => void
  disabled?: boolean
}

/** A single native, keyboard-accessible choice, independent of the prompt suggestion category. */
export function AccessModeSelect({ mode, onChange, disabled }: AccessControl) {
  const read = mode === 'read'
  const description = read
    ? 'Read Only: Genius can inspect and explain data. It cannot make changes or connect apps.'
    : 'Full Access: Genius can prepare supported changes. Your permissions and action approvals still apply.'
  return (
    <label className="genius-composer-pill relative inline-flex shrink-0 items-center gap-1.5" title={description}>
      {read ? <Eye size={14} aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />}
      <select
        aria-label="Genius access mode"
        aria-description={description}
        data-testid="genius-access-mode"
        disabled={disabled}
        value={mode}
        onChange={e => onChange(e.currentTarget.value === 'read' ? 'read' : 'full')}
        className="cursor-pointer appearance-none bg-transparent pr-4 outline-none focus-visible:ring-2 focus-visible:ring-link disabled:cursor-not-allowed disabled:opacity-50"
      >
        <option value="full">Full Access</option>
        <option value="read">Read Only</option>
      </select>
      <ChevronDown size={13} aria-hidden="true" className="pointer-events-none absolute right-2" />
    </label>
  )
}
