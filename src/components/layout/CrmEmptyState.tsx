import type { ReactNode } from 'react'
import { PageSkeleton, ReadError, type SkeletonVariant } from '#/components/ui/misc'
import { syncNow } from '#/crm/sync/engine'
import { useCrmSnapshotAvailability } from '#/hooks/useInitialCrmLoad'

/** Use only in the branch where a workspace has no locally available content.
 * Never hide an existing cached result while cloud sync refreshes it. */
export function CrmEmptyState({ children, variant = 'cards', label = 'Loading workspace data…' }: {
  children: ReactNode; variant?: SkeletonVariant; label?: string
}) {
  const state = useCrmSnapshotAvailability()
  if (state === 'loading') return <PageSkeleton header={false} variant={variant} label={label} />
  if (state === 'unavailable') return <ReadError title="Could not load workspace data" message="The connection failed before the first successful sync. Try again to check for your saved data." onRetry={() => void syncNow()} />
  return <>{children}</>
}
