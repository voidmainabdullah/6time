# Recurring sales rule pilot

This release adds a bounded, server-side HubSpot-deal polling flow, not a general-purpose autonomous integration engine. It is disabled unless the operator configures SALES_RULE_WORKSPACES to exact workspace IDs. A signed per-rule approval is always required; external effects additionally require SALES_RULE_EXTERNAL_WRITES=1 and externalWrites=true in the approved immutable definition. Never set these in production before provider and staging verification.

Apply migrations 1070 and 1080 before deploying code. The existing authenticated CRON_SECRET-protected queue-drain endpoint is the scheduling entry point; invoke it regularly. Both migrations use server-only RPCs. The 1070 migration fixes the existing schedule event-loss window by making enqueue and cursor advancement atomic. No changes to real provider accounts were made during development.

The Workflows screen has an opt-in status panel with pause/revoke; a paused or revoked rule requires new signed approval to resume. A previously submitted provider call may still complete. Unknown or accepted receipts are not retried automatically and are not treated as verified dependencies. Provider read-after-write verification and manual reconciliation tools are not yet implemented.

## Configuration
Use a structured CRM capability crm.salesActivate (args: {definition: ...}) or the explicit Genius chat syntax sales rule: { ... }. For a read-only preview use simulate sales rule: { ... }. The strict schema lives in src/genius/salesRule/definition.ts. Exact connected provider tool names and schemas must first be obtained from the connected account. Do not guess paths, tool names, contact eligibility, or recipient. The runtime validates the connected account, known tool class, expiry, pagination and time bounds, and requires a signed preview. Natural-language requests for a recurring HubSpot deal workflow are intercepted for clarification rather than executing unrelated one-time writes. Automated natural-language-to-complete-binding generation is not implemented.

The source must provide stable IDs, created times, pipeline, amount, currency, eligible contacts and owner. For pagination define a nextCursorPath and a $cursor argument. $fromMs and $toMs must be present in source arguments; $dealId, $ownerId, $contactId, $amount, $currency, $dueDate are supported whole-value action placeholders. Use only vetted tool-specific fields. The preview reads a bounded synthetic/staging account sample; no write is made. A null nextCursorPath signifies an independently verified unpaginated result. Tool schemas and source mappings must be verified against a real staging portal before activation.

## Remaining release gates
- Process verified sandbox HubSpot/Slack/Gmail results, including pagination and account switching; exercise idempotency with provider-specific reconciliation.
- Verify external action outcome and dependencies (accepted is not verified); do not assume a provider returned a durable effect.
- General-purpose CRM workflow triggers still use the existing browser engine; this pilot does not migrate those workflows.
- Test new user signup, session persistence, separate tenants and approvals in staging before sharing real user links.
- Reports currently count stored effect receipts, not every excluded or waiting deal. Missed report slot recovery and correction UI remain future work.
