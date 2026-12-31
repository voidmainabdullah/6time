import { LogoIcon } from './Logo'
import { Button } from '#/components/ui/Button'
import { LoadingStatus } from '#/components/ui/misc'

/** Blocking first load / auth callback. The logo stays, with an accessible
 * and honest description; ordinary query reads reserve their own surfaces. */
export function LoadingScreen({ overlay = false, label = 'Loading Zedue…', detail, onRetry }: { overlay?: boolean; label?: string; detail?: string; onRetry?: () => void }) {
  return (
    <div className={overlay ? 'fixed inset-0 z-[90] flex items-center justify-center bg-app px-4' : 'flex min-h-screen w-full items-center justify-center bg-app px-4'}>
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <span aria-hidden="true" className="logo-load"><LogoIcon size={56} /></span>
        <LoadingStatus label={label} />
        {detail && <p role="status" aria-live="polite" className="text-xs text-muted">{detail}</p>}
        {onRetry && <Button icon="RefreshCw" onClick={onRetry}>Reload page</Button>}
      </div>
    </div>
  )
}
