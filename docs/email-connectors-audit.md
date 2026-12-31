# Genius email/contact provider audit

This change is limited to Gmail, Microsoft Outlook, Google Contacts, Zoho Mail and Front, in that order. Provider discovery and action shapes are dynamic; Zedue does not claim that every upstream tool, account or scope is usable. Test tools makes discovery visible without executing any action. Existing role policy remains: workspace records.read for reads, schema.manage for external writes, an authenticated private linked account, explicit user instruction, signed exact-input approval, and one-use receipt before dispatch. Explicitly destructive, bulk mutation, arbitrary proxy and credential operations remain blocked. No provider was authorized or contacted during test execution.

## Provider-by-provider

| Toolkit | Verified documented capabilities covered by the code path | Setup and limitations |
| --- | --- | --- |
| [Gmail](https://docs.composio.dev/toolkits/gmail) | Search/fetch messages and threads; read drafts, labels and settings; permitted draft, reply, forward, send and label mutations require approval. | OAuth scopes distinguish metadata-only access from full content. Attachments require an explicit session upload/storage-key bridge; the current text-tool discovery does not establish file transfer support. No permanent or batch deletes. |
| [Microsoft Outlook](https://docs.composio.dev/toolkits/outlook) | Query/search/read messages and folders, list sent items, prepare a draft/reply/send using actual tool schema. | Microsoft Graph consent/tenant policy and mail scopes must allow the selected operation. A successful send can return acceptance without a message or conversation ID; Zedue does not claim final delivery. |
| [Google Contacts](https://docs.composio.dev/toolkits/googlecontacts) | Search/list/read people and groups, including the two documented read-only batch retrieval names. Ordinary contact create/update tools remain approval-gated. | People API and custom Google OAuth configuration required. It is a contact manager, not a mailbox or sending provider. Batch mutation/deletion remains blocked. |
| [Zoho Mail](https://docs.composio.dev/toolkits/zoho_mail) | List accounts/folders/messages, search and read headers/content/metadata, prepare draft/reply/send through actual tool schemas. | Account region/domain extension and case-sensitive Zoho Mail scopes must be configured. Attachments and administrative features need provider-specific access and transfer support. |
| [Front](https://docs.composio.dev/toolkits/front) | Find inboxes and conversations, read messages/drafts/contact details, prepare draft/reply/send actions. | Custom OAuth/API-key connection and the appropriate shared-inbox permissions are required. Do not infer delivery or unrestricted access to shared inboxes. |

## What changed

- Exact, documented read classifications cover common mail and contact operations even when the provider omitted a read-only hint. An explicitly contradictory provider hint is not overridden. This includes Outlook Query Emails, the Zoho nested operation names, and safe Google Contacts batch retrieval.
- Model-facing schema expands bounded local JSON references; nested required fields, types, allowed values and common length/item/number constraints are checked again against the original tool schema before proposals/dispatch. Local validation is a bounded subset and does not evaluate arbitrary provider regex patterns. Provider remains the authority for account-specific semantics and unsupported schema restrictions.
- Provider tool name, account, schema, available version and read/write classification are fingerprinted into signed action preview; the provider catalog is refreshed before approval and dispatch. A changed fingerprint requires a new approval. Provider versions are included only if the discovery result supplies them.
- Test tools distinguishes read tools, approval-required tools, manager-restricted tools, and schemas Genius cannot present. It does not execute or imply a provider accepts a particular argument or scope.
- Private account isolation, existing permission gates, single-use confirmation, idempotent receipts, Discuss Only and no automatic retry of an uncertain write remain in place.

## Verification boundary

The regression suite uses synthetic provider listings, inputs, private linked account IDs and responses. It exercises read/proposal/approved dispatch and safe failure handling for each toolkit without network access to real providers. Provider credentials, OAuth consent, real connected-account discovery, schema variants, read/write scopes, attachment bytes, delivery/inbox observations and native event triggers require authorized staging acceptance checks. Do not connect a production account or send test messages without the account owner's authorization.
