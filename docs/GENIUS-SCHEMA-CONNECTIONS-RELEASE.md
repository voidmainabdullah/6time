# Zedue Genius connected CRM schema upgrade

Base: Zedue-CRM-Verification-Upgrade.zip (SHA-256 a24d41ba60391254fa617a510950f26f93b859360eecbc4888113d8946b18cc0). The previous release is preserved. This work is source-only; no deployment, live migration, external data, or live model was used.

## Audit findings and fixes

- **Model → review → execution:** The planner now deterministically resolves exact, unique relationship and lookup names to existing IDs, validates the projected workspace, and stages cyclic reciprocal relationships as separate field-add operations after their objects exist. These steps are visible in Review & Apply and are part of the approval hash, not hidden changes. Ambiguous references and genuinely invalid dependency cycles are rejected instead of guessed.
- **Object/field contract:** Validate object IDs, supported field types, field IDs, duplicate fields/options, exact relationship targets, lookup fields and cardinality. Catalog construction is independent of the order in which the model emits objects and fields. Formula and relationship-dependent steps use real IDs and wait for prerequisites.
- **Calculation engine:** Genius-created formulas now persist the actual restricted AST, expression, result type and read-only flag consumed by the CRM's record UI. Check types, field references and formula cycles. Calculations over related records are grounded in their actual relationship fields. Existing expression-only Genius fields also evaluate via a safe compatibility adapter, without rewriting existing data.
- **Relationship integrity:** New database trigger checks forward and inverse cardinality in edge inserts and prevents a populated relationship from silently being retargeted or reshaped. Repointing is allowed only when existing links do not need migration. A link to a different object cannot be passed off as verified; the server checks current targets and requested lookup fields. The SQL migration leaves pre-existing data unchanged; duplicate legacy relationships are not silently repaired.
- **Read-back:** Exact requested field config and the entire data flow definition are compared with database read-back, not merely field IDs. The review pins the versions of relevant persisted schemas and absent new object IDs, so a concurrent object creation cannot acquire deferred link fields from an earlier approval. Known existing record write and role checks remain intact.
- **Preservation:** Existing durable execution, approval, CRM verification badge, connector flow, and persistence paths remain in place. No new model or provider required.

## Deployment

1. Back up the database and confirm 1120 and preceding migrations are applied. Apply `supabase/migrations/1130_crm_relationship_integrity.sql` on staging first; its companion rollback is under `supabase/rollback/`.
2. Build and deploy application and server together, then use a synthetic workspace to create linked Deals and Accounts, a formula and a form. Review the displayed operations; verify the persisted fields, related record display and roll-up after changing a linked deal.
3. Existing soft-deleted link owners retain inverse cardinality reservations until their links are cleared or purged. This preserves the ability to restore records without creating two owners. Existing malformed schema/links remain untouched and may need a reviewed repair. Existing direct migration mode compatibility for missing legacy relationship targets is retained; newly planned Genius links require exact targets.
4. The formula engine computes values using the current record context; no background materialization of every formula value into the database was added. Two independently created reciprocal link fields are not silently mirrored as duplicate record values. Reverse related-record lookups follow real relationship edges; explicit data flows are required for separate fields to stay in sync. Unsupported or ambiguous mappings remain blocked rather than fabricated.
5. Rollback: after stopping the new app release, use `1130_crm_relationship_integrity.down.sql` if needed. It only removes the new triggers/functions; it does not delete records.

## Verification

- **220/220 targeted tests passed across 17 files** on the final frozen source, including **8 new connected-schema scenarios** and existing Genius builder, schema parity, CRM, data flow, formula engine, verification, migration and workflow regressions.
- Real embedded PostgreSQL tests cover review before write, reciprocal link persistence, correct linked roll-up after a record edit, legacy formula compatibility, rejected incorrect read-back, transactional inverse cardinality and API retargeting, and stale-approval protection.
- Full TypeScript check: **passed**. Production client and SSR builds: **passed** (existing chunk/import warnings remain).
- Source delta: **18 changed files**, including 14 code/test/SQL files; **564 lines added / 34 removed**, **190,318 total physical code/test lines**. **1 new forward migration** (1130), 45 total, with rollback. No live deployment or migration was run.
- The tests use embedded PostgreSQL and scripted model inputs; live model output and production data have not been tested. This is a targeted regression suite, not a claim that the entire project suite ran.
