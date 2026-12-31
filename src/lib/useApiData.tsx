import { useCallback, type ReactNode } from 'react'
import { LoadingStatus, PageSkeleton, ReadError, type SkeletonVariant } from '#/components/ui/misc'
import { SetupRequired } from '#/components/ui/SetupRequired'
import { missingSupabaseVars, useAuthStore } from '#/genius/auth/authStore'
import { api, ApiFailure } from './api'
import { useReadQuery } from './useReadQuery'

export interface ApiQuery<T> {
  data?: T
  error?: ApiFailure | Error
  loading: boolean
  reload: () => void
  setData: (updater: (prev: T | undefined) => T | undefined) => void
}

/** Authenticate once the session is known; preserve a result only within its exact query and account. */
export function useApiData<T>(path: string): ApiQuery<T> {
  const status = useAuthStore((s) => s.status)
  const userId = useAuthStore((s) => s.userId)
  const read = useCallback((signal: AbortSignal) => api<T>(path, { signal }), [path])
  const query = useReadQuery(JSON.stringify([path, status, userId]), read, status === 'signedIn')
  return { ...query, loading: status === 'loading' || query.loading }
}

/** A read may be initially pending, refreshing the same result, empty, or
 * failed. Keep the last good result visible on transient refresh failures. */
export function Loadable<T>({ q, children, label, variant = 'table', loadingLabel = 'Loading information…' }: { q: ApiQuery<T>; children: (data: T) => ReactNode; label?: string; variant?: SkeletonVariant; loadingLabel?: string }) {
  const status = useAuthStore((s) => s.status)
  if (status === 'unconfigured') return <SetupRequired missing={missingSupabaseVars()}>{label ?? 'This page needs sign-in, which is not connected yet.'}</SetupRequired>
  if (status === 'signedOut') return <ReadError title="Sign in to continue" message="This information is only available to your signed-in account." />
  if (q.error instanceof ApiFailure && q.error.setupRequired) return <SetupRequired missing={(q.error.data.missing as string[]) ?? []}>{q.error.message}</SetupRequired>
  if (q.error instanceof ApiFailure && (q.error.status === 403 || q.error.code === 'forbidden')) return <ReadError title="You do not have access to this page" message="Ask your workspace administrator if you need access." />
  if (q.data !== undefined) return <>
    {q.loading && <LoadingStatus className="mb-3" label="Refreshing information…" />}
    {q.error && !q.loading && <div className="mb-3"><ReadError compact title="Could not refresh" message="Showing the last successful result. Try again to see the latest information." onRetry={q.reload} /></div>}
    <div aria-busy={q.loading}>{children(q.data)}</div>
  </>
  if (q.error && !q.loading) return <ReadError message={q.error.message} onRetry={q.reload} />
  if (q.loading || status === 'loading') return <PageSkeleton variant={variant} header={false} label={loadingLabel} />
  return <ReadError title="No response received" message="Try loading this information again." onRetry={q.reload} />
}
