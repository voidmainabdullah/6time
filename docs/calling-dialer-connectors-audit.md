# Calling and dialers connector checkpoint

The documented tool inventory and public provider API references were reviewed. No real outbound contact, authorization, recording, or deployment occurred.

| Provider | Documented read fixture | Documented approved write fixture | Boundary |
| --- | --- | --- | --- |
| [Aircall](https://docs.composio.dev/toolkits/aircall) | AIRCALL_LIST_CALLS | AIRCALL_START_OUTBOUND_CALL | Actual available user, existing assigned number ID and E.164 recipient required. Active eligible client matters. No recording state/transfer. |
| [Dialpad](https://docs.composio.dev/toolkits/dialpad) | DIALPAD_RETRIEVE_CALL_INFORMATION | DIALPAD_INITIATE_OUTBOUND_CALL_VIA_API | Existing calling user and eligible active device. Single-number text is additionally scoped; no bulk/group/campaign sends, media or live call control. |
| [RingCentral](https://docs.composio.dev/toolkits/ring_central) | RING_CENTRAL_RINGEX_GET_USER_CALL_LOG | RING_CENTRAL_RINGEX_CREATE_RING_OUT_CALL | RingOut rings the business leg first; actual status can be read via GET_RING_OUT_CALL_STATUS. Single SMS supported, not A2P campaigns, live control or RingCX admin. |
| [Zoom Phone](https://docs.composio.dev/toolkits/zoom_phone) | ZOOM_PHONE_GET_USER_S_CALL_HISTORY | ZOOM_PHONE_ADD_CLIENT_CODE_TO_CALL_HISTORY | Only an existing user call metadata annotation is enabled; no documented outbound call or ordinary SMS send tool found. Documented WhatsApp send is intentionally withheld pending exact session/recipient validation. |
| [CallRail](https://docs.composio.dev/toolkits/callrail) | CALLRAIL_LIST_CALLS | CALLRAIL_CREATE_OUTBOUND_CALL | Explicit verified caller ID, business leg and customer destination. Single text supported, not recording/download, tracking-number administration or campaigns. |

The same private account binding, dynamic schema validation, schema/version contract fingerprint and signed approval apply. Explicit false read hints remain authoritative. External call/SMS writes require one E.164 destination, explicitly selected valid caller/authorized user, and exact nonempty text (where applicable). The provider validates sender allocation, customer consent, device availability, plan, geography and deliverability. No automated retries or inferred connected/delivered status. Structured recording/voicemail link fields and organizer credentials are redacted; non-JSON responses are not guaranteed to have structured redaction. Documented operation names are represented in synthetic schema/response fixtures, not proof of actual provider calls.

Primary provider references: [Aircall Public API](https://developers.aircall.io/api-references/), [Dialpad call](https://developers.dialpad.com/reference/callinitiate), [Dialpad SMS](https://developers.dialpad.com/reference/smssend), [RingOut](https://developers.ringcentral.com/guide/voice/ringout), [Zoom Phone API](https://developers.zoom.us/docs/api/phone/), [CallRail API](https://apidocs.callrail.com/).
