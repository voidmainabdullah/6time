import type { CrmRecord, Module } from '#/types'
import { useRecordStore } from '#/stores/recordStore'
import { useModuleStore } from '#/stores/moduleStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { useSettingsStore } from '#/stores/settingsStore'
import { useUserStore } from '#/stores/userStore'
import { logActivity, useActivityStore } from '#/stores/activityStore'
import { canModule, canSeeRecord, fieldAccess, type Actor } from '#/genius/permissions/policy'
import { toast } from '#/utils/toast'
import { openCrmDialog } from './dialogs'
import { contactChannels, openExternal } from './channels'

export type DirectChannel = 'email' | 'call' | 'whatsapp' | 'sms'
export const isDirectChannel = (id: string): id is DirectChannel => ['email', 'call', 'whatsapp', 'sms'].includes(id)
export interface RecordActionScope { workspaceId: string; moduleId: string; recordId: string }

export const scopeOf = (module: Module, record: CrmRecord): RecordActionScope => ({ workspaceId: module.workspaceId, moduleId: module.id, recordId: record.id })
export const validEmail = (value: string) => /^[^\s@?&#%]+@[^\s@?&#%]+\.[^\s@?&#%]+$/.test(value) && value.length <= 254

export function activeRecordActor(): Actor {
  const { users, roles } = useUserStore.getState()
  const id = useSettingsStore.getState().settings.currentUserId
  const user = users.find((u) => u.id === id) ?? users[0]
  return { userId: user?.id ?? '', role: roles.find((r) => r.id === user?.roleId) }
}

/** Record identity is workspace scoped; a reused record/module id elsewhere must
 * never provide the recipient for an external action. */
export function scopedRecord(scope: RecordActionScope) {
  const module = useModuleStore.getState().modules.find((m) => m.id === scope.moduleId && m.workspaceId === scope.workspaceId)
  const record = useRecordStore.getState().records.find((r) => r.id === scope.recordId && r.moduleId === scope.moduleId && r.workspaceId === scope.workspaceId)
  return module && record ? { module, record } : null
}

export function readableChannels(module: Module, record: CrmRecord, actor: Actor): ReturnType<typeof contactChannels> {
  if (!actor.userId || module.workspaceId !== record.workspaceId || module.id !== record.moduleId || record.deletedAt || !canSeeRecord(actor, module, record) || !canModule(actor.role, module, 'edit')) return {}
  const publicFields = module.fields.filter((f) => fieldAccess(actor.role, f) !== 'hidden' && !f.sensitive)
  return contactChannels({ ...module, fields: publicFields }, record)
}

function phoneFor(raw: string | undefined): string | undefined {
  if (!raw || !/^\+?[\d ().-]+$/.test(raw)) return undefined
  const digits = raw.replace(/\D/g, '')
  return digits.length >= 7 && digits.length <= 15 ? (raw.startsWith('+') ? '+' : '') + digits : undefined
}

export function directDisabledReason(id: string, module: Module | undefined, record: CrmRecord | undefined, actor: Actor): string | undefined {
  if (!isDirectChannel(id) && id !== 'paymentLink' && id !== 'payment') return undefined
  if (!module || !record || module.workspaceId !== record.workspaceId || module.id !== record.moduleId) return 'Select a record first'
  if (!actor.userId || !canSeeRecord(actor, module, record) || !canModule(actor.role, module, 'edit') || record.deletedAt) return 'Not available for your record access'
  if (id === 'paymentLink' || id === 'payment') return undefined
  const channels = readableChannels(module, record, actor)
  if (id === 'email') return channels.email && validEmail(channels.email) ? undefined : 'No readable valid email address'
  const phone = phoneFor(channels.phone)
  if (!phone) return 'No readable valid phone number'
  if (id === 'whatsapp' && phone.replace(/^\+/, '').startsWith('0')) return 'WhatsApp requires a country code'
  return undefined
}

/** The established record activity store drives the Activity tab/timeline.
 * Direct launches are attempts only. Accepted sends get their provider receipt.
 * No engagement-log dialog is opened and no manual duplicate is generated. */
export function logDirectActivity(scope: RecordActionScope, actorId: string, action: string, description: string, receipt?: string): boolean {
  if (!scopedRecord(scope)) return false
  if (receipt) {
    const marker = `[provider receipt: ${receipt}]`
    if (useActivityStore.getState().activities.some((a) => a.workspaceId === scope.workspaceId && a.moduleId === scope.moduleId && a.recordId === scope.recordId && a.action === action && a.description.includes(marker))) return true
    description += ` ${marker}`
  }
  logActivity({ ...scope, userId: actorId, action, entity: 'record', description })
  return true
}

export function recordEmailRecipient(scope: RecordActionScope, actor: Actor = activeRecordActor()): string | undefined {
  if (useWorkspaceStore.getState().currentId !== scope.workspaceId) return undefined
  const context = scopedRecord(scope)
  if (!context || directDisabledReason('email', context.module, context.record, actor)) return undefined
  return readableChannels(context.module, context.record, actor).email
}

export function runDirectAction(id: DirectChannel, scope: RecordActionScope): boolean {
  const context = scopedRecord(scope)
  const actor = activeRecordActor()
  const why = useWorkspaceStore.getState().currentId !== scope.workspaceId ? 'Open the record in its workspace first' : directDisabledReason(id, context?.module, context?.record, actor)
  if (!context || why) { toast.info('Action not available', why ?? 'Record not found'); return false }
  if (id === 'email') {
    openCrmDialog({ type: 'sendEmail', scope })
    return true
  }
  const phone = phoneFor(readableChannels(context.module, context.record, actor).phone)!
  const url = id === 'call' ? `tel:${phone}` : id === 'sms' ? `sms:${phone}` : `https://wa.me/${phone.replace(/^\+/, '')}`
  try {
    if (typeof window === 'undefined') return false
    openExternal(url)
    const label = id === 'call' ? 'dialer' : id === 'sms' ? 'SMS composer' : 'WhatsApp chat'
    logDirectActivity(scope, actor.userId, `${id}_launch_requested`, `Requested opening the ${label}. ${id === 'call' ? 'Call connection' : 'Message delivery'} not confirmed.`)
    return true
  } catch {
    toast.warning('Could not open the app', 'No completed communication was recorded.')
    return false
  }
}
