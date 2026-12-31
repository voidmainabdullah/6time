# Genius assignment — verification report

Date: 30 Dec 2026. Local only: nothing pushed or published, no production or provider writes, no secrets printed.
`whop.app.json` (`app_NOFfW2lTh6T8fu`) and the Whop Vite plugin and build layout are unchanged; the build still packs `dist/whop-build.zip`.

## Evidence levels

| Level | Meaning |
|---|---|
| **Verified locally** | Deterministic test against the real code path, with a fake model, a fake Composio or PGlite where needed |
| **Real model** | Run against a live LLM. **None in this pass**: no model key was used |
| **Blocked / untested** | Needs live credentials, a deployed URL or an applied migration |

## Gates

| Gate | Result |
|---|---|
| `bun run typecheck` | pass |
| `vitest run` (full suite) | 4156 passed, 13 failed, 52 skipped. 10 of the failures are `tests/live/reliability/reliability.test.ts`; they fail identically on the untouched code (checked with `git stash`), because there is no email provider in this environment. The other 3 were regressions from this work and are fixed; their files now pass: genius-core, sql, zcases and genius suites, 2211 passed, 0 failed |
| `bun run build` | pass (Whop zip packed) |
| `bun run genius:bypass` | 0 bypass paths, 1 named pre-existing exception |
| `scripts/genius-recovery-check.mjs` | **blocked**: needs `APP_URL` and `CRON_SECRET` of a deployment |

New deterministic tests: `tests/zcases-requirements` (12), `zcases-plan` (12), `zcases-routing` (80), `zcases-connect-return` (9), `zcases-removal`, `zcases-removal-dispatch` (2). There are also generators gated by env: `zcases-probe` (ZPROBE=1) and `zcases-tool-inventory` (ZINVENTORY=1).

## Before and after, by priority

1. **Intent (English, Roman Urdu, typos).**
   - Before: Z04, Z05, Z06 and Z08 (multi-module design asks) went to the record assistant (`crm.ask`), which answered with prose.
   - After: they go to the planner (`studio.propose`). Evidence: `evidence/baseline-routing.json` vs `evidence/after-routing.json`. Only those routes and Z26 changed.
   - Code: `src/genius/build/requirements.ts` `normalizeBuildText`/`extractRequirements`; the gate in `chatAction.ts` (`requestsSchema`).
2. **Multi-module coverage before approval.**
   - Before: a 5 × 6 request could be approved with 3 modules.
   - After: `requirementCoverage` checks each requirement ID, both in the graph `check` node and on the single-proposal path. A shortfall triggers one bounded repair (`coverageCorrections`). If the plan is still incomplete, it gets a `plan_incomplete` issue, and `execute.ts` refuses it with a 422 (`plan_invalid`).
   - Tests: zcases-plan Z01 (repair succeeds, or the plan is refused as incomplete).
3. **Autonomous naming.** When names are delegated (`delegatesNames`), `discovery.ts` turns open design questions into editable assumptions rather than questions. Currency defaults to an editable USD assumption.
4. **Actionable plans.** Design asks no longer reach the prose assistant (see 1). `plannedRequest` appends a requirement brief and never truncates it away.
5. **App detection without @.**
   - `providerRouting.ts` `implicitCategories`: spreadsheet, team chat and calendar.
   - `integrations.ts`: field and module labels are stripped before app matching. Z26 "Google Sheets URL field" is now local schema (googlesheets → none).
   - `stickyApps` carries an app forward only from the immediately previous turn, and only for a short follow-up that refers back.
6. **In-chat Connect with resume.**
   - `src/server/genius/connectReturn.ts`: single-use opaque token. Only its SHA-256 is stored. The claim is atomic, the TTL is 30 minutes, and the connected account is re-read from the server before claiming.
   - The message resumes once. Discuss Only throws `discuss_only`. Connecting never approves the write: the resumed turn still needs a signed approval.
   - UI: `useConnectReturn.ts` and the Resume/Cancel banner in `GeniusPage.tsx`.
   - Tests: zcases-connect-return (9).
7. **Removal through signed approval.**
   - `src/server/genius/removalContracts.ts` holds reviewed contracts for Gmail trash/untrash and HubSpot archive. Reversible removals need `records.delete`, restore needs `records.restore`, and permanent deletion needs `records.purge`.
   - Permanent deletion (GMAIL_DELETE_MESSAGE, HUBSPOT_DELETE_*_GDPR) is admitted only when its exact ID is in `GENIUS_PERMANENT_DELETE_TOOLS`.
   - Every removal needs exactly one target ID; batch and filter forms stay blocked. The generic blocklist is untouched.
   - The preview shows Effect, Undo, Consequence and Verification rows with `destructive: true`.
   - The full chain is verified locally with a fake HubSpot: preview, signed approval, a changed target or principal is rejected, replay is rejected, the dispatch happens exactly once, and an independent read-back shows `archived:true`. Missing permission, Discuss Only, extra selectors, batch and unconfigured permanent deletion are all refused before dispatch (`zcases-removal-dispatch`).
8. **`verifyBuild` compares names, labels, types and options.**
   - `buildReport.ts` `fieldGap`/`fieldMismatch` and `schemaOps.ts` `verifySchemaAction` (`sameLabel`).
   - A renamed module or a changed label now fails verification: 35/35 drops to 33/35 in zcases-plan.
9. **Execution verification and recovery.**
   - The existing interrupted-run and receipt tests still pass (sql/genius-interrupted).
   - The live recovery check is blocked (see Gates).

## Per-tool inventory

- `evidence/per-tool.csv`: the current admission policy re-run over all 23,567 non-deprecated catalogue tools (166 toolkits).
- `evidence/per-app-counts.csv`: the per-app totals. Current admission is 7,591 read, 8,013 approval and 7,963 blocked.
- Exactly 2 tools changed compared with the historical audit: `HUBSPOT_ARCHIVE_CONTACT` and `HUBSPOT_ARCHIVE_COMPANY`, from blocked to approval.
- The discovery, schema-fit, model-selection and live columns are marked `untested`. Admission is not proof of execution. Only HUBSPOT_ARCHIVE_CONTACT has a signed dispatch, against a fixture.

## Migration

`supabase/migrations/1110_genius_connect_returns.sql`, with rollback `supabase/rollback/1110_genius_connect_returns.down.sql`. The table is service-only: RLS is on and client grants are revoked. **Not applied** to any database.

## Owner actions

1. Apply migration 1110 before deploying. Until it is applied, the connect-resume store fails and Connect falls back to a plain return without resume.
2. Decide whether to enable permanent deletion, and list the exact tool IDs in `GENIUS_PERMANENT_DELETE_TOOLS`. The default is off.
3. Check the HubSpot archive argument names (`contactId`/`companyId`) and the Gmail trash arguments against the live Composio schemas.
4. Run the real-model prompts Z01–Z45 and `genius-recovery-check.mjs` against a preview deployment.
5. Grant `records.delete` to the roles that should be able to trash Gmail messages. Gmail trash now requires it in addition to `schema.manage`.

## Not done / skipped

- No real-model evaluation and no live provider calls.
- No browser smoke test of the Connect banner. The flow is covered by unit tests only.

## Later inventory correction

The previous generator incorrectly compared the CSV boolean to lowercase true, but the source uses True/False. As a result, the reported 23,567 count included 522 deprecated tool IDs. The current audit counts 23,045 non-deprecated IDs, including 226 uncertain expanded-only entries. The latest generated policy inventory and synthetic discovery evidence supersede those historical counts; neither proves live provider execution. See docs/agentic-mcp-audit/ and docs/GENIUS-AGENTIC-RELEASE.md.
