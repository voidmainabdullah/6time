import {describe,it,expect} from 'vitest'
import {directTool,safeRead,gmailInputErrors} from '#/server/genius/externalPolicy'
// Official Composio Gmail toolkit: 61 current nondeprecated action IDs, fixture only.
const official=[
  "GMAIL_ADD_LABEL_TO_EMAIL",
  "GMAIL_BATCH_DELETE_MESSAGES",
  "GMAIL_BATCH_MODIFY_MESSAGES",
  "GMAIL_CREATE_EMAIL_DRAFT",
  "GMAIL_CREATE_FILTER",
  "GMAIL_CREATE_LABEL",
  "GMAIL_DELETE_DRAFT",
  "GMAIL_DELETE_FILTER",
  "GMAIL_DELETE_LABEL",
  "GMAIL_DELETE_MESSAGE",
  "GMAIL_DELETE_THREAD",
  "GMAIL_FETCH_EMAILS",
  "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
  "GMAIL_FORWARD_MESSAGE",
  "GMAIL_GET_ATTACHMENT",
  "GMAIL_GET_AUTO_FORWARDING",
  "GMAIL_GET_CONTACTS",
  "GMAIL_GET_DRAFT",
  "GMAIL_GET_FILTER",
  "GMAIL_GET_LABEL",
  "GMAIL_GET_LANGUAGE_SETTINGS",
  "GMAIL_GET_PEOPLE",
  "GMAIL_GET_PROFILE",
  "GMAIL_GET_VACATION_SETTINGS",
  "GMAIL_IMPORT_MESSAGE",
  "GMAIL_INSERT_MESSAGE",
  "GMAIL_LIST_CSE_IDENTITIES",
  "GMAIL_LIST_CSE_KEYPAIRS",
  "GMAIL_LIST_DRAFTS",
  "GMAIL_LIST_FILTERS",
  "GMAIL_LIST_FORWARDING_ADDRESSES",
  "GMAIL_LIST_HISTORY",
  "GMAIL_LIST_LABELS",
  "GMAIL_LIST_SEND_AS",
  "GMAIL_LIST_SMIME_INFO",
  "GMAIL_LIST_THREADS",
  "GMAIL_MODIFY_THREAD_LABELS",
  "GMAIL_MOVE_THREAD_TO_TRASH",
  "GMAIL_MOVE_TO_TRASH",
  "GMAIL_PATCH_LABEL",
  "GMAIL_PATCH_SEND_AS",
  "GMAIL_REPLY_TO_THREAD",
  "GMAIL_SEARCH_PEOPLE",
  "GMAIL_SEND_DRAFT",
  "GMAIL_SEND_EMAIL",
  "GMAIL_SETTINGS_GET_IMAP",
  "GMAIL_SETTINGS_GET_POP",
  "GMAIL_SETTINGS_SEND_AS_GET",
  "GMAIL_STOP_WATCH",
  "GMAIL_UNTRASH_MESSAGE",
  "GMAIL_UNTRASH_THREAD",
  "GMAIL_UPDATE_CONTACT",
  "GMAIL_UPDATE_DRAFT",
  "GMAIL_UPDATE_IMAP_SETTINGS",
  "GMAIL_UPDATE_LABEL",
  "GMAIL_UPDATE_LANGUAGE_SETTINGS",
  "GMAIL_UPDATE_POP_SETTINGS",
  "GMAIL_UPDATE_SEND_AS",
  "GMAIL_UPDATE_VACATION_SETTINGS",
  "GMAIL_WHO_AM_I"
]
describe('official Gmail capability inventory',()=>{
 it('classifies every documented nondeprecated ID without upgrading writes to reads',()=>{
  const read=official.filter(t=>safeRead('gmail',t))
  const write=official.filter(t=>directTool('gmail',t)&&!safeRead('gmail',t))
  const blocked=official.filter(t=>!directTool('gmail',t))
  expect([read.length,write.length,blocked.length]).toEqual([25,18,18])
  expect(write).toContain('GMAIL_CREATE_EMAIL_DRAFT')
  expect(write).toContain('GMAIL_CREATE_FILTER')
  expect(read).toContain('GMAIL_GET_ATTACHMENT')
  expect(blocked).toContain('GMAIL_SEND_DRAFT')
  expect(blocked).toContain('GMAIL_DELETE_MESSAGE')
  expect(safeRead('gmail','GMAIL_CREATE_FILTER',true)).toBe(false)
 })
 it('rejects forwarding rules, mailbox overrides, raw file fields and broad filters',()=>{
  expect(gmailInputErrors('GMAIL_CREATE_FILTER',{user_id:'me',criteria:{from:'test@example.org'},action:{addLabelIds:['Label_123']}})).toEqual([])
  expect(gmailInputErrors('GMAIL_CREATE_FILTER',{criteria:{from:'test@example.org'},action:{forward:'test@example.org'}})).not.toEqual([])
  expect(gmailInputErrors('GMAIL_GET_DRAFT',{user_id:'other@example.org'})).not.toEqual([])
  expect(gmailInputErrors('GMAIL_CREATE_EMAIL_DRAFT',{attachment:{url:'https://example.org'}})).not.toEqual([])
  expect(gmailInputErrors('GMAIL_CREATE_FILTER',{criteria:{},action:{addLabelIds:['Label_123']}})).not.toEqual([])
 })
})
