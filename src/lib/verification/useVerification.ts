import { useCallback, useEffect, useState } from 'react'
import { useAuthStore } from '#/genius/auth/authStore'
import { useCurrentUser, usePerms, useWsId } from '#/hooks/useData'
import type { CrmRecord, Field, Module } from '#/types'
import { errorMessage } from '#/lib/api'
import { canSeeRecord } from '#/genius/permissions/policy'
import { itemForValue, queueVerificationStatus, verificationKind, watchVerification, type VerificationItem, type VerificationTarget } from './client'

export interface FieldVerification {
  kind: NonNullable<ReturnType<typeof verificationKind>>
  value: string
  target: VerificationTarget
  userId: string
  canVerify: boolean
  item?: VerificationItem
  loading: boolean
  error?: string
  refresh: () => void
}

export function useFieldVerification(module: Module, record: CrmRecord, field: Field): FieldVerification | undefined {
  const ws = useWsId()
  const perms = usePerms()
  const user = useCurrentUser()
  const status = useAuthStore(s => s.status)
  const userId = useAuthStore(s => s.userId)
  const kind = verificationKind(field, module)
  const raw = record.data[field.id]
  const value = typeof raw === 'string' ? raw : ''
  const access = perms.fieldAccess(field)
  const enabled = !!(status === 'signedIn' && userId && ws && module.workspaceId === ws && record.workspaceId === ws && record.moduleId === module.id && !record.deletedAt && !record.archived && kind && value.trim() && canSeeRecord({role:perms.role,userId:user?.id ?? ''},module,record) && access !== 'hidden')
  // Include role and user in the key so an old response cannot be displayed after permission / identity changes.
  const key = enabled ? JSON.stringify([userId, user?.id, perms.role?.id, access, ws, record.id, record.updatedAt, field.id, kind, value]) : ''
  const [version, setVersion] = useState(0)
  const refresh = useCallback(() => setVersion(n => n + 1), [])
  const [result, setResult] = useState<{key: string; version: number; item?: VerificationItem; error?: string; loading: boolean}>()
  const target = {workspaceId: ws, recordId: record.id, fieldId: field.id}
  useEffect(() => {
    if (!enabled || !userId || !kind) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let pendingReads = 0
    const load = async () => {
      try {
        const returned = await queueVerificationStatus(userId, target)
        const item = itemForValue(returned, target, value, kind)
        if (disposed) return
        setResult({key, version, item, loading: false})
        // A job may be queued or still finishing. Poll a bounded amount; never start a provider call from the UI.
        if (item?.status === 'pending' && ++pendingReads <= 12) timer = setTimeout(load, 5000)
        else if (returned && !item && ++pendingReads <= 3) timer = setTimeout(load, 3000) // CRM sync may be settling
      } catch (e) {
        if (!disposed) setResult({key, version, error: errorMessage(e), loading: false})
      }
    }
    setResult({key, version, loading: true})
    const unsubscribe = watchVerification(userId, target, refresh)
    void load()
    return () => { disposed = true; if (timer) clearTimeout(timer); unsubscribe() }
    // Only stable semantic keys trigger a new request, not every object render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version, refresh])
  if (!enabled || !userId || !kind) return
  const current = result?.key === key && result?.version === version ? result : undefined
  return {
    kind, value, target, userId,
    canVerify: perms.canModule(module, 'edit') && access === 'edit',
    item: current?.item,
    loading: !current || current.loading,
    error: current?.error,
    refresh,
  }
}
