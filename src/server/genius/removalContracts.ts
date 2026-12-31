/**
 * Reviewed contracts for removing things in connected apps. The generic name blocklist in externalPolicy.ts stays: only the exact tools
 * listed here are admitted, each with its effect, whether it can be undone, the one target it may name, the permission it needs and how
 * the result is checked. Permanent deletion is off unless a workspace operator lists the exact tool id in GENIUS_PERMANENT_DELETE_TOOLS.
 * Batch, "all", filter-based and schema/property removals are never admitted.
 */
export type RemovalEffect = 'trash' | 'archive' | 'restore' | 'permanent_delete'
export interface RemovalContract {
  tool: string
  toolkit: string
  effect: RemovalEffect
  /** what the person is told before approving, in plain words */
  consequence: string
  recoverable: boolean
  /** the single argument that names the target; exactly one stable provider id */
  target: readonly string[]
  /** the workspace permission needed on top of the right to run external actions */
  permission: 'records.delete' | 'records.restore' | 'records.purge'
  /** the read that proves the outcome; a 404 alone is never proof of deletion */
  verify: { tool: string; expect: string }
}
const C = (c: RemovalContract) => c
export const REMOVAL_CONTRACTS: readonly RemovalContract[] = [
  C({ tool: 'GMAIL_MOVE_TO_TRASH', toolkit: 'gmail', effect: 'trash', recoverable: true, target: ['message_id', 'messageId', 'id'], permission: 'records.delete', consequence: 'Moves this one email to Gmail Trash. It can be restored for 30 days, after which Gmail deletes it.', verify: { tool: 'GMAIL_GET_MESSAGE', expect: 'the message carries the TRASH label' } }),
  C({ tool: 'GMAIL_MOVE_THREAD_TO_TRASH', toolkit: 'gmail', effect: 'trash', recoverable: true, target: ['thread_id', 'threadId', 'id'], permission: 'records.delete', consequence: 'Moves this one conversation to Gmail Trash. It can be restored for 30 days.', verify: { tool: 'GMAIL_FETCH_MESSAGE_BY_THREAD_ID', expect: 'every message carries the TRASH label' } }),
  C({ tool: 'GMAIL_UNTRASH_MESSAGE', toolkit: 'gmail', effect: 'restore', recoverable: true, target: ['message_id', 'messageId', 'id'], permission: 'records.restore', consequence: 'Restores this one email from Gmail Trash.', verify: { tool: 'GMAIL_GET_MESSAGE', expect: 'the TRASH label is gone' } }),
  C({ tool: 'GMAIL_UNTRASH_THREAD', toolkit: 'gmail', effect: 'restore', recoverable: true, target: ['thread_id', 'threadId', 'id'], permission: 'records.restore', consequence: 'Restores this one conversation from Gmail Trash.', verify: { tool: 'GMAIL_FETCH_MESSAGE_BY_THREAD_ID', expect: 'the TRASH label is gone' } }),
  C({ tool: 'GMAIL_DELETE_MESSAGE', toolkit: 'gmail', effect: 'permanent_delete', recoverable: false, target: ['message_id', 'messageId', 'id'], permission: 'records.purge', consequence: 'Permanently deletes this one email, skipping Trash. This cannot be undone.', verify: { tool: 'GMAIL_GET_MESSAGE', expect: 'the provider reports the message no longer exists, read twice' } }),
  C({ tool: 'HUBSPOT_ARCHIVE_CONTACT', toolkit: 'hubspot', effect: 'archive', recoverable: true, target: ['contactId', 'contact_id'], permission: 'records.delete', consequence: 'Archives this one HubSpot contact. HubSpot keeps it restorable for 90 days; it is not a GDPR deletion.', verify: { tool: 'HUBSPOT_GET_CONTACT', expect: 'the contact reads back with archived=true' } }),
  C({ tool: 'HUBSPOT_ARCHIVE_COMPANY', toolkit: 'hubspot', effect: 'archive', recoverable: true, target: ['companyId', 'company_id'], permission: 'records.delete', consequence: 'Archives this one HubSpot company. HubSpot keeps it restorable for 90 days.', verify: { tool: 'HUBSPOT_GET_COMPANY', expect: 'the company reads back with archived=true' } }),
  C({ tool: 'HUBSPOT_DELETE_CONTACT_GDPR', toolkit: 'hubspot', effect: 'permanent_delete', recoverable: false, target: ['objectId', 'contactId'], permission: 'records.purge', consequence: 'Permanently deletes this one HubSpot contact and its personal data (GDPR deletion). This cannot be undone.', verify: { tool: 'HUBSPOT_GET_CONTACT', expect: 'the contact is absent from active and archived reads, read twice' } }),
  C({ tool: 'HUBSPOT_DELETE_DEAL_GDPR', toolkit: 'hubspot', effect: 'permanent_delete', recoverable: false, target: ['objectId', 'dealId'], permission: 'records.purge', consequence: 'Permanently deletes this one HubSpot deal. This cannot be undone.', verify: { tool: 'HUBSPOT_GET_DEAL', expect: 'the deal is absent from active and archived reads, read twice' } }),
]
const byTool = new Map(REMOVAL_CONTRACTS.map((c) => [c.tool, c]))

const permanentAllowed = (env: Record<string, string | undefined>) => new Set((env.GENIUS_PERMANENT_DELETE_TOOLS ?? '').split(',').map((s) => s.trim()).filter(Boolean))
const defaultEnv = (): Record<string, string | undefined> => (typeof process !== 'undefined' ? process.env : {})

export const removalContract = (tool: string): RemovalContract | undefined => byTool.get(tool)
/** admitted to the connected catalogue: reversible contracts always, a permanent one only when explicitly configured by its exact id */
export function removalAdmitted(tool: string, env = defaultEnv()): boolean {
  const c = byTool.get(tool)
  return !!c && (c.effect !== 'permanent_delete' || permanentAllowed(env).has(tool))
}

const ID = /^[A-Za-z0-9_.:-]{1,160}$/
/** exactly one stable target id, nothing broad: no lists, filters, wildcards or extra selectors */
export function removalInputErrors(tool: string, args: unknown, env = defaultEnv()): string[] {
  const c = byTool.get(tool)
  if (!c) return []
  if (!removalAdmitted(tool, env)) return [`${tool}: permanent deletion is not enabled for this workspace.`]
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ['Name exactly one item by its id.']
  const a = args as Record<string, unknown>
  const present = c.target.filter((k) => a[k] !== undefined)
  const errors: string[] = []
  if (present.length !== 1) errors.push(`Name exactly one item by its ${c.target[0]}.`)
  for (const k of present) if (typeof a[k] !== 'string' && typeof a[k] !== 'number' || !ID.test(String(a[k])) || /[*%]/.test(String(a[k]))) errors.push(`${k} must be one exact id.`)
  for (const [k, v] of Object.entries(a)) {
    if (c.target.includes(k) || k === 'user_id' && v === 'me' || k === 'userId' && v === 'me') continue
    errors.push(`${k}: only the one target id is accepted for a removal.`)
  }
  return errors
}

/** "remove" alone means the reversible option; a permanent removal needs words that say so */
export type RemovalIntent = 'permanent' | 'trash' | 'archive' | 'restore' | 'remove'
export function removalIntent(text: string): RemovalIntent | undefined {
  const t = text.toLowerCase()
  if (/\b(?:restore|untrash|recover|undelete|wapas\s+la\w*|bahal)\b/.test(t)) return 'restore'
  if (!/\b(?:delete|remove|trash|archive|erase|hata\w*|mita\w*|nikal\w*|khatam)\b/.test(t)) return undefined
  if (/\b(?:permanent\w*|forever|hard[- ]delete|irreversibl\w*|cannot be undone|can'?t be undone|gdpr|hamesha\s+ke\s+liye|mukammal\s+tor)\b/.test(t)) return 'permanent'
  if (/\btrash|bin\b/.test(t)) return 'trash'
  if (/\barchive\b/.test(t)) return 'archive'
  return 'remove'
}
/** does this tool do what the person asked? Never archive for "permanently delete", never delete for "trash" */
export function removalMatchesIntent(tool: string, intent: RemovalIntent | undefined): { ok: true } | { ok: false; reason: string } {
  const c = byTool.get(tool)
  if (!c) return { ok: true }
  if (!intent) return { ok: false, reason: 'The request does not ask to remove or restore anything.' }
  if (c.effect === 'restore') return intent === 'restore' ? { ok: true } : { ok: false, reason: 'The request does not ask to restore anything.' }
  if (intent === 'restore') return { ok: false, reason: 'A restore was asked for, not a removal.' }
  if (c.effect === 'permanent_delete') return intent === 'permanent' ? { ok: true } : { ok: false, reason: 'Permanent deletion needs an explicit request to delete permanently; the reversible option is proposed instead.' }
  if (intent === 'permanent') return { ok: false, reason: `This app action only ${c.effect === 'trash' ? 'moves it to Trash' : 'archives it'}; it is not a permanent deletion. Approve that, or ask again.` }
  return { ok: true }
}
/** a bounded target is one named item; "some", "all", plural without a name is refused until narrowed */
export const unboundedRemoval = (text: string) => /\b(?:all|every|some|any|sab|saare|saari|tamam|kuch)\s+(?:of\s+)?(?:the\s+|my\s+)?(?:contacts?|deals?|customers?|emails?|messages?|companies|records?|leads?)\b/i.test(text)

/** what the approval card shows for a removal, so the effect is named before anyone approves */
export function removalPreview(tool: string): { destructive: true; rows: { label: string; before: string; after: string }[] } | undefined {
  const c = byTool.get(tool)
  if (!c) return undefined
  return { destructive: true, rows: [
    { label: 'Effect', before: '', after: c.effect === 'permanent_delete' ? 'Permanent deletion' : c.effect === 'trash' ? 'Move to Trash' : c.effect === 'archive' ? 'Archive' : 'Restore' },
    { label: 'Can be undone', before: '', after: c.recoverable ? 'Yes' : 'No, this cannot be undone' },
    { label: 'What happens', before: '', after: c.consequence },
    { label: 'Checked afterwards by', before: '', after: `${c.verify.tool}: ${c.verify.expect}` },
  ] }
}
