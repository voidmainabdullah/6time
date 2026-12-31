# Zedue – recurring sales runtime release candidate
Source: user-supplied SkieShare archive. Original untouched. No production deployment or provider writes.

| Before | After |
|---|---|
| Seven recurring-rule modules unreachable from runtime | All seven reached from real CRM/cron routes; orphan test updated only after wiring. |
| A model hint for intent splitting | Explicit structured sales rule and clarification route; simulation cannot send; recurring HubSpot intent is not converted to multiple one-time calls. |
| Independent revision and approval inserts | Atomic immutable revision, revocation of prior active grant and new runtime state under a lineage lock. |
| Limits checked separately from effect reservation | Transactional workspace, portal, digest, expiry, tool, per-run, per-day and idempotency reservation under grant + worker lease. |
| Scheduler advances before durable delivery | Schedule outbox enqueue and advancement in the same transaction. |
| No recurring source polling | Bounded, read-only HubSpot source binding with overlapping windows, pagination budget, dedupe, persisted watermark, fenced lease and retry delay. |
| Missing pipeline could qualify; duplicate page items; stale status count | Missing pipeline waits, dedupe in a batch, latest-state tally, correct foreign-owner review, DST gap/fold handling. |
| No runnable owner allocation or execution path | Atomic decision and rotation; exact provider bindings with approval, reserved outbound receipt and no ambiguous auto-replay. Outbound disabled by default. |
| No recurring workflow visibility | Workflows status panel, pause/revoke, private persisted receipt-based daily digest. |
| No rollback path for new runtime | Additive migrations and rollback scripts preserve records, grants and effect history. |

## Release gates
- Keep SALES_RULE_WORKSPACES and SALES_RULE_EXTERNAL_WRITES disabled until a verified staging account passes source and effects tests.
- Runtime is a controlled pilot: natural-language-to-binding generation, provider read-after-write verification, ambiguous outcome reconciliation, webhook ingestion, recipient/owner live validation, complete catch-up/correction reporting and all general CRM workflow migration are not finished.
- Test real signup, isolation between two test tenants, persistence on reload, approval replay/denial, external failure handling and end-to-end latency before inviting users with real data. Use only synthetic data for first beta.
- This source archive is not a deployment. Apply 1070 and 1080 before using this code; do not enable outbound actions based solely on unit tests.

## Verification record
- 29 pure-logic/structured-definition tests passed on the final pure modules (Vitest 5.1.0).
- The real database migration, lease, grant-cap, and tenant-denial tests passed on the final migration with Vitest 5.1.2 and PGlite. The earlier scheduler/outbox and reachability suite passed.
- A direct PGlite check additionally exercised the fenced owner allocation and finish operation.
- TypeScript transpilation checks passed for the seven changed routing, runtime and UI entry-point files; full typecheck and full build need separate confirmation.
- No live app, external provider or real user data was used.
- Follow-up verification: existing 70-test approval, registry and conversation-routing suites had 68 passes and two startup timeouts under parallel load; isolated architecture rerun passed all 19 (the two previously timed-out checks included). Sales-specific capabilities now use the existing CRM namespace and are lazy-loaded. Structured rule requests explicitly use the full approval-aware fast-path handoff.
- Final fast-path and reachability rerun: 20/20 passed. With the earlier targeted suites and the successful architecture rerun, 129 distinct targeted regression tests passed across separate runs (not the entire repository suite).
- Focused TypeScript semantic diagnostics: 11 of 12 selected files had zero diagnostics after dependencies were installed, including the actual recurring-rule server, UI, registry, grants and data schema. The isolated route check did not load the generated router's declaration augmentation. The first whole-project typecheck started during dependency installation and reported missing dependency declarations and downstream errors. A clean whole-project typecheck/build with the locked dependency set remains required.
