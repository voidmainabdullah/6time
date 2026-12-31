# Genius engineering assessment

## Current decision

Test this build with an isolated sales team and non-customer data. Zedue already contains a CRM builder, policy and approval checks, an execution journal, saved chats, record tools and memory. An overall production percentage would hide the gap between local tests and actual connected accounts.

## Findings and changes

| Area | What was happening | What the patch does |
| --- | --- | --- |
| Workflow creation | The grant saved enabled=false. Enabling alone could leave the engine without an approval matching the definition. | A new chat plan shows activation and stores the approving user, time and definition fingerprint on the grant path. Read-back verifies activation. Reordered JSON keys are accepted. |
| Workflow edits and copies | A saved workflow could change after a preview. | Explicit activation and edits pin the version of the reviewed definition. A changed version is refused. Copies and disabled requests stay off. No mass activation of earlier workflows. |
| Record changes | A server refresh is not itself a new record event. | The approving browser compares confirmed chat record changes with the refreshed records. Normal workspace pulls do not trigger this path. Workflow execution remains tied to an open browser. |
| App access | The uploaded project had a static MCP client. The assistant could only ask read tools. | A private connection is bound to a user, project and workspace. Genius can use permitted tools, request one external preview and submit only with approval. Static servers remain available. |
| Delivery | A streaming MCP response could wait until the server closed the connection. | Parse the first complete matching SSE result with a time and byte limit. Mark uncertain external results for reconciliation. |
| Duplicate action | A lost provider response leaves uncertainty about the effect. | Migration 1050 reserves the approval ID digest before dispatch. A second claim for the same approval is refused. A new approval still represents a new action. |
| Data accuracy | A model could omit or contradict a currency filter. Follow-ups could use records after their currency changed. | Enforce a single recognized currency on supported finds and aggregates with a Currency field. Check the saved currency on follow-up. No exchange-rate conversion is provided. |
| Slow requests | The old 25.9-second trace showed 6.1 seconds of context and 16.23 seconds in a failed analysis. It lacks the individual provider and validator events needed for a definitive diagnosis. | Planner errors distinguish empty output, invalid JSON and invalid shape. A fresh trace on the target deployment is still needed to explain the delay. |
| Migrations | The review bundle ended at 0550. | The review copy and inventory now use the migration files through 1050. Regenerate with node scripts/refresh-migration-review.mjs. |

## What to do next

1. Confirm the app ID and HTTPS origin, verify private chat and file access with two different logins, and restore a real backup to an isolated project.
2. Use sandbox Salesforce and HubSpot accounts. Verify lead lookup, duplicate names, review, cancel, approved change, read-back, revoked connection and a lost response. Confirm that reconnecting an account cannot transfer a pending approval. Check the same handle with two Zedue logins in two workspaces.
3. Run a fixed-budget real Gemini test for English and Roman Urdu data questions. Include mixed USD and GBP, exact thresholds, missing currencies, email follow-ups after reload and lists over 500 records. Track wrong records and missing records separately. Measure first visible answer and completion in the deployed browser.
4. Expand to Gmail, Google Calendar and Slack once the first two connectors pass. Validate each action and provider permission before enabling it for users. The coverage CSV is an inventory of candidate apps. A toolkit name is not proof of a working authorization or a complete action set.
5. For unattended operation, consume committed record events on the server, deduplicate by workspace, event, workflow version and action, and persist delivery receipts. Migrate off browser triggers for those events to prevent double runs. Recurring external effects require an explicit, limited policy. Design two-way synchronization with stable remote IDs, a field mapping and conflict handling.

## API references

- [Composio session creation](https://docs.composio.dev/reference/api-reference/tool-router/postToolRouterSession)
- [Hosted connection flow](https://docs.composio.dev/reference/api-reference/tool-router/postToolRouterSessionBySessionIdLink)
- [Account filters](https://docs.composio.dev/reference/api-reference/connected-accounts/getConnectedAccounts)

## Local verification notes

- TypeScript and the Vite production build passed. The bundler warns about large chunks and dynamic imports that also load statically. Real cold-start timings were not measured.
- A 14-file targeted test pass produced 215 passes, one skip and one failure in a synthetic follow-up test. The original code path checked the old filter before excluding incompatible currencies and the stub lacked that database method. The revised code checks currency first. A six-file rerun passed 110 tests including that case, app routing, signed MCP approval, the builder and record questions. These counts overlap.
- The SQL harness used PGlite and the actual migration files. The new table refused duplicate claims and access from ordinary roles. The tool tests simulated the Composio endpoints, connected accounts, model response and Supabase receipt API. No live credentials or account access are bundled.
- Recheck locally with the following commands from the project root on a Linux environment with Bun and Node installed. The browser check uses a Playwright installation and Chromium. If Playwright is installed separately, set PLAYWRIGHT_FROM to the absolute path of the package.json that provides it.

~~~bash
bun install --frozen-lockfile
bun run typecheck
bun run build
bunx vitest run --maxWorkers=1 tests/genius-composio.test.ts tests/genius-workflow-guards.test.ts tests/genius-mcp.test.ts tests/genius-approval-token.test.ts tests/genius-approval-ui.test.tsx tests/sql/genius-core.test.ts tests/sql/genius-execute.test.ts tests/sql/smoke.test.ts tests/ops-migrations-static.test.ts tests/genius-builder.test.ts tests/genius-record-questions.test.ts tests/genius-conversation-routing.test.ts tests/genius-regression-routing.test.ts
E2E_CHECK_TRIGGER=1 bash tests/browser/ops.sh workflow.create workflow.enable
~~~

## Preview startup

A local browser run showed a saved and verified workflow alongside an unavailable preview. When a preview took longer than 20 seconds to start, the parent discarded the iframe, so its late readiness signal could never fix the screen. The parent now keeps that frame mounted, offers a manual retry and accepts its ready event only from the correct origin and window. An explicit error from the preview still shows a failure. This addresses late initialization. The old server-side planner latency is a separate issue.

All 18 tests in the preview, preview shell and delayed-frame suites passed. Run them with bunx vitest run --maxWorkers=1 tests/preview-late-ready.test.tsx tests/preview-reliability.test.tsx tests/preview-shell.test.tsx.

## Approval test isolation

One browser check reported a write before approval. The snapshot diff for that run contained only a new default Overview dashboard. No workflow, module or record had changed. The setup now completes the normal default dashboard initialization and waits for its database row before taking the baseline. All original tables remain in the assertion. This explains that particular failure. The observation alone cannot rule out other causes in earlier deployments.
