import {prepareToolQuery,toolRelevance} from './toolRetrieval'
import {ROADMAP_TOOLKITS,documentedRoadmapReads,documentedRoadmapWrites} from './roadmapToolPolicy'
import { ApiError } from '#/server/http'
import {PROSPECTING_TOOLKITS,documentedProspectingReads,documentedProspectingWrites} from './prospectingToolPolicy'
import {QUALITY_TOOLKITS,documentedQualityReads,documentedQualityWrites} from './qualityToolPolicy'
import {LEGAL_TOOLKITS,documentedLegalReads,documentedLegalWrites} from './legalToolPolicy'
import {PAYMENT_TOOLKITS,documentedPaymentReads,documentedPaymentWrites} from './paymentToolPolicy'
import {CALLING_TOOLKITS,documentedCallingReads,documentedCallingWrites} from './callingToolPolicy'
import {MESSAGING_TOOLKITS,documentedMessagingReads,documentedMessagingWrites} from './messagingToolPolicy'
import {COACHING_TOOLKITS,documentedCoachingReads,documentedCoachingWrites} from './coachingToolPolicy'
import { SPREADSHEET_TOOLKITS,documentedSheetReads,documentedSheetWrites } from './spreadsheetToolPolicy'
import { FILE_TOOLKITS,documentedFileReads,documentedFileWrites } from './fileToolPolicy'
// Meta tools must never replace an individual, reviewable operation.
/** bulk READS are ordinary reads (BATCH only worries us for writes); the provider still has to mark them read-only to run without approval */
export const MAIL_TOOLKITS = new Set(['gmail', 'outlook', 'googlecontacts', 'zoho_mail', 'front'])
export const CALENDAR_TOOLKITS = new Set(['googlecalendar','calendly','cal','microsoft_bookings','savvycal','acuity_scheduling'])
export const VIDEO_TOOLKITS = new Set(['googlemeet','zoom','webex'])
export const VALIDATED_TOOLKITS = new Set([...MAIL_TOOLKITS,...CALENDAR_TOOLKITS,...VIDEO_TOOLKITS,...SPREADSHEET_TOOLKITS,...FILE_TOOLKITS,...CALLING_TOOLKITS,...MESSAGING_TOOLKITS,...COACHING_TOOLKITS,...PROSPECTING_TOOLKITS,...QUALITY_TOOLKITS,...LEGAL_TOOLKITS,...PAYMENT_TOOLKITS,...ROADMAP_TOOLKITS])
// These are documented read-only operations, not inferred from the action's spelling. An explicit false provider hint still wins.
// https://docs.composio.dev/toolkits/{gmail,outlook,googlecontacts,zoho_mail,front}
const documentedMailReads = new Set([
  // Gmail
  'GMAIL_FETCH_EMAILS','GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID','GMAIL_FETCH_MESSAGE_BY_THREAD_ID','GMAIL_GET_MESSAGE',
  'GMAIL_GET_ATTACHMENT','GMAIL_GET_AUTO_FORWARDING','GMAIL_GET_CONTACTS','GMAIL_GET_DRAFT','GMAIL_GET_FILTER','GMAIL_GET_LABEL',
  'GMAIL_GET_LANGUAGE_SETTINGS','GMAIL_GET_PEOPLE','GMAIL_GET_PROFILE','GMAIL_GET_VACATION_SETTINGS','GMAIL_LIST_DRAFTS',
  'GMAIL_LIST_FILTERS','GMAIL_LIST_FORWARDING_ADDRESSES','GMAIL_LIST_HISTORY','GMAIL_LIST_LABELS','GMAIL_LIST_MESSAGES',
  'GMAIL_LIST_SEND_AS','GMAIL_LIST_THREADS','GMAIL_SEARCH_PEOPLE','GMAIL_SETTINGS_GET_IMAP','GMAIL_SETTINGS_GET_POP','GMAIL_SETTINGS_SEND_AS_GET','GMAIL_WHO_AM_I',
  // Microsoft Outlook
  'OUTLOOK_QUERY_EMAILS','OUTLOOK_SEARCH_MESSAGES','OUTLOOK_GET_MESSAGE','OUTLOOK_GET_PROFILE','OUTLOOK_GET_MAILBOX_SETTINGS',
  'OUTLOOK_GET_MAIL_DELTA','OUTLOOK_GET_MAIL_FOLDER','OUTLOOK_GET_MAIL_FOLDER_MESSAGE','OUTLOOK_GET_CHILD_FOLDER_MESSAGE',
  'OUTLOOK_GET_DRAFTS_MAIL_FOLDER','OUTLOOK_GET_CHILD_MAIL_FOLDER','OUTLOOK_GET_CHILD_FOLDER_MESSAGE_CONTENT','OUTLOOK_GET_ME_MESSAGE_MIME_CONTENT',
  'OUTLOOK_GET_NESTED_FOLDER_MESSAGE_ATTACHMENT','OUTLOOK_GET_USER_MESSAGES_ATTACHMENTS','OUTLOOK_LIST_MAIL_FOLDER_MESSAGES',
  'OUTLOOK_LIST_SENT_ITEMS_MESSAGES','OUTLOOK_LIST_CHILD_FOLDER_MESSAGES','OUTLOOK_LIST_CHILD_MAIL_FOLDERS','OUTLOOK_LIST_EMAIL_RULES',
  'OUTLOOK_GET_MAIL_FOLDER_MESSAGE_RULE','OUTLOOK_GET_MASTER_CATEGORIES','OUTLOOK_GET_MASTER_CATEGORY','OUTLOOK_SEARCH_PEOPLE',
  'OUTLOOK_LIST_CONTACTS','OUTLOOK_LIST_USER_CONTACTS','OUTLOOK_GET_CONTACT_FOLDERS','OUTLOOK_GET_CONTACT_FROM_FOLDER','OUTLOOK_GET_ME_CONTACTS',
  // Google Contacts
  'GOOGLECONTACTS_BATCH_GET_CONTACT_GROUPS','GOOGLECONTACTS_GET_BATCH_PEOPLE','GOOGLECONTACTS_GET_CONTACT_GROUP','GOOGLECONTACTS_GET_PERSON',
  'GOOGLECONTACTS_LIST_CONNECTIONS','GOOGLECONTACTS_LIST_CONTACT_GROUPS','GOOGLECONTACTS_LIST_DIRECTORY_PEOPLE','GOOGLECONTACTS_LIST_OTHER_CONTACTS',
  'GOOGLECONTACTS_SEARCH_CONTACTS','GOOGLECONTACTS_SEARCH_DIRECTORY_PEOPLE','GOOGLECONTACTS_SEARCH_OTHER_CONTACTS','GOOGLECONTACTS_WHO_AM_I',
  // Zoho Mail
  'ZOHO_MAIL_ACCOUNTS_GET_SIGNATURES','ZOHO_MAIL_ACCOUNTS_LIST_ACCOUNTS','ZOHO_MAIL_FOLDERS_GET_FOLDER','ZOHO_MAIL_FOLDERS_LIST_FOLDERS',
  'ZOHO_MAIL_GROUPS_GET_GROUP','ZOHO_MAIL_GROUPS_LIST_MODERATED_MESSAGES','ZOHO_MAIL_GROUPS_LIST_MODERATION_EMAILS',
  'ZOHO_MAIL_LABELS_LIST_LABELS','ZOHO_MAIL_LIST_BOOKMARKS','ZOHO_MAIL_LIST_ORGANIZATION_ACCOUNTS','ZOHO_MAIL_LIST_ORGANIZATION_DOMAINS',
  'ZOHO_MAIL_MESSAGES_DOWNLOAD_ATTACHMENT','ZOHO_MAIL_MESSAGES_GET_ATTACHMENT_INFO','ZOHO_MAIL_MESSAGES_GET_MESSAGE_CONTENT',
  'ZOHO_MAIL_MESSAGES_GET_MESSAGE_HEADERS','ZOHO_MAIL_MESSAGES_GET_MESSAGE_METADATA','ZOHO_MAIL_MESSAGES_LIST_EMAILS',
  'ZOHO_MAIL_ORGANIZATION_GET_USER_STORAGE_DETAILS','ZOHO_MAIL_SEARCH_MESSAGES','ZOHO_MAIL_TASKS_LIST_PERSONAL_TASKS',
  // Front
  'FRONT_DOWNLOAD_ATTACHMENT','FRONT_GET_ACCOUNT','FRONT_GET_CHANNEL','FRONT_GET_COMMENT','FRONT_GET_CONTACT','FRONT_GET_CONVERSATION',
  'FRONT_GET_INBOX','FRONT_GET_MESSAGE','FRONT_GET_MESSAGE_SEEN_STATUS','FRONT_GET_MESSAGE_TEMPLATE','FRONT_GET_TAG','FRONT_GET_TEAMMATE',
  'FRONT_LIST_CHANNELS','FRONT_LIST_CONTACTS','FRONT_LIST_CONTACT_LISTS','FRONT_LIST_CONTACTS_IN_CONTACT_LIST','FRONT_LIST_CONTACT_NOTES',
  'FRONT_LIST_CONVERSATIONS','FRONT_LIST_CONVERSATION_COMMENTS','FRONT_LIST_CONVERSATION_DRAFTS','FRONT_LIST_CONVERSATION_EVENTS',
  'FRONT_LIST_CONVERSATION_FOLLOWERS','FRONT_LIST_CONVERSATION_INBOXES','FRONT_LIST_CONVERSATION_MESSAGES','FRONT_LIST_INBOXES',
  'FRONT_LIST_MESSAGE_TEMPLATES','FRONT_LIST_RELATED_CONVERSATIONS','FRONT_LIST_TAGS','FRONT_LIST_TEAMMATES','FRONT_SEARCH_CONVERSATIONS',
])
// Verified read-only actions from the six provider inventories; an explicit negative hint remains authoritative.
// Sources: https://docs.composio.dev/toolkits/{googlecalendar,calendly,cal,microsoft_bookings,savvycal,acuity_scheduling}
const documentedCalendarReads = new Set([
  // Google Calendar
  'GOOGLECALENDAR_CALENDAR_LIST_GET','GOOGLECALENDAR_COLORS_GET','GOOGLECALENDAR_EVENTS_GET','GOOGLECALENDAR_EVENTS_INSTANCES',
  'GOOGLECALENDAR_EVENTS_LIST','GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS','GOOGLECALENDAR_FIND_EVENT','GOOGLECALENDAR_FIND_FREE_SLOTS',
  'GOOGLECALENDAR_FREE_BUSY_QUERY','GOOGLECALENDAR_GET_CALENDAR','GOOGLECALENDAR_GET_CALENDAR_PROFILE','GOOGLECALENDAR_GET_CURRENT_DATE_TIME',
  'GOOGLECALENDAR_GET_CURRENT_USER','GOOGLECALENDAR_LIST_BUILDINGS','GOOGLECALENDAR_LIST_CALENDARS','GOOGLECALENDAR_LIST_CALENDAR_RESOURCES',
  'GOOGLECALENDAR_LIST_SETTINGS','GOOGLECALENDAR_SETTINGS_GET','GOOGLECALENDAR_SETTINGS_LIST','GOOGLECALENDAR_ACL_GET','GOOGLECALENDAR_ACL_LIST',
  // Calendly
  'CALENDLY_GET_CURRENT_USER','CALENDLY_GET_EVENT','CALENDLY_GET_EVENT_INVITEE','CALENDLY_GET_EVENT_TYPE','CALENDLY_GET_EVENT_TYPE_AVAILABILITY',
  'CALENDLY_GET_GROUP','CALENDLY_GET_GROUP_RELATIONSHIP','CALENDLY_GET_INVITEE_NO_SHOW','CALENDLY_GET_ORGANIZATION',
  'CALENDLY_GET_ORGANIZATION_INVITATION','CALENDLY_GET_ORGANIZATION_MEMBERSHIP','CALENDLY_GET_ROUTING_FORM','CALENDLY_GET_ROUTING_FORM_SUBMISSION',
  'CALENDLY_GET_USER','CALENDLY_GET_USER_AVAILABILITY_SCHEDULE','CALENDLY_GET_WEBHOOK_SUBSCRIPTION','CALENDLY_LIST_ACTIVITY_LOG_ENTRIES',
  'CALENDLY_LIST_EVENTS','CALENDLY_LIST_EVENT_INVITEES','CALENDLY_LIST_EVENT_TYPES','CALENDLY_LIST_EVENT_TYPE_AVAILABLE_TIMES',
  'CALENDLY_LIST_EVENT_TYPE_MEMBERSHIPS','CALENDLY_LIST_GROUPS','CALENDLY_LIST_GROUP_RELATIONSHIPS','CALENDLY_LIST_ORGANIZATION_INVITATIONS',
  'CALENDLY_LIST_ORGANIZATION_MEMBERSHIPS','CALENDLY_LIST_ROUTING_FORMS','CALENDLY_LIST_ROUTING_FORM_SUBMISSIONS','CALENDLY_LIST_SCHEDULED_EVENTS',
  'CALENDLY_LIST_USER_AVAILABILITY_SCHEDULES','CALENDLY_LIST_USER_BUSY_TIMES','CALENDLY_LIST_USER_LOCATIONS','CALENDLY_LIST_USER_S_EVENT_TYPES','CALENDLY_WHO_AM_I',
  // Cal.com
  'CAL_CHECK_CALENDAR_VERSION2','CAL_CHECK_GCAL_SYNCHRONIZATION_STATUS','CAL_FETCH_ALL_BOOKINGS','CAL_FETCH_EVENT_TYPE_DETAILS',
  'CAL_FETCH_SCHEDULE_BY_ID','CAL_FETCH_USER_SCHEDULE_BY_ORG_ID','CAL_GET_ALL_TIMEZONES','CAL_GET_AVAILABLE_SLOTS_INFO',
  'CAL_GET_BOOKING_REFERENCES','CAL_GET_BOOKING_REFERENCE_BY_ID','CAL_GET_DEFAULT_SCHEDULE_DETAILS','CAL_GET_DESTINATION_CALENDARS',
  'CAL_GET_EVENT_TYPE_BY_TEAM_ID','CAL_GET_ORGANIZATION_SCHEDULES','CAL_GET_ORGANIZATION_TEAMS_EVENT_TYPES','CAL_GET_ORGANIZATION_USER_SCHEDULES',
  'CAL_GET_SCHEDULE_FOR_USER_IN_TEAM','CAL_GET_SELECTED_CALENDAR_BY_ID','CAL_GET_TEAMS_LIST','CAL_GET_TEAM_BOOKINGS',
  'CAL_GET_TEAM_INFORMATION_BY_TEAM_ID','CAL_GET_TEAM_SCHEDULES','CAL_LIST_ATTENDEES','CAL_LIST_BOOKING_REFERENCES','CAL_LIST_EVENT_TYPES',
  'CAL_LIST_TEAM_EVENT_TYPES_BY_ORG_AND_TEAM_ID','CAL_RETRIEVE_BOOKING_DETAILS_BY_UID','CAL_RETRIEVE_CALENDAR_BUSY_TIMES',
  'CAL_RETRIEVE_CALENDAR_LIST','CAL_RETRIEVE_EVENT_TYPE_BY_ID','CAL_RETRIEVE_MY_INFORMATION','CAL_RETRIEVE_SCHEDULES_LIST','CAL_RETRIEVE_TEAM_EVENT_TYPES',
  // Microsoft Bookings
  'MICROSOFT_BOOKINGS_GET_APPOINTMENT','MICROSOFT_BOOKINGS_GET_BOOKING_BUSINESS','MICROSOFT_BOOKINGS_GET_CURRENCY',
  'MICROSOFT_BOOKINGS_GET_CUSTOMER','MICROSOFT_BOOKINGS_GET_CUSTOM_QUESTION','MICROSOFT_BOOKINGS_GET_SERVICE','MICROSOFT_BOOKINGS_GET_STAFF_MEMBER',
  'MICROSOFT_BOOKINGS_LIST_APPOINTMENTS','MICROSOFT_BOOKINGS_LIST_BOOKING_BUSINESSES','MICROSOFT_BOOKINGS_LIST_CURRENCIES',
  'MICROSOFT_BOOKINGS_LIST_CUSTOMERS','MICROSOFT_BOOKINGS_LIST_CUSTOM_QUESTIONS','MICROSOFT_BOOKINGS_LIST_SERVICES','MICROSOFT_BOOKINGS_LIST_STAFF_MEMBERS',
  // SavvyCal
  'SAVVYCAL_GET_CURRENT_USER','SAVVYCAL_GET_EVENT','SAVVYCAL_GET_SCHEDULING_LINK','SAVVYCAL_GET_TIME_ZONE','SAVVYCAL_GET_WEBHOOK',
  'SAVVYCAL_LIST_AVAILABLE_TIME_SLOTS','SAVVYCAL_LIST_EVENTS','SAVVYCAL_LIST_SCHEDULING_LINKS','SAVVYCAL_LIST_TIME_ZONES',
  'SAVVYCAL_LIST_WEBHOOKS','SAVVYCAL_LIST_WORKFLOWS','SAVVYCAL_LIST_WORKFLOW_RULES',
  // Acuity Scheduling
  'ACUITY_SCHEDULING_CHECK_AVAILABILITY','ACUITY_SCHEDULING_CHECK_CERTIFICATE','ACUITY_SCHEDULING_GET_APPOINTMENT',
  'ACUITY_SCHEDULING_GET_BLOCK','ACUITY_SCHEDULING_GET_CURRENT_ACCOUNT','ACUITY_SCHEDULING_GET_ORDER','ACUITY_SCHEDULING_GET_SERVICE_METADATA',
  'ACUITY_SCHEDULING_LIST_APPOINTMENTS','ACUITY_SCHEDULING_LIST_APPOINTMENT_ADDONS','ACUITY_SCHEDULING_LIST_APPOINTMENT_LABELS',
  'ACUITY_SCHEDULING_LIST_APPOINTMENT_PAYMENTS','ACUITY_SCHEDULING_LIST_APPOINTMENT_TYPES','ACUITY_SCHEDULING_LIST_AVAILABLE_CLASSES',
  'ACUITY_SCHEDULING_LIST_AVAILABLE_DATES','ACUITY_SCHEDULING_LIST_AVAILABLE_TIMES','ACUITY_SCHEDULING_LIST_BLOCKS',
  'ACUITY_SCHEDULING_LIST_CALENDARS','ACUITY_SCHEDULING_LIST_CERTIFICATES','ACUITY_SCHEDULING_LIST_INTAKE_FORMS',
  'ACUITY_SCHEDULING_LIST_ORDERS','ACUITY_SCHEDULING_LIST_PRODUCTS','ACUITY_SCHEDULING_LIST_WEBHOOKS','ACUITY_SCHEDULING_SEARCH_CLIENTS',
])
// Clearing a calendar is destructive even though the name doesn't contain DELETE; OAuth/verification is not a scheduling action.
const blockedCalendarTools = new Set([
  'GOOGLECALENDAR_CLEAR_CALENDAR','CAL_FORCE_REFRESH_USER_OAUTH_CLIENT','CAL_HANDLE_CONFERENCING_OAUTH_CALLBACK_FOR_APP',
  'CAL_GET_CONFERENCE_OAUTH_AUTHORIZATION_URL','CAL_GET_GOOGLE_CALENDAR_OAUTH_AUTHENTICATION_URL','CAL_REQUEST_EMAIL_VERIFICATION_CODE',
])
// Verified meeting/collaboration reads, classified independently of optional provider annotation.
// https://docs.composio.dev/toolkits/{googlemeet,zoom,webex}
const documentedVideoReads = new Set([
  'GOOGLEMEET_GET_MEET','GOOGLEMEET_GET_CONFERENCE_RECORD_BY_NAME','GOOGLEMEET_GET_MEMBER',
  'GOOGLEMEET_GET_PARTICIPANT','GOOGLEMEET_GET_PARTICIPANT_SESSION','GOOGLEMEET_GET_RECORDING',
  'GOOGLEMEET_GET_RECORDINGS_BY_CONFERENCE_RECORD_ID','GOOGLEMEET_GET_SMART_NOTE','GOOGLEMEET_GET_TRANSCRIPT',
  'GOOGLEMEET_GET_TRANSCRIPTS_BY_CONFERENCE_RECORD_ID','GOOGLEMEET_GET_TRANSCRIPT_ENTRY',
  'GOOGLEMEET_LIST_CONFERENCE_RECORDS','GOOGLEMEET_LIST_MEMBERS','GOOGLEMEET_LIST_PARTICIPANTS',
  'GOOGLEMEET_LIST_PARTICIPANT_SESSIONS','GOOGLEMEET_LIST_RECORDINGS','GOOGLEMEET_LIST_SMART_NOTES','GOOGLEMEET_LIST_TRANSCRIPT_ENTRIES',
  'ZOOM_GET_A_MEETING','ZOOM_GET_A_MEETING_SUMMARY','ZOOM_GET_A_WEBINAR','ZOOM_GET_MEETING_RECORDINGS',
  'ZOOM_GET_MEETING_TRANSCRIPT','ZOOM_GET_PAST_MEETING_PARTICIPANTS','ZOOM_GET_USER','ZOOM_LIST_MEETINGS',
  'ZOOM_LIST_MEETING_NOTES','ZOOM_LIST_MEETING_REGISTRANTS','ZOOM_LIST_PAST_MEETING_INSTANCES',
  'ZOOM_LIST_ALL_RECORDINGS','ZOOM_LIST_RECORDING_REGISTRANTS','ZOOM_LIST_WEBINARS','ZOOM_LIST_WEBINAR_PARTICIPANTS',
  'ZOOM_LIST_WEBINAR_REGISTRANTS','WEBEX_GET_TEAM_DETAILS','WEBEX_LIST_TEAMS','WEBEX_MESSAGING_GET_MEMBERSHIP_DETAILS',
  'WEBEX_MESSAGING_GET_MESSAGE_DETAILS','WEBEX_MESSAGING_GET_TEAM_MEMBERSHIP_DETAILS','WEBEX_MESSAGING_LIST_MEMBERSHIPS',
  'WEBEX_MESSAGING_LIST_MESSAGES','WEBEX_MESSAGING_LIST_ROOMS','WEBEX_MESSAGING_LIST_TEAM_MEMBERSHIPS',
  'WEBEX_PEOPLE_GET_PERSON','WEBEX_PEOPLE_LIST_PEOPLE','WEBEX_ROOMS_GET_ROOM_DETAILS',
])
// Existing video toolkit actions retained only where relevant and reviewable. No secret, recording,
// membership escalation, room-sharing, live-meeting control or invented Webex meeting API.
const documentedVideoWrites = new Set([
  'GOOGLEMEET_CREATE_MEET','GOOGLEMEET_UPDATE_SPACE','ZOOM_CREATE_A_MEETING','ZOOM_UPDATE_A_MEETING',
  'ZOOM_ADD_A_MEETING_REGISTRANT','ZOOM_ADD_A_WEBINAR_REGISTRANT',
  'WEBEX_MESSAGING_CREATE_MESSAGE','WEBEX_MESSAGING_CREATE_ROOM','WEBEX_UPDATE_ROOM','WEBEX_CREATE_TEAM','WEBEX_UPDATE_TEAM',
])
// Official Gmail inventory: 61 nondeprecated tools (https://docs.composio.dev/toolkits/gmail).
// Keep draft/label/ordinary mail workflows; credential, mailbox routing and permanent removal are not safe generic actions.
const documentedGmailWrites=new Set([
 'GMAIL_ADD_LABEL_TO_EMAIL','GMAIL_CREATE_EMAIL_DRAFT','GMAIL_CREATE_FILTER','GMAIL_CREATE_LABEL',
 'GMAIL_FORWARD_MESSAGE','GMAIL_MODIFY_THREAD_LABELS','GMAIL_MOVE_THREAD_TO_TRASH','GMAIL_MOVE_TO_TRASH',
 'GMAIL_PATCH_LABEL','GMAIL_REPLY_TO_THREAD','GMAIL_SEND_EMAIL','GMAIL_UNTRASH_MESSAGE','GMAIL_UNTRASH_THREAD',
 'GMAIL_UPDATE_CONTACT','GMAIL_UPDATE_DRAFT','GMAIL_UPDATE_LABEL','GMAIL_UPDATE_LANGUAGE_SETTINGS','GMAIL_UPDATE_VACATION_SETTINGS',
])
import {removalAdmitted,removalContract} from './removalContracts'
export function gmailInputErrors(tool:string,args:unknown):string[]{
 const errors:string[]=[]
 if(!args||typeof args!=='object'||Array.isArray(args))return ['Use structured Gmail fields.']
 const a=args as Record<string,unknown>
 for(const [k,v] of Object.entries(a)){
   if(k.replace(/_/g,'').toLowerCase()==='userid'&&v!=='me')errors.push('Use me for the authenticated Gmail mailbox.')
   if(/^(attachment|raw|rawmessage)$/i.test(k)&&v!==undefined&&v!==null)errors.push('Binary attachments/raw MIME are not supported by this path.')
 }
 if(tool==='GMAIL_CREATE_FILTER'){
   const action=a.action as Record<string,unknown>|undefined
   const criteria=a.criteria as Record<string,unknown>|undefined
   if(!criteria||typeof criteria!=='object'||!Object.values(criteria).some(v=>typeof v==='string'&&v.trim().length>0))errors.push('Specify exact criteria, not all incoming mail.')
   if(!action||typeof action!=='object'||Object.keys(action).some(k=>k!=='addLabelIds')||!Array.isArray(action.addLabelIds)||!action.addLabelIds.length||action.addLabelIds.some(x=>typeof x!=='string'||!/^Label_[0-9]+$/.test(x)))errors.push('Filters can add explicit user-created labels only; no automatic forwarding, removing labels, spam, or deletion.')
 }
 return errors
}
const verifiedBatchReads = new Set(['GOOGLECONTACTS_BATCH_GET_CONTACT_GROUPS', 'GOOGLECONTACTS_GET_BATCH_PEOPLE'])
const BATCH_READ = /^(READ_BATCH_|BATCH_READ_|READ_ASSOCIATIONS_BATCH)/
/** Only exact app-owned IDs can enter the connected catalogue; inventory never implies execution. */
export function providerToolId(slug:string,tool:string){
  return tool.startsWith(slug.toUpperCase()+'_')&&(/^[A-Z][A-Z0-9_]{1,199}$/.test(tool)||(slug==='_21risk'&&/^_21RISK_[A-Z0-9_]{1,191}$/.test(tool)))
}
// Provider credential management is outside Genius even when a provider labels it read-only.
// Exact token/key/secret atoms include plural and concatenated spellings from official catalogs.
const credentialAction = /(^|_)(PASSWORDS?|CREDENTIALS?|API_?KEYS?|TOKENS?|OAUTH|SECRETS?|ACCESS_?KEYS?|PRIVATE_?KEYS?|SIGNING_?KEYS?|ENCRYPTION_?KEYS?|AUTH_?KEYS?|KEY_?PAIRS?|API_?TOKENS?|ACCESS_?TOKENS?|REFRESH_?TOKENS?|PERSONAL_?ACCESS_?TOKENS?|CLIENT_?SECRETS?)(_|$)/
/** Credential fields must never be model arguments or returned provider data. Ordinary page/next-page/cursor tokens remain intact. */
export const protectedCredentialField = (key: string) => /^(?:passwords?|credentials?|secrets?|apikeys?|apitokens?|accesstokens?|refreshtokens?|personalaccesstokens?|oauthtokens?|authtokens?|idtokens?|bearertokens?|authorization|clientsecrets?|secretkeys?|privatekeys?|accesskeys?|signingkeys?|encryptionkeys?|authkeys?|keypairs?|paymentmethodtokens?)$/i.test(key.replace(/[_-]/g,''))
export function directTool(slug: string, tool: string) {
  if (!providerToolId(slug,tool)) return false
  if (blockedCalendarTools.has(tool)) return false
  if(ROADMAP_TOOLKITS.has(slug))return documentedRoadmapReads.has(tool)||documentedRoadmapWrites.has(tool)
  if(slug==='gmail')return tool!=='GMAIL_LIST_MESSAGES'&&(documentedMailReads.has(tool)||documentedGmailWrites.has(tool)||removalAdmitted(tool))
  if (credentialAction.test(tool.slice(slug.length+1)) || /(^|_)(PROXY|EXECUTE|SHELL|PASSTHROUGH|RAW_HTTP|CUSTOM_API|API_REQUEST|TRUNCATE|PURGE|DESTROY)(_|$)/.test(tool.slice(slug.length+1)))return false
  // a removal is admitted only through its reviewed contract (removalContracts.ts); the blocklist below still refuses every other one
  if (removalContract(tool)) return removalContract(tool)!.toolkit === slug && removalAdmitted(tool)
  if (VIDEO_TOOLKITS.has(slug)) return documentedVideoReads.has(tool) || documentedVideoWrites.has(tool)
  if (SPREADSHEET_TOOLKITS.has(slug)) return documentedSheetReads.has(tool)||documentedSheetWrites.has(tool)
  if (FILE_TOOLKITS.has(slug)) return documentedFileReads.has(tool)||documentedFileWrites.has(tool)
  if (CALLING_TOOLKITS.has(slug)) return documentedCallingReads.has(tool)||documentedCallingWrites.has(tool)
  if (MESSAGING_TOOLKITS.has(slug)) return documentedMessagingReads.has(tool)||documentedMessagingWrites.has(tool)
  if (COACHING_TOOLKITS.has(slug)) return documentedCoachingReads.has(tool)||documentedCoachingWrites.has(tool)
  if (PROSPECTING_TOOLKITS.has(slug)) return documentedProspectingReads.has(tool)||documentedProspectingWrites.has(tool)
  if (QUALITY_TOOLKITS.has(slug)) return documentedQualityReads.has(tool)||documentedQualityWrites.has(tool)
  if (LEGAL_TOOLKITS.has(slug)) return documentedLegalReads.has(tool)||documentedLegalWrites.has(tool)
  if (PAYMENT_TOOLKITS.has(slug)) return documentedPaymentReads.has(tool)||documentedPaymentWrites.has(tool)
  if (verifiedBatchReads.has(tool)) return true
  if (BATCH_READ.test(tool.slice(slug.length + 1)) && !/(DELETE|ARCHIVE|MERGE|REMOVE)/.test(tool)) return true
  return !/(^|_)(PROXY|BATCH|BULK|EXECUTE|SHELL|PASSTHROUGH|CUSTOM_API|RAW_HTTP|API_REQUEST|DELETE|MERGE|TRUNCATE|PURGE|REMOVE|DROP|REVOKE|ARCHIVE|DESTROY|SOQL|SQL|TOKEN|SECRET|CREDENTIALS|PASSWORD|API_KEY)(_|$)/.test(
    tool.slice(slug.length + 1),
  )
}
const vetted = new Set([
  'SALESFORCE_SEARCH_LEADS',
  'SALESFORCE_GET_OPPORTUNITY',
  'HUBSPOT_SEARCH_CONTACTS_BY_CRITERIA',
  'HUBSPOT_GET_DEAL',
  'GMAIL_FETCH_EMAILS',
  'GMAIL_GET_MESSAGE',
  'SLACK_LIST_CHANNELS',
])
export function safeRead(slug: string, name: string, hint?: boolean) {
  if (!directTool(slug, name) || hint === false) return false
  if (vetted.has(name) || documentedMailReads.has(name) || documentedCalendarReads.has(name) || documentedVideoReads.has(name)||documentedSheetReads.has(name)||documentedFileReads.has(name)||documentedCallingReads.has(name)||documentedMessagingReads.has(name)||documentedCoachingReads.has(name)||documentedProspectingReads.has(name)||documentedQualityReads.has(name)||documentedLegalReads.has(name)||documentedPaymentReads.has(name)||documentedRoadmapReads.has(name)) return true
  if (VIDEO_TOOLKITS.has(slug)||SPREADSHEET_TOOLKITS.has(slug)||FILE_TOOLKITS.has(slug)||CALLING_TOOLKITS.has(slug)||MESSAGING_TOOLKITS.has(slug)||COACHING_TOOLKITS.has(slug)||PROSPECTING_TOOLKITS.has(slug)||QUALITY_TOOLKITS.has(slug)||LEGAL_TOOLKITS.has(slug)||PAYMENT_TOOLKITS.has(slug)||ROADMAP_TOOLKITS.has(slug)) return false
  const op = name.slice(slug.length + 1)
  return (
    hint === true &&
    /^(LIST|GET|FIND|FETCH|SEARCH|DESCRIBE|LOOKUP|READ|RETRIEVE|WHO|COUNT|BATCH_READ)_/.test(op) &&
    // POST is left out of this list: in names like GET_BLOG_POST it is a noun, and the provider already marks the tool read-only
    !/(^|_)(SEND|SET|CREATE|CHANGE|WRITE|MARK|UPDATE|INVITE|UPSERT)(_|$)/.test(op)
  )
}
export function checkArguments(args: unknown) {
  const inspect = (o: unknown, depth = 0): boolean =>
    depth > 12 ||
    (!!o &&
      typeof o === 'object' &&
      Object.entries(o).some(
        ([k, v]) =>
          protectedCredentialField(k) || /^(connectedaccount(ids?)?|authconfig(id)?|composiouserid|sessionid|proto|constructor|prototype)$/i.test(
            k.replace(/[_-]/g, ''),
          ) || inspect(v, depth + 1),
      ))
  if (!args || typeof args !== 'object' || Array.isArray(args) || inspect(args) || JSON.stringify(args).length > 64000)
    throw new ApiError(
      422,
      'invalid_arguments',
      'Use only the connected app’s tool fields. Credentials and account overrides are refused.',
    )
}
export function relevance(tool: string, message: string, description = '') {
  return toolRelevance({name:tool,description},prepareToolQuery(message))
}

/** a short, plain reason for a failed app call: what the person can do about it, never the raw provider text */
export function explainFailure(text: string): string {
  const t = text.toLowerCase()
  if (/scope|permission|forbidden|403|not allowed|not authorized to|insufficient/.test(t))
    return 'this connection does not have the permission for that. Reconnect the app and allow the extra access, or ask for something else'
  if (/email.{0,80}(invalid|not valid|isvalid)|invalid.{0,40}email/.test(t))
    return 'the app rejected an email address as invalid. Check its spelling and domain (addresses ending in .example or .test are refused)'
  if (/401|unauthori[sz]ed|expired|invalid.?token|revoked|reauth/.test(t)) return 'the connection has expired. Reconnect the app in Integrations'
  if (/404|not found|does not exist/.test(t)) return 'that record was not found'
  if (/429|rate.?limit|too many requests/.test(t)) return 'the app is limiting requests right now. Try again in a minute'
  if (/required|missing|invalid|validation|400|422/.test(t)) return 'the app rejected the details. Some fields are missing or in the wrong format'
  return 'the app could not do that right now'
}
