import { useAuthStore } from '#/genius/auth/authStore'
import { useSyncStore } from '#/crm/sync/engine'
import { isEmbedded } from '#/components/workspace/embed'

/** Before the first successful cloud snapshot, an empty browser cache is not
 * evidence of an empty workspace. Local-only mode remains usable intentionally. */
export function useCrmSnapshotAvailability(): 'loading' | 'unavailable' | 'ready' {
  const signedIn = useAuthStore((s) => s.status === 'signedIn')
  const mode = useSyncStore((s) => s.mode)
  const hasSnapshot = useSyncStore((s) => s.lastSyncedAt !== null)
  if (!signedIn || isEmbedded() || hasSnapshot) return 'ready'
  if (mode === 'off' || mode === 'connecting') return 'loading'
  if (mode === 'offline') return 'unavailable'
  return 'ready'
}

export function useInitialCrmLoad(): boolean {
  return useCrmSnapshotAvailability() === 'loading'
}
