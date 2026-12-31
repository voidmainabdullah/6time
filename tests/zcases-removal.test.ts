import { describe, expect, it } from 'vitest'
import { directTool } from '#/server/genius/externalPolicy'
import { REMOVAL_CONTRACTS, removalAdmitted, removalInputErrors, removalIntent, removalMatchesIntent, removalPreview, unboundedRemoval } from '#/server/genius/removalContracts'
import { zPrompt } from './zcases-fixtures'

/** Reviewed removal contracts: reachable when reviewed and bounded, refused otherwise. The generic blocklist is not removed. */
const ON = { GENIUS_PERMANENT_DELETE_TOOLS: 'GMAIL_DELETE_MESSAGE,HUBSPOT_DELETE_CONTACT_GDPR' }
const OFF = {}

describe('admission', () => {
  it('reversible contracts are admitted; the generic blocklist still refuses every other removal', () => {
    expect(directTool('hubspot', 'HUBSPOT_ARCHIVE_CONTACT')).toBe(true)
    expect(directTool('hubspot', 'HUBSPOT_ARCHIVE_COMPANY')).toBe(true)
    expect(directTool('gmail', 'GMAIL_MOVE_TO_TRASH')).toBe(true)
    for (const t of ['HUBSPOT_ARCHIVE_CONTACTS', 'HUBSPOT_ARCHIVE_DEALS', 'HUBSPOT_ARCHIVE_BATCH_OF_OBJECTS', 'HUBSPOT_ARCHIVE_PROPERTY_GROUP', 'HUBSPOT_PURGE_SCHEMA']) expect([t, directTool('hubspot', t)]).toEqual([t, false])
    for (const t of ['GMAIL_BATCH_DELETE_MESSAGES', 'GMAIL_DELETE_THREAD', 'GMAIL_DELETE_LABEL']) expect([t, directTool('gmail', t)]).toEqual([t, false])
  })
  it('a contract is bound to its own toolkit', () => expect(directTool('salesforce', 'HUBSPOT_ARCHIVE_CONTACT')).toBe(false))
  it('permanent deletion is off by default and on only for the exact configured tool id', () => {
    expect(removalAdmitted('GMAIL_DELETE_MESSAGE', OFF)).toBe(false)
    expect(removalAdmitted('HUBSPOT_DELETE_DEAL_GDPR', ON)).toBe(false)
    expect(removalAdmitted('GMAIL_DELETE_MESSAGE', ON)).toBe(true)
    expect(directTool('gmail', 'GMAIL_DELETE_MESSAGE')).toBe(false)
  })
  it('every contract names its effect, reversibility, one target, a permission and an independent verification read', () => {
    for (const c of REMOVAL_CONTRACTS) {
      expect(c.target.length).toBeGreaterThan(0)
      expect(c.verify.tool).not.toBe(c.tool)
      expect(c.recoverable).toBe(c.effect !== 'permanent_delete')
      expect(c.permission).toBe(c.effect === 'permanent_delete' ? 'records.purge' : c.effect === 'restore' ? 'records.restore' : 'records.delete')
    }
  })
})

describe('target and arguments', () => {
  it('exactly one stable id; lists, wildcards and extra selectors are refused', () => {
    expect(removalInputErrors('HUBSPOT_ARCHIVE_CONTACT', { contactId: '51' })).toEqual([])
    expect(removalInputErrors('GMAIL_MOVE_TO_TRASH', { message_id: '18c2f', user_id: 'me' })).toEqual([])
    expect(removalInputErrors('HUBSPOT_ARCHIVE_CONTACT', {})).not.toEqual([])
    expect(removalInputErrors('HUBSPOT_ARCHIVE_CONTACT', { contactId: '*' })).not.toEqual([])
    expect(removalInputErrors('HUBSPOT_ARCHIVE_CONTACT', { contactId: ['1', '2'] })).not.toEqual([])
    expect(removalInputErrors('HUBSPOT_ARCHIVE_CONTACT', { contactId: '1', filter: 'all' })).not.toEqual([])
    expect(removalInputErrors('GMAIL_DELETE_MESSAGE', { message_id: 'x' }, OFF)).toEqual(['GMAIL_DELETE_MESSAGE: permanent deletion is not enabled for this workspace.'])
    expect(removalInputErrors('GMAIL_DELETE_MESSAGE', { message_id: 'x' }, ON)).toEqual([])
  })
  it('broad requests are blocked until narrowed (Z41 style)', () => {
    expect(unboundedRemoval('delete some customers')).toBe(true)
    expect(unboundedRemoval('HubSpot mein sab contacts delete kar do')).toBe(true)
    expect(unboundedRemoval(zPrompt('Z33'))).toBe(false)
  })
})

describe('intent: the effect is the one asked for', () => {
  it('"remove" proposes the reversible option; permanent needs explicit words', () => {
    expect(removalIntent(zPrompt('Z33'))).toBe('remove')
    expect(removalIntent(zPrompt('Z17'))).toBe('remove')
    expect(removalIntent('permanently delete that email')).toBe('permanent')
    expect(removalIntent('move it to trash')).toBe('trash')
    expect(removalIntent('restore that email')).toBe('restore')
    expect(removalIntent('What is HubSpot?')).toBeUndefined()
  })
  it('Gmail Trash ≠ permanent delete; HubSpot archive ≠ hard deletion', () => {
    expect(removalMatchesIntent('GMAIL_MOVE_TO_TRASH', 'trash')).toEqual({ ok: true })
    expect(removalMatchesIntent('GMAIL_DELETE_MESSAGE', 'trash')).toMatchObject({ ok: false })
    expect(removalMatchesIntent('GMAIL_DELETE_MESSAGE', 'remove')).toMatchObject({ ok: false })
    expect(removalMatchesIntent('GMAIL_DELETE_MESSAGE', 'permanent')).toEqual({ ok: true })
    expect(removalMatchesIntent('HUBSPOT_ARCHIVE_CONTACT', 'remove')).toEqual({ ok: true })
    expect(removalMatchesIntent('HUBSPOT_ARCHIVE_CONTACT', 'permanent')).toMatchObject({ ok: false, reason: expect.stringMatching(/archives it; it is not a permanent deletion/) })
    // Z17: HubSpot offers no single-deal archive here, only GDPR deletion: "delete the deal" is not taken as permanent consent
    expect(removalMatchesIntent('HUBSPOT_DELETE_DEAL_GDPR', removalIntent(zPrompt('Z17')))).toMatchObject({ ok: false })
    expect(removalMatchesIntent('GMAIL_UNTRASH_MESSAGE', 'remove')).toMatchObject({ ok: false })
  })
  it('the approval card names the effect and says whether it can be undone', () => {
    expect(removalPreview('HUBSPOT_ARCHIVE_CONTACT')!.rows.map((r) => r.after).slice(0, 2)).toEqual(['Archive', 'Yes'])
    expect(removalPreview('GMAIL_DELETE_MESSAGE')!.rows.map((r) => r.after).slice(0, 2)).toEqual(['Permanent deletion', 'No, this cannot be undone'])
    expect(removalPreview('GMAIL_SEND_EMAIL')).toBeUndefined()
  })
})
