# Moving CRM data from the browser to the database

Until now every workspace, module and record lived only in the browser's `localStorage`. The CRM database
(`supabase/migrations/0450`, `0500`, `0550`) is now the source of truth when it is reachable, and the browser copy becomes an
offline cache. This page explains how data moves, what is checked, and what never happens.

## Rules

- **Nothing is deleted from the browser.** Not before verification, not after. The local copy stays as the cache and fallback.
- **Nothing is overwritten in the database.** A migrated row that already exists is reported as "already there" or "newer in
  database", never replaced.
- **Unattributed data is never given to an account automatically.** Older versions copied plain `crm:*` keys into whichever
  account signed in first. That is gone (`adoptLegacyData` now only copies into the account-less local mode).
- **A workspace syncs only after every one of its items is found in the database.**

## Where data comes from

| Browser data | What happens |
|---|---|
| `crm:u:<userId>:*` (the signed-in account's own data) | Workspaces the server does not have are listed as "only in this browser". **Data & sync → Copy to account** migrates them. |
| Plain `crm:*` (from before accounts) | Reported as "unassigned". The person can park it in their private recovery area, then claim it into their account or discard it. |
| `crm:u:local:*` (local mode, no accounts) | Same as above: reported, parked, claimed or discarded explicitly. |

## How a migration runs (`src/crm/migration/engine.ts`)

1. **Collect.** Workspaces, modules, records and five object kinds (views, forms, dashboards, workflows, data flows) are read
   from the stores, sorted in a fixed order and cut into batches (at most 500 items or 3.5 MB each).
2. **Start.** `/api/crm-migrate` `start` creates or reopens a run keyed by user, source, device and the manifest checksum.
   Running again after a failure reopens the same run.
3. **Upload.** Each batch is sent with the sha256 of its exact JSON text; the server recomputes it and rejects a mismatch.
   Batches the server already applied (same checksum) are skipped, which is what makes **Resume** work.
4. **Link.** `finish('verifying')` connects relationship links between records from different batches and reports links
   whose target was not found.
5. **Verify.** Every item is looked up in the database (chunks of 5,000). A workspace counts as verified only if none of its
   items is missing.
6. **Report.** The result (copied / already there / newer in database per kind, conflicts, orphans, errors, missing items) is
   saved on the server and in the browser (`crm:migration:last`) and shown in the panel.
7. **Adopt.** Verified workspaces start syncing; unverified ones stay local, and running the copy again resumes.

## Sync after migration (`src/crm/sync/`)

- On sign-in the app loads a snapshot from `/api/crm` and merges it three ways (local copy, last agreed copy, server copy):
  server unchanged keeps local edits; local unchanged takes the server; both changed is a **conflict** the person resolves
  (Keep mine / Use server copy). Nothing is overwritten silently.
- Local edits are pushed with the version they were based on; a `409 version_conflict` becomes a conflict, not an overwrite.
- Realtime: a Supabase channel on `crm_change_feed` per workspace triggers a catch-up from the last cursor; a 15-second poll
  covers a dropped channel.
- If the database is unreachable or not migrated (`503 database_not_ready`, `setup_required`) the app switches to local mode
  with a banner; offline errors retry with backoff.

What syncs: workspaces, modules, records, views, forms, dashboards, workflows and data flows. What stays in the browser:
settings, users and roles, activity log, workflow runs, templates, engine and Studio state.

## Recovery area

Parking sends the raw keys with a checksum (`/api/crm-migrate` `quarantine`), then confirms the item is in `recovery.list`
before marking it parked locally. **Claim** re-checks the checksum and migrates the parked workspaces as they are (items keep
their own workspace; source `recovery`, never overwriting), then marks the entry claimed, recorded against the person's Home
workspace, only when verification found every item. **Discard** marks it discarded on the server; the browser keys
are left untouched.

## Operator checklist

1. Apply `0450_workspaces.sql`, `0500_crm_data.sql`, `0550_crm_migration.sql`.
2. Confirm `crm_change_feed` is in the `supabase_realtime` publication (0500 adds it).
3. Set the variables in [ENV.md](./ENV.md).
4. Open the app signed in: the banner shows workspaces only in this browser; open **Data & sync** and copy them.

## CRM record verification (1120)

Apply `supabase/migrations/1120_crm_record_verification.sql` after 1110 before enabling the new verification UI. The migration adds service-only preferences, jobs and user/day quota tables, an out-of-band record write trigger, and claim/finish RPCs. It does **not** change CRM field values or perform a backfill.

- Existing `/api/crm-outbox` requests with `CRON_SECRET` should be scheduled every minute in production; the existing signed-in post-write kick also drains a bounded batch. New/changed eligible fields are queued, and unchanged existing records are checked only on explicit request.
- Native email checks establish syntax/DNS/domain validity, not mailbox deliverability. Website checks verify a public origin and can return a bounded raster favicon. LinkedIn company verification requires one exact numeric company URL or an explicitly labeled LinkedIn Company/Organization ID field; ambiguous IDs and vanity URLs are not guessed. Only confirmed evidence yields a blue check.
- External verification requires the caller's exact connected account, explicit per-workspace provider selection, and separate automatic opt-in. Up to 25 external reservations per user per UTC day across all workspaces are allowed. Unknown/interrupted external dispatches are never automatically repeated. An opt-out or account change cancels pending/claimed work; authorization is checked again before dispatch and result save.
- Background external execution requires `SUPABASE_JWT_SECRET` to act as the opting-in member. Provider account and schema checks may still reject requests; live provider credentials and credits are not validated by migration tests.
- Native status expires after seven days; a manual check may retry transient native errors after five minutes. No old result is written into original CRM data.
- To roll back, stop the new application/worker release first, then apply `supabase/rollback/1120_crm_record_verification.down.sql`. This removes verification metadata/preferences/jobs only. Existing CRM records are preserved.

## CRM relationship integrity (1130)

Apply `1130_crm_relationship_integrity.sql` after 1120. It validates new relationship edges against field cardinality, prevents retargeting populated relationships, and serializes edge inserts/definition changes using a field-scoped transaction lock. Existing records/edges are not rewritten. Soft-deleted records still reserve inverse-unique relationship edges for safe restoration. Test import and relationship editing against a staging copy before production. Rollback stops enforcing the new constraints without deleting rows.

## Genius pending schema reviews (1140)

Apply `1140_genius_pending_plan_recovery.sql` after 1130. It returns the signed-in user's older unresolved schema cards alongside the normal recent thread window, without loading the entire history. The pending list is capped at 50 and rechecked through the existing durable approval-status path. The normal history pagination cursor is unchanged. This does not execute, renew or grant approval to any plan. Rollback restores the original thread-open routine and removes the partial index.
