# Zedue Genius — Agentic workflow and usable approvals

## Release base

This upgrade starts from the exact `espresso-palm.zip` attached by the owner in Current Main, not the older `5time.zip` or the previously delivered Dashboard/Intent archive. The incoming archive already had requirements coverage and repair, natural app matching, Connect-return storage (migration 1110), reviewed removal contracts, and stronger build verification. We retained these systems. The interrupted conversation had no further completed source attachment; changes are made against the confirmed uploaded snapshot.

No live deployment, account authorization, actual email, provider mutation, charge, or production database changes were performed. All applicable execution checks below are local and use synthetic providers, scripted models, or embedded PostgreSQL.

## What changed

| Concern | Before | After |
|---|---|---|
| Composer access | Separate switches; no consistent landing/floating selector | Same Full Access / Read Only dropdown on all Genius composers. Full Access is the default proposal mode, not an administrative permission grant. Read Only prevents preparation and client approval/application, and the ordinary server turn remains read-only. Existing role checks and signed approvals remain. |
| Missing CRM email | One-off manual address or generic error; no grounded follow-up | Resolve the authorized, unambiguous record first. Ask for the missing address; on an answer, recheck the exact actor, workspace, thread, record, field, and versions. Prepare separate email and optional CRM-save reviews. |
| Email approvals | Raw provider tool/connection metadata was shown | Display-only projection shows To, Subject, Body and meaningful sender/recipient information where applicable. The signed underlying invocation/connection binding is retained unchanged. |
| Automation requests | Future trigger descriptions could match completion claims or route to a one-off integration tool | Explicit recurring/workflow definitions route to the planner. Actual completion language is separated from trigger descriptions; remove the magic-command footer and unsupported capability claims. Bounded repair preserves the original request. |
| Internal multi-object automation | Source/target dependencies and transition fields could be incomplete | Review exact source and target, mapping, transition, and permissions. Signed approval persists the internal workflow. |
| OAuth callback | Ref-only handoff could never fire if original chat was already open; older cards could resume the newest unrelated prompt | Stateful, scoped one-shot resumption only in the correct loaded conversation, with stable retry identity and exact card-owned request. If disconnected/read-only/busy/cancelled, no dispatch. Older cards without a bound task connect without automatic continuation. |
| Reliability tests | 10 outreach regressions failed because no test connection existed | Configure a synthetic native connection in the real embedded integration table; exercise actual native adapter over a tightly scoped fixture HTTP layer. Verify successful receipt, refusal, timeout, disconnected provider, stale connection, single dispatch and no false delivery. |
| Page usability | Loading flicker, confusing empty states, errors and several workflow/report/file/search problems | Shared first-load skeleton, differentiated errors/retry and empty states; safer initialization, calculation validation, workflow log filtering, query cancellation, file upload progress and paginated analytics. |

High-use page changes: Overview, Dashboards, Modules, Module Builder, Module detail, Tasks, Workflows, Reports, Search, Files, Analytics. Existing Zedue design tokens retained; no general recolor or unrelated navigation redesign.

### Example

User: “Send Abdullah in Candidates a welcome email.”

If an authorized unique record has no email, Genius identifies the record and asks for an address. User supplies the address. Genius prepares the concrete email review with actual To, Subject and Body and, where the exact blank editable CRM email field is available, a distinct optional review to save the address. Neither happens until its own approval. An ambiguous record, stale/expired clarification, changed field permissions or unavailable integration must not lead to an invented recipient or silent write.

User: “When Candidates Stage changes to Hired, create an Event Lead with their name, email and phone; also send a welcome email on candidate creation.”

The internal CRM transition is independently scoped and reviewable. Future external email is explicitly identified as not supported by this signed CRM workflow runner; Genius must not disguise an immediate send as a recurring automation. The existing separately configured integration automation engine is not a substitute for a durable, approved future-action runtime. The persisted internal workflow and transition rules were verified locally; its current event runner depends on the open app. Exactly-once cross-browser/server execution is not established.

## Migrations and rollout

This change does not add a migration. The incoming archive already contains 43 migration files, including `1100_genius_summary_cache.sql` and `1110_genius_connect_returns.sql` (and the latter's rollback). The release checks the 1110 migration and rollback against embedded PostgreSQL, not against a deployed Supabase project. Before deploying, reconcile the actual migration ledger and apply missing migrations in a staging environment through the project's established procedure. Durable summaries across reload require 1100; cross-reload Connect returns rely on 1110. Do not blindly replay migrations or push to a production-linked branch.

The incremental patch must be applied only to the exact incoming espresso-palm.zip source; the full archive is the safer option for an older checkout. Git history and credentials are not included. Retain your own environment configuration and existing Git history.

## Verification results

### Additional MCP write-access audit

The reported problem was not caused by all tools being read-only. The existing gateway had many eligible write descriptors, but a generic external-app instruction such as “create an item in Notion” could lose its write authority when the app name was stripped and the remaining request was evaluated using a CRM-specific vocabulary. This made the model's offered tool set read-only even in actionable connected-app turns. The fix uses the selected, server-resolved external provider to interpret the explicit user command, while retaining the ordinary permission, policy, account, schema, receipt and signed-approval checks. Reads can resolve prerequisites before a write review is prepared; a read answer is not mistaken for a completed mutation.

The dated public snapshot contains **166 installed toolkits, 23,567 documented IDs, 522 deprecated, 23,045 current**, including 226 expanded-only uncertain IDs. The incoming Current Main generator compared the CSV's `True` value to lowercase `true`, incorrectly including deprecated actions; this is corrected. Current policy counts:

- 7,417 read candidates
- 7,857 approval-based write candidates across 153 toolkits
- 7,771 policy-blocked candidates
- 13 toolkits have no currently reviewed write candidate. This is not a chat-intent bug: their provider-specific reviewed policy offers reads only. Unsupported or unsafe capabilities are not enabled just to inflate the count.
- All 166 toolkits passed representative exact @mention and natural full-brand-name routing and write-authority tests. Advice, explicit negation and Read Only remain nonmutating.
- A gateway-wide test uses synthetic connected accounts, pagination and compatible synthetic schemas for all 23,045 current IDs. It found every policy-eligible ID by exact tool search with the correct access classification and exact connected account. Read-only discovery did not offer writes. This exercises real discovery logic but not the provider's live schemas, OAuth scopes, actual AI tool selection or provider dispatch.
- The per-ID ranker did not recognize two leading-underscore 21RISK IDs and four trailing-underscore Trello IDs; exact parsing now recognizes these as whole identifiers, keeping negation filtering.

Sample policy counts (read / approved write / blocked): Gmail 25 / 18 / 18; HubSpot 165 / 117 / 73; Salesforce 298 / 175 / 83; Outlook 133 / 130 / 54; Google Calendar 19 / 21 / 7. These are **admission candidates**, not guaranteed successful live actions. No additional blanket delete or payment permission is granted.

On connected app detail pages, Test tools now shows separate read, approved-write, restricted, unsupported-schema and blocked counts, a searchable access filter and paginated results. The test action itself only checks inventory; it never sends or changes provider data.

Evidence: `docs/agentic-mcp-audit/per-tool-current-policy.csv`, `per-app-current-policy.json`, and `synthetic-discovery.json`. Reproduce the current inventory with `ZEDUE_WRITE_MCP_AUDIT=1 vitest run tests/genius-mcp-current-inventory.test.ts`, app name authority with `vitest run tests/genius-mcp-authority-catalog.test.ts`, and account-pinned inventory dispatch-free discovery with `ZEDUE_MCP_DISCOVERY_AUDIT=1 vitest run tests/genius-composio-manifest-audit.test.ts`. Full public-schema per-ID mock execution evidence shipped in the prior audit is historical; the bulk public schema snapshots were not included in the mobile source, so those historical dispatch counts are not relabeled as fresh execution results.

### Regression verification (focused final evidence)

- 302 passing, one expected skip in 15 combined focused files covering chat, recipient context, real synthetic MCP chat/approval gateway, full catalog intent and exact-ID checks, workflow planning and embedded database, OAuth return, mode/email cards and integration directory. The extra email-purpose parser regression was included.
- 51 passing in the final outreach reliability and recipient-helper rerun: all 35 real-PGlite/scripted-provider reliability scenarios and 16 recipient tests. The natural phrase “send Sana Malik a welcome email” was separately fixed to split the recipient name from the purpose; the broad run had exposed this regression.
- 29 passing in the final removal permission, Composio, and integration directory rerun. Inventory now marks removal/restore/purge actions restricted if their extra permission is absent, consistently with model discovery and execution.
- 235/235 targeted MCP tests on the write-access implementation (including 17 new text→registry→real gateway→signed approval→mock dispatch scenarios). These overlap with the preceding focused tests; do not add their totals.
- 4 passing and one opt-in historical schema audit skipped in the final catalog/policy/discovery run. Actual mock discovery: 166 toolkits, 23,045 current IDs, 7,417 read and 7,857 approved write candidates, 7,771 blocked, zero improperly exposed read-only writes, zero network/provider dispatches. This is a discovery check, not a live execution benchmark.
- 30/30 focused CRM page usability tests, 89/89 access and approval UI tests, 54/54 connect UI/routing tests, 12/12 Connect migration/token tests, 10/10 runner/migration static tests. These are overlapping targeted suites, not additional unique counts.
- The migration review bundle was refreshed for 1110; test parsing handles Windows CRLF, shell fixtures use LF, and the test lock directory is created before acquiring a runner lock. No migration SQL was modified.
- The schema-proposal prompt was deliberately versioned from 1.0.0 to 1.1.0 for the workflow mapping and truthful unsupported-action constraints. The snapshot was reviewed; only that prompt's version/hash changed. The existing offline no-unapproved-action baseline passed.
- Architecture bypass check: zero bypass paths, one pre-existing named local-draft-preview exception.

### Release gates

- Full project regression, first integrated run: 4,210 passed, 7 failed, 52 skipped; six affected files were corrected and rerun. The failures identified the workflow grouping/repair guards, plural message wording, intended prompt snapshot change, Windows line endings and test-runner lock setup.
- Full project regression after the MCP scope upgrade: 4,247 passed, 12 failed, 53 skipped (345 files). This run began before the two last corrections landed. The 12 failures were all in the three affected files: ten direct email outreach fixtures, one purpose/name parsing case, and one removal permission inventory case. The exact three affected files were then rerun together on the final source: **54/54 passed**, including all 12 formerly failing cases, without changing their assertions. A continuous, completely clean full-project rerun on the final frozen snapshot was not performed; the complete run and subsequent focused passes are reported separately.
- Final TypeScript typecheck: exit 0. Final client/server production build: exit 0, Whop bundle packed 397 files. The build printed pre-existing dynamic-import chunking warnings; no compilation failure.
- Live browser, Gemini quality/latency evaluations, individual live OAuth scope grants, and actual provider writes remain unverified. No production deployment was performed.

No new environment variable or migration is required by this upgrade. Existing server configuration must include the signing secret for approved writes; Composio API key, site URL, workspace role and actual connected account OAuth scopes still control authorization. A read-only provider grant cannot be turned into a write grant by changing the Genius UI.


## Final change inventory

- 115 changed files, including 104 code/test files (21 new files, no removed files).
- 2,523 physical code/test/script lines added, 409 removed; 188,112 physical code/test/script lines in the final source. Counts normalize checkout line endings; documentation and audit CSV rows are excluded.
- Zero new SQL migrations; 43 migration files in the archive.
- Exact incoming espresso-palm.zip SHA-256: a86fa80b1d879c803182fca2af6ea569f3ebb71702946ea5a71c7504f01dcbf8.
