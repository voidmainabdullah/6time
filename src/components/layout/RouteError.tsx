import { Link } from '@tanstack/react-router'
import { buttonClass } from '#/components/ui/Button'
import { Icon } from '#/components/ui/Icon'

/** Shown when a page crashes: a clear message and a way out, never a blank screen. */
export function RouteError({ error, reset }: { error: unknown; reset: () => void }) {
  const network = error instanceof Error && /network|fetch|load.*chunk/i.test(error.message)
  return (
    <div role="alert" className="mx-auto max-w-md px-4 py-20 text-center">
      <div className="mx-auto mb-3 grid size-10 place-items-center rounded-lg border border-line bg-surface text-danger"><Icon name="AlertTriangle" size={18} /></div>
      <h1 className="text-lg font-semibold">Something went wrong on this page</h1>
      <p className="mt-1 text-[13px] text-muted">{network ? 'The page could not finish loading. Check your connection and try again.' : 'The page encountered an unexpected error. Try opening it again.'}</p>
      <div className="mt-5 flex justify-center gap-2">
        <button type="button" onClick={reset} className={buttonClass('primary')}>Try again</button>
        <Link to="/genius" className="inline-flex h-9 items-center rounded-lg border border-line px-4 text-[13px] hover:bg-subtle">Back to Studio</Link>
      </div>
    </div>
  )
}
