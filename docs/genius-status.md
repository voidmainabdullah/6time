# Genius: status of the current round

Start: tag `restore-genius-round3`. Baseline before any change: 2913 tests passed, 25 skipped. Nothing here has been published.

| # | Item | Status | Evidence | Left |
|---|---|---|---|---|
| 1 | Persistent objectives, continuity | Done, model behaviour not measured | `tests/genius-objectives.test.ts`, `tests/genius-multitab.test.ts` | Reliable live runs of s3, s5 |
| 2 | Audit of prompts, routing, tools | Done, findings below fixed | Findings 1 to 6 | |
| 3 | One-record edits without Full access | Done | `tests/sql/genius-one-record.test.ts` on the real migrations | |
| 4 | Honest answers for what is not connected | Done, model wording not measured | Unit tests | Live scenario s10 |
| 5 | One status on every card | Done | `tests/genius-one-status.test.tsx`, browser suite | |
| 6 | Review changes for every operation | Done for all 24 kinds | `tests/genius-review-all-ops.test.ts`, `tests/browser/ops.sh` | |
| 7 | New, updated and removed marks | Done | `tests/browser/ops.sh` | |
| 8 | Sync | Done | `tests/sync-engine.test.ts`, `tests/browser/sync.mjs` (two browsers, real migrations) | |
| 9 | `networkidle` timeout | Test flaw, fixed (`tests/browser/ready.mjs`) | `tests/browser/idle.mjs`: 2 to 3 requests after 8 s, no loop | |
| 10 | Message visible at once | Done: 25 to 37 ms (was 302 to 381) | `tests/browser/measure-ack.mjs` | 121 to 221 ms on a 4x slower CPU |
| 11 | Waiting time | Done, measured with a stand-in model only | `tests/live/latency.sh` | Real model |
| 12 | Order of steps and recovery from failures | Existing checks pass, two gaps fixed (findings 11, 12) | `tests/plan-dependencies.test.ts`, `tests/sql/genius-execute.test.ts`, `tests/sql/genius-core.test.ts` | Real model |
| 13 | Schedules, webhooks, agents, outside tools | Work against local stand-ins, 9/9 | `tests/live/wiring.sh` | Real queue (`pgmq`) and a real outside tool |
| 14 | Interruption | Done | `tests/browser/recover.sh` 9/9; the part on the old version depends on timing | |
| 15 | Evaluation report | Done | `scripts/eval-report.mjs`, `docs/live-validation/evaluation.md` | Reliable live conversations |

## Findings

1. "jo abhi add kiya uski city Sialkot kar do" was read as a question, because `kiya` is normalised to `kya`. It never reached the record tools and the planner wrote a bulk change. Fixed in `speechAct.ts`.
2. A bulk change or a merge silently stopped at 500 records (the page limit of `crm_records_query`), and the read-back had the same limit, so it was reported as complete. Fixed: every page is read. Above 5,000 matches (bulk) or 20,000 records (merge) it is refused before anything changes.
3. An edited plan (`decision: edit`) was not checked for Full access. Fixed in `execute.ts`.
4. Two tabs with the same chat overwrote each other. Fixed: a conflict is merged (`chatPersist.ts`).
5. The router did not get the conversation, and long messages were cut at 1200 and 1500 characters before planning. Fixed.
6. The same message sent twice was dropped. Fixed in `studioStore.ts`.
7. **Records added, edited or deleted on the screens never reached the database.** `planWrites` in `src/crm/sync/engine.ts` took any item with an `op` for a workspace call, and record writes have one. They stayed in the browser only. Fixed, and checked against the database in two browsers.
8. Sync asked "yours or theirs?" for a person's own save (more typed while it was being saved, a lost answer, a reload right after typing) and for two people editing different fields of one record. Fixed: own saves are recognised, different fields are merged, the same field still asks.
9. A slow full read could put back an older value or remove a new record. After a lost connection the page waited up to 120 s to reconnect. Both fixed.
10. **Two workspaces of one account can hold a module or record with the same id, and the browser mixed them up.** First fixed for the screens and sync (`tests/sync-shared-ids.test.ts`). The review then found the same fault in what runs by itself: schedules, date triggers, data flows, calculations, uniqueness checks and matching of form entries could read or change the other workspace. Fixed (`tests/shared-ids-background.test.ts`; 11 of its 12 tests fail on the code before).
11. **A plan could delete a field at the same time as, or after the failure of, a step that still used it.** Steps without a stated dependency run side by side. Now the deletion waits and is blocked if that step fails; bulk changes, merges and edits of the same data keep the order of the plan.
12. A plan that adds a link field to a module that does not exist passed the check before approval. It is refused now.
13. A failing billing step stopped schedules, deliveries and agents in `/api/queue-drain`. Now they run first and the billing error is still returned, so the caller sees it. Queue messages that were not acknowledged come back.

## Open

- The published version still has finding 10. An account with two workspaces that share a module id may already have modules marked as deleted there. The deletion is soft and `crm_module_restore` exists. No real workspace was looked at.
- Review of `git diff restore-genius-round3`: `src/crm/sync`, `src/stores`, `src/services`, `src/server`, `src/genius/exec` and `src/genius/service` were read. The screen components and `src/genius/intelligence`, `present`, `preview` and `build` were not.
- The browser step "a failed step is partial" failed once in an earlier run. It passed in 6 of 6 later runs, 4 of them with every processor busy. The cause is not known.
- Live s2 s3 s5 s6 s7 s10: two runs overlapped on one synthetic database and the model limit was reached, so the results are unreliable. Run them again one at a time.

## Checks

- Real project, persistence: 16/16, twice. Not repeated after the later changes.
- Browser: main 20/20. Operations 24/24, sync 8/8 and recovery 9/9 were run before findings 10 (second part) to 13 were fixed.
- Typecheck clean, build passes, 3099 tests passed / 25 skipped.

## Latest verification (supersedes anything above that differs)
- Typecheck and build pass; 3099 tests passed, 25 skipped. Browser: main 20/20, sync 8/8, operations 24/24.
- Real project (ZZ Test workspaces only, deleted afterwards, scripted model): 16/16 in two consecutive runs; 154 migration functions found, 21 not asked. Three earlier runs failed from the sign-out step on; cause not established.
- Test sign-in works with test@example.com (stored TEST_SUPABASE_EMAIL is misspelled; pass LIVE_TEST_EMAIL).
- Recovery suite: 9/9 or 4/9 by run. In the failing runs the OLD published version has already lost the edits on reload, before the new code loads.
- Open: diff review of screen components and src/genius/{intelligence,present,preview,build}; real-model scenarios; intermittent "a failed step is partial" browser failure (cause unknown).
