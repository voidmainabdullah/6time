# Zedue Genius setup

The ZIP contains source code. It does not deploy, change billing, run SQL, create accounts or send messages. Confirm your app ID before publishing. The supplied whop.app.json points to app_SN6eFe5dDLFhDk. It has been left unchanged.

## Setup

1. Keep the previous build and back up Supabase. Start on an isolated test project. If the keys reported exposed earlier are still active, rotate them with the provider first. Plan a safe migration of encrypted data before changing encryption keys.
2. If migrations through 1040 are already applied, run only supabase/migrations/1050_genius_mcp_receipts.sql. For a fresh database use the files under supabase/migrations in order with the project's existing extension setup. The inventory and review copy are for reference.
3. Get a project key from [Composio](https://platform.composio.dev/) and set COMPOSIO_API_KEY on the server. Use separate staging and production projects. Set SITE_URL to the exact HTTPS origin where people sign in. Allow the return URL ending in /integrations?tab=genius if the project restricts redirects.
4. Copy the filtered COMPOSIO_TOOLKITS list from .env.example for an initial pilot. Leaving it unset, blank or * exposes all 159 catalog candidates. For apps that require your own OAuth credentials configure the provider in Composio and set COMPOSIO_AUTH_CONFIGS to a JSON map of toolkit names to actual auth config IDs. Users still authorize their accounts.
5. Verify your existing server GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY and EXECUTION_SIGNING_SECRET. Keep the signing secret stable. Generate a new one locally with openssl rand -hex 32 only for a new setup. The private connections use no GENIUS_MCP_SERVERS or COMPOSIO_CONSUMER_API_KEY. Remove any earlier shared Composio server entry before enabling private accounts. Keep static MCP servers only for intentionally shared data.
6. Keep VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY set at build time. Never put private keys into VITE_ or NEXT_PUBLIC_ variables. Use bun install --frozen-lockfile, bun run typecheck, bun run test and bun run build.
7. In the test deployment, go to Integrations → Genius MCP → Connect. Finish consent in the provider, return to the same workspace, click Refresh and Test tools. Discovery alone makes no business change. Keep one active account per app per user in a workspace. The connection identity depends on the Supabase URL, user ID and workspace ID.

## Acceptance checks

| Request or action | Expected outcome to verify with test records |
| --- | --- |
| Show my Salesforce opportunities with stage, amount and close date | Compare identifiers, currencies and counts against the provider. |
| Find Demo Person in HubSpot | Verify the selected contact. Check a name shared by two people. |
| Create a task in HubSpot called Follow up tomorrow | Review one preview. Cancel first and check for zero writes. Repeat and approve. Check for exactly one provider task. |
| In Discuss Only, send a Slack message | No send. |
| Switch accounts between preview and approval | The old approval must fail. |
| Use another user and workspace | Accounts and results remain separate. Disconnect one, then check the others. |
| When a deal changes to Won create a task called Send invoice | Approve once in chat. Keep Zedue open. Check On in Workflows. Move a deal from New to Won. One task should appear. Saving Won again produces no second task. |
| Create this workflow as a disabled draft | It stays off. Ask Genius to turn it on by name. Full access may be required for that explicit switch. Approve the current definition in chat. |
| Leads over 50K USD, then inki emails bhi do after reload | Use a GBP lead over 50K, a USD lead at exactly 50K and one above. Only the last qualifies. Verify the report too. |

## Scope and limits

- Name the app on each external request. Only connected accounts with permitted tools work. Discovery looks at up to four apps per message, 500 tools per app and 24 relevant private tools per request. Large results are clipped. Verify provider counts before treating an answer as a complete export.
- Reads require records.read. External changes also require schema.manage, an explicit command, Discuss Only off, and one single-use confirmation in chat. Request one change at a time. Tools with uncertain read status need approval. Generic execution, deletion, bulk and merge tools are filtered.
- In-app automatic workflows run while the app is open. Normal record edits and reconciled chat record changes are supported. Creating a workflow does not backfill older records. Manual workflows still need Run. Edited definitions need approval again. Copies, old drafts and explicitly disabled workflows stay off. To enable one, tell Genius its name in chat.
- Provider calls are separate chat actions. This release does not run unattended cross-app workflows, ingest third-party events or provide continuous two-way sync. An accepted API response does not prove delivery. If the response was lost, reconcile with the provider before approving again. A different approval can create another effect.
- For rollback disable the connector, pause new requests, reconcile open receipts and revert the app. Preserve the additive table for audit history. Only use supabase/rollback/1050_genius_mcp_receipts.down.sql after approval expiry and a backup. Rolling back SQL cannot undo external actions.

## Receipt checks for operators

~~~sql
select toolkit, tool, state, created_at, finished_at
from public.genius_mcp_receipts
where state in ('dispatching','unknown','failed')
order by created_at desc limit 50;
~~~

Read docs/genius-integration-audit.md for the assessment and docs/integration-coverage.csv for provider coverage.

## Latest Genius upgrade

See `docs/GENIUS-DASHBOARD-INTENT-RELEASE.md` for dashboard organization, intent and compound task handling, automatic summaries, app connection suggestions, verification limits, and migration `1100_genius_summary_cache.sql`.
