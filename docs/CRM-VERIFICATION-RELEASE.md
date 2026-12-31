# Zedue CRM verification upgrade

Base: `Zedue-Genius-Agentic-Upgrade.zip` (SHA-256 `dbcab5145894de66564b9f65143597f61f1d5d2c301358cf526462dea891a567`). The previous source remains unchanged. This release is source-only: no production deployment, live migration, real customer verification, OAuth change, or provider-credit consumption performed.

## What changed

| Requirement | Implementation |
|---|---|
| Automatic email verification | A database record-write trigger queues new and changed typed email fields. Native Zedue is the default. No AI token is needed for these deterministic checks. |
| Provider selector | Inline verification badge opens a dropdown with Zedue and only eligible, uniquely connected Hunter, Apollo, or ZeroBounce accounts. LinkedIn is available for company names. Preferences belong to a member within a workspace. |
| Connected-provider checks | Exact provider/account binding, explicit opt-in to recurring external verification, server-only credentials, bounded daily quota (25 per user across workspaces), deduplication, and no automatic retry of uncertain paid requests. |
| Blue check | Only explicit matched provider evidence for a business email, confirmed website reachability, or exact LinkedIn organization/name match. Native email DNS validation has a neutral status, not a false mailbox-verification check. |
| Website and favicon | Public DNS, HTTP(S) response and redirect checks; no use of private/local IPs. Native verifier uses pinned public IP on supported Node, or separately enabled deployed Worker public egress. Favicon is same-origin, limited-size raster data only. No arbitrary SVG or private network fetch. |
| LinkedIn company verification | Exact organization identity and returned company name must match, using the connected member's permitted LinkedIn action. A company name or vanity-only URL is insufficient; no speculative or hidden data gathering. |
| CRM UI | Real table/inline fields, detail and quick view, read-only fields, and record header. Batched status reads, bounded polling, stale value rejection, loading/error states, manual retry, and accessible SVG badge. |
| Data durability | Persist verification preferences, jobs, evidence, and daily quota in service-only tables. Current role, workspace, record, field and value are checked before claim, dispatch, and result save. No CRM value is overwritten by verification. |

## How to use

1. Apply the forward migration `supabase/migrations/1120_crm_record_verification.sql` after the previous migrations. Review existing production backup and migration history first.
2. Open a synced CRM record and add an Email or Website field value. The default native verification is queued automatically. Existing unchanged records are intentionally not bulk-enriched; click the badge to verify them explicitly.
3. To use an external provider, connect one account in Apps, then click the field's verification badge and choose that provider. Save the preference; enable automatic checks if desired (provider credits may be charged). Verify now is a separate explicit request. A provider switch/reconnect or opting out invalidates pending external checks rather than silently using another account.
4. For LinkedIn, use an exact numeric company URL, or a field explicitly named LinkedIn Company ID/LinkedIn Organization ID containing the numeric ID or organization URN, plus the matching company name. Select the connected LinkedIn provider. Multiple conflicting IDs remain inconclusive.
5. Ensure the existing authenticated outbox kick is working and schedule the bearer-protected `POST /api/crm-outbox` every minute for durable background processing. Configure server secrets and verify deployed website egress before enabling the Worker HTTP check. See `docs/ENV.md` and `docs/MIGRATION.md`.

## Boundaries

- Native email verification checks syntax, MX/null MX and public mail-routing DNS (including implicit MX), with limited disposable and role address hints. It cannot prove the individual mailbox exists or accepts messages; Cloudflare Workers cannot connect to SMTP port 25. No test mail is sent. Hunter/ZeroBounce report deliverability only when their exact response confirms it. Apollo is enrichment, not a general deliverability guarantee; only an explicit matching verified email qualifies.
- LinkedIn account permissions and the available Composio toolkit determine company lookup; unsupported identities and ambiguous/unavailable provider results stay unverified. No company profile is silently overwritten.
- Website success means the public HTTP(S) origin responded, not that a company owns the domain. When safe HTTP transport is unconfigured, results remain inconclusive. Existing records do not consume credits on page opening, no unrequested mass backfill, and stale/failed native results may be manually retried subject to cooldown.
- Provider schemas, authorization scopes, OAuth accounts, credit availability, and deployed scheduler/Worker network behavior require live staging validation with authorized test data. Synthetic and embedded-database tests do not establish live provider success.
- Rollback: stop the new app/worker first, then use `supabase/rollback/1120_crm_record_verification.down.sql`. It removes only the verification metadata and preferences, not CRM records.

## Primary contracts

- [Composio toolkits](https://docs.composio.dev/toolkits)
- [Hunter API](https://hunter.io/api-documentation)
- [ZeroBounce email validation responses](https://www.zerobounce.net/docs/email-validation-api-quickstart/v2-validate-emails/response)
- [Apollo People Enrichment](https://docs.apollo.io/reference/people-enrichment)
- [LinkedIn organization lookup](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-lookup-api)
- [RFC 7505 null MX](https://www.rfc-editor.org/rfc/rfc7505.html)
- [Cloudflare Workers TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)
- [Cloudflare compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)

## Verification results

- **121/121 tests passed** across **11 test files** on the final frozen source: native verifier, provider scope and response validation, verification UI (including reconnected-account reconfirmation), real embedded PostgreSQL integration, migration static review, inline editing, record views and actions, Genius record overview, and CRM page usability.
- All **10/10 embedded PostgreSQL verification tests** passed, including migration SQL real record create/update/delete, authorization, exact LinkedIn identity, account pinning, quota, stale claims, duplicate prevention and persisted results.
- Full project TypeScript check: **passed**.
- Production client and SSR builds: **passed**. Existing large-chunk and mixed-import warnings remain; no build failure on the serial final run.
- A project-wide regression run was stopped when concurrent compiler/build/test jobs competed for memory; it is not counted as a full-suite pass. The serial final targeted regression, compiler and build all completed successfully.
- Code delta versus the exact base above: **27 changed files**, including 21 code/test/SQL files; **1,800 added / 124 removed physical lines**, **189,788 total physical code/test lines**. **1 new forward migration** (`1120_crm_record_verification.sql`), 44 total; corresponding rollback included. No migration has been applied to live staging or production.
- Source archive and exact-base patch are supplied separately. No live provider account or real network execution was used to validate these checks.
