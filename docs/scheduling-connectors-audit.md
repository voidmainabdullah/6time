# Genius calendar and scheduling connectors

Scope: Google Calendar, Calendly, Cal.com, Microsoft Bookings, SavvyCal and Acuity Scheduling. Existing private-account isolation, role permission policy, exact signed confirmation, idempotent provider receipts and no retry of uncertain writes are preserved. Test tools discovers allowed actions and marks readable, approval-required, role-restricted and unsupported-schema tools. It does not perform bookings or claim that a connection is ready to book a particular slot.

## Per-provider contract

The following documented tool names were used in synthetic end-to-end discovery, read and approved-write fixtures. Provider-specific input schemas are obtained dynamically from the connected account; the synthetic input shapes used in tests are not a claim that today's live provider schemas are identical.

| Provider and primary docs | Read fixture | Approved-write fixture | Prerequisites and limitations |
| --- | --- | --- | --- |
| [Google Calendar](https://docs.composio.dev/toolkits/googlecalendar) | GOOGLECALENDAR_FREE_BUSY_QUERY | GOOGLECALENDAR_CREATE_EVENT | OAuth calendar scopes. Read actual free/busy; a created event can overlap others, so acceptance is not proof of conflict-free scheduling. Calendar-clearing and batch mutations blocked. |
| [Calendly](https://docs.composio.dev/toolkits/calendly) | CALENDLY_LIST_EVENT_TYPE_AVAILABLE_TIMES | CALENDLY_POST_INVITEE | Selected event type and slot must exist. Scheduling links can be prepared but a created link is not a booking. OAuth/account plan and API permissions apply. |
| [Cal.com](https://docs.composio.dev/toolkits/cal) | CAL_GET_AVAILABLE_SLOTS_INFO | CAL_POST_NEW_BOOKING_REQUEST | OAuth/API key and correct event type. Use provider availability results, not guessed slots; credential/OAuth helpers are intentionally not calendar actions. |
| [Microsoft Bookings](https://docs.composio.dev/toolkits/microsoft_bookings) | MICROSOFT_BOOKINGS_LIST_APPOINTMENTS | MICROSOFT_BOOKINGS_CREATE_APPOINTMENT | Microsoft work/school account, Bookings-enabled business, delegated Graph scope and tenant consent as applicable. Read actual business, staff, service and existing appointment data; the documented toolkit has no standalone free-slot operation, so listing appointments does not guarantee availability. |
| [SavvyCal](https://docs.composio.dev/toolkits/savvycal) | SAVVYCAL_LIST_AVAILABLE_TIME_SLOTS | SAVVYCAL_BOOK_EVENT | Custom OAuth/API key, working scheduling link, actual available slot. |
| [Acuity Scheduling](https://docs.composio.dev/toolkits/acuity_scheduling) | ACUITY_SCHEDULING_CHECK_AVAILABILITY | ACUITY_SCHEDULING_CREATE_APPOINTMENT | Custom OAuth or Basic/provider credentials, permitted appointment type and calendar. Provider determines restrictions and current availability. |

## Defensive scheduling handling

- Exact documented read-only operations include availability queries that do not begin with ordinary GET/LIST verbs. An explicit false provider read hint remains authoritative.
- Model-facing schemas expand local references where safely representable; the original schema is validated before preview and dispatch. Invalid dates (including calendar rollover), invalid clock/offset values, local timestamps without explicit timezone context in recognized scheduling fields, and reversed date/time ranges are rejected. Microsoft Graph local date/time with a supplied Windows timezone name is supported; the provider validates exact Windows names, regional DST and appointment rules. Other provider-specific formats and constraints remain provider-validated.
- Provider tool name, identity/account, schema, read/write classification and reported version (if supplied) are fingerprinted in the signed preview. Fresh metadata is checked before dispatch; changed contracts require new approval. Existing schema.manage role policy remains unchanged and no automatic scheduling, resend or duplicate actions are added.
- A successful provider receipt is reported as accepted, not guaranteed delivery/attendance or availability. A scheduling link does not prove any booking. For uncertain transport results, the person is asked to check the provider before retrying.
- Permanent deletion, destructive calendar clearing, batch mutations, credential/OAuth helper tools and arbitrary proxy operations remain blocked. Discovery does not imply autonomous recurring scheduling.

## Verification boundary

All tests use synthetic private accounts, tool schemas, synthetic booking details and mock responses, without any provider OAuth flow or real booking. Actual account scopes, locale-specific scheduling parameters, provider schema variants, DST-edge cases, availability consistency and confirmed booking IDs require authorized staging verification. No deployment or real scheduling was performed.
