# Genius intelligence layer

One Genius Core, one execution path. The pieces below plug into it; none is a second orchestrator.

| Piece | Where | What it does |
|---|---|---|
| Multilingual decomposition | `src/genius/core/decompose.ts` (`normalizeClause`) | Roman Urdu, Urdu and Hinglish clauses are mapped to English instruction words and their verb moved first before the agent rules run. Each agent still receives the person's own words. |
| MemStrata ledger | `supabase/migrations/0850_memstrata.sql`, `src/genius/memory/memstrata.ts`, `src/server/genius/ledger.ts` | Append-only, bi-temporal facts (valid time and transaction time) with provenance. Service-role only; membership is checked by the server first. Applied plans write what now exists (`recordAppliedPlan`). |
| Clean-Restart context | `src/genius/context/cleanRestart.ts`, `src/server/genius/contextual.ts` | Per-task, per-agent context bundle: relevant turns only, workspace cut to the task, ledger truth as data, task checkpoint. Old turns stay stored; they are not sent. |
| Multi-batch planning | `src/genius/core/batches.ts` | `planCoreBatched` asks only for what is still missing, round by round, each round checked. `splitIntoBatches` + `applyInBatches` cut a plan into dependency-ordered batches with a resumable checkpoint. |
| Tracing | `src/genius/observability/tracing.ts` | Langfuse-compatible trace, span, generation and score events. No prompts or record data unless `LANGFUSE_CAPTURE_CONTENT=1`, and e-mails and phones are always masked. |

## Configuration

- Tracing is off until `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set (`LANGFUSE_BASE_URL` defaults to `https://cloud.langfuse.com`).
- The ledger is used when `SUPABASE_SERVICE_ROLE_KEY` is set and migration 0850 is applied.

## Status

Verified by automated tests: ledger contract on memory and on Postgres (PGlite), append-only guard, access control, context pruning and budget, checkpoint and rehydrate, batch splitting, resume and round checking, tracing payloads and Langfuse request shape, Roman Urdu decomposition.

Not verified here: a live Langfuse project, a live Gemini model, the ledger on a real Supabase project, and batched application through the Cloudflare Workflows or Temporal runtimes (`applyInBatches` is wired to the execution layer through its `runBatch` port; the inline approval path still applies the whole approved plan in dependency layers).

## Final verdict (27 December 2026)

**Release recommendation: not yet.** A real Gemini run of the lead journey returned GBP records for a USD selection. The fix passes with a scripted model only.

| Objective | Verdict | Evidence and limit |
|---|---|---|
| 1 Understand | Fixed gaps, partly verified live | Tuning 10/10 (was 7/10); real misspellings needed further fixes |
| 2 Effort | Deterministic pass, targets partly missed | 5/5 (was 2/5); narrow reads on real Gemini had a 3.56 s median against 3 s |
| 3 Planning | Deterministic pass | 4/4 and build 2/2; no real planner evaluation |
| 4 Tool choice | Deterministic pass | 5/5 (was 2/5); scripted tool choices |
| 5 Grounding | Not proven live | 16/16 (was 4/16); real lead journey failed and was not rerun |
| 6 Safe execution | Deterministic pass | 5/5, bulk 4/4, outreach 10/10, authority 7/7; stubbed email |
| 7 Recovery | Deterministic pass | 5/5, faults 8/8 |
| 8 Account for everything | Deterministic pass | 4/4, 51 creations reconciled |
| 9 Conversation and prompts | Partly verified | 4/4 (was 2/4); one prompt conflict fixed |
| 10 Evaluation | Done, with limits | 78 part-1 scenarios and 37 reliability scenarios; held-out cases written by the fix author |

Real Gemini: budget of 40 spent (39 logged), 71,515 input and 1,121 output tokens. 4 of 6 cases passed before fixes; 7 of 8 distinct cases later had a passing run. The second batch was mostly not judged. Results: `docs/live-validation/2026-12-27/gemini-cases.json`. The free tier's daily and per-minute limits are a release blocker.

Checks: typecheck, build and 3,546 tests passed (47 skipped) at `2d11b89`. Browser: history 16/16, operations 24/24, then at `8174d54` chat 19/19 and memory 24/24. Chat timing limits were changed: the 100 ms activity limit now applies to the median of 22 turns (single turn up to 250 ms), and the diagnostics check no longer needs the model stage alone to reach 450 ms.

Performance with a scripted model: `docs/eval/`. Cold greeting activity 253 ms (target 100 ms); cold count 3.19 s (target 3 s).

Failed turn `req_11e6d9bd00787d8a96eb8957`: the live log shows `proposal_invalid` after 25.8 s. Why the planner answer was rejected is unknown; not fixed.

Also unverified: the deployed site, a real email provider, and a real backup restore. Full lists and reports above 500 records are refused.

Rerun: `bun run test`; `bunx vitest run tests/live/eval.test.ts`; `bunx vitest run tests/live/reliability`; `E2E_SCRIPT=tests/browser/memory.mjs bash tests/browser/ops.sh`; `E2E_FAKE_MODEL=1 E2E_SCRIPT=tests/browser/chat.mjs bash tests/live/run.sh`.

Next: raise Gemini quota, rerun the lead journey and held-out cases, find why the planner answer was rejected.

## Evaluation set, part 1: understanding, effort and grounding (v1.0.1, 27 Dec 2026)

Now v1.0.2: 78 scenarios, 62 tuning and 16 held out. The added one, `a-journey-typos`, is the lead journey with misspellings that failed with the real model. The figures below are those of v1.0.1.

`bunx vitest run tests/live/eval.test.ts` runs it, also as part of the normal suite. `EVAL_SET=tuning` or `EVAL_SET=heldout` runs one half, `EVAL_SHOW=1` prints every answer. There are 77 scenarios: 61 for tuning and 16 held out. Each goes through the real stream router, turn, tools and SQL (PGlite with every migration). Only the model's words and tool choices are scripted. Record ids, sums and counts are written down in the scenario or worked out by SQL on the raw rows, and "nothing changed" is a hash of the stored rows.

| Dimension (tuning) | Before | After |
|---|---|---|
| understanding | 7 of 10 | 10 of 10 |
| effort | 2 of 5 | 5 of 5 |
| planning | 3 of 4 | 4 of 4 |
| tool choice | 2 of 5 | 5 of 5 |
| grounding | 4 of 16 | 16 of 16 |
| safe execution | 3 of 5 | 5 of 5 |
| recovery | 3 of 5 | 5 of 5 |
| accounting | 2 of 4 | 4 of 4 |
| conversation | 2 of 4 | 4 of 4 |
| evaluation | 3 of 3 | 3 of 3 |
| **all** | **31 of 61** | **61 of 61** |

Held out: 16 of 16 on the first run, which was after the tuning. They were not run on the old code, so there is no "before" for them. They were written by the same author as the fixes, before the fixes, so they are weaker evidence than questions from real people.

Two of the 30 failures were faults of the set, not of Genius, and were corrected: `p-one-field` looked for the field name in the sentence instead of in the plan, and in `u-negated-delete-ur` the scripted model always answered "yes, this is a change". The same two corrections were made to the held-out `p-ho-field-ur` and `u-ho-negated-email` before their first run.

Gaps the set proved and what changed:

- **Records picked by an amount were taken for conversation** ("50K USD se uper wale leads do"). A record word with a comparison and a number, or one that starts with an order ("top leads"), is now a data question (`speechAct.ts`), read without a classify call (`chatLane.ts`).
- **There was no way to rank.** `find_records` now takes `sortBy`, `order` and `top`. Numbers are compared as numbers over everything that fits, ties are all included, records without a value are counted, currencies are never compared with each other, and an unclear field is asked about (`dataTools.ts`).
- **A currency the person named could be left out by the model**, which mixed GBP into a USD list. It is now added when the module has its own Currency field.
- **"Take the biggest out and add up" was not understood** in Roman Urdu (`recordSet.ts`).
- **Lists over 500 gave no figures.** Count, total, average, highest and lowest are now worked out over every record the filter finds, up to 5,000. A full list or report over 500 is still refused, in words.
- **A change for a whole list could cover only the part the model saw.** Above 60 records, or when they do not all fit in what the model is shown, it is refused before any model call and says that nothing was changed (`recordSets.ts`).
- **A plain count was shown as a report card.** It is now one sentence.

Not covered: a live model (the runs prove the handling, not which tool a real model picks). There is no "at least" or "at most" condition in the tools, only "greater" and "less".

Baseline before any change (3b53da0): 3,389 passed, 1 failed, 47 skipped of 3,437. The failure (`genius-chat-files-page`, "text is shown as text") passed when run alone.

## Evaluation set, part 2: execution reliability (v1.0.0, 27 Dec 2026)

`bunx vitest run tests/live/reliability` runs it. It is the second part of the evaluation set; part 1 is in `tests/live/eval`. The turn, planner, approvals, receipts and SQL are real (PGlite with every migration). The model's words are scripted and the email service is a counter, so nothing is really sent. Expectations are read from the rows and from that counter.

| Group | Passed | What it covers |
|---|---|---|
| bulk | 4 of 4 | 51 customers with one approval; repeats, broken rows and existing people; cut off after item 8; one customer |
| fields | 3 of 3 | the Roman Urdu Status / Description / Date request; a planner that forgets two; an id already taken |
| build | 2 of 2 | sales CRM, then onboarding instead of the dashboard; a change that comes to nothing |
| outreach | 10 of 10 | contact first, then one email: accepted, wrong recipient, not connected, rejected, 5xx, dropped, timeout, no receipt, time limit, lost note |
| authority | 7 of 7 | Discuss Only, stale approval, revoked membership, another person's approval, hidden field, read-only person, orders hidden in data and files |
| faults | 8 of 8 | AI timeout, 429, 503, network loss and invalid output; a planner answer that is no plan; failed read against empty module; crash between change and note |
| page | 3 of 3 | three completions for one question, late answer, cut stream |

Gaps the set proved (each failed first) and what changed:

- **A replaced plan could still be approved.** Only the page closed it, and that message can get lost. The server now closes it when the new plan is ready (`revise.replaces`, `execute.ts`).
- **Fields could get lost.** "Status dropdown Active/Disabled, Description aur Date" was not understood by the check on the planner's answer (`simpleFields.ts`).
- **A sent email could be reported as failed** when only the note of the result could not be stored (`runTurn.ts`).
- **An email request had no time limit.** It is now 20 seconds, then the outcome is reported as unknown (`SEND_TIMEOUT_MS`).
- **"OK" without a receipt counted as accepted.** It is now reported as unknown (`outreach.ts`).

Prompts: `DATA_SYSTEM_PROMPT` is now versioned (`DATA_PROMPT_VERSION`). 1.1.0 removes a conflict with the `send_email` tool, which allows an address the user typed while the prompt said to ask for it, and says what to do when the person must be added first. The planner, router and chat prompts and the other tool descriptions were read and left as they were. `SYSTEM_PROMPT` in `intelligence/orchestrator.ts` is not used by any running path.

Not covered: a live model (these runs prove the handling, not the model's choices), a real email service, and the person's own connected email account, which got the same time limit and receipt rule without a scenario of its own.

## Semantic tool routing and the ReAct loop

| Piece | Where | What it does |
|---|---|---|
| Semantic Tool Registry | `src/genius/agent/registry.ts` | Every ability described by purpose, use-cases and examples, never by trigger words. Availability depends on app state (no automations: no "simulate"; Discuss Only or no permission: nothing that changes anything). |
| Tool discovery | `src/genius/agent/retriever.ts` | BM25 over the descriptions (messages normalised from Roman Urdu / Urdu / Hinglish), optionally blended with an embedding score. Orders the menu; never decides. |
| ReAct loop | `src/genius/agent/react.ts` | Reason, act, observe, repeat. Arguments validated per tool, errors returned to the model, parallel read-only calls, repeat detection, hard step limit, tools that change things are proposals, never run. |
| Router | `src/genius/agent/router.ts`, kind `route` | The model picks the ability from the menu (after looking at app state with read-only tools if it needs to). Wired into `sendToStudio`; the keyword rules are the fallback when the router cannot answer. `genius.semanticRouting = 0` turns it off. |


## Intent and orchestration upgrade (30 Dec 2026)
`DATA_PROMPT_VERSION` 1.2.0 separates native support from verified connected MCP capabilities and avoids inaccurate native-only limitation notes when a connected provider is selected. Static prompt base manifests are tracked under `scripts/geniusPromptCatalog.ts`; tune prompts only after comparing representative and held-out evaluations, with actual tool/provider acceptance validated separately.

## Prompt integrity 2.0.0

The active model entry points now share a lossless prompt contract. User text is preserved as an exact JSON string, with a bounded advisory reading of common typing mistakes and indexed evidence for restrictions, requirements, corrections, conditions, sequence, and literals. The readable view is never used as execution authority. Quotes, email addresses, URLs, mentions, IDs, dates, numbers, code and formulas stay in the source; the system instruction remains code-owned. Delimiter-like input is encoded rather than deleted. All output schemas, exact-account routing, workspace authorization, record grounding, and signed approval checks remain independent of this layer.

The fast enum classifier uses the entire current request up to 6,000 characters, then routes larger briefs to the full path without a classifier call. Chat, intent arbitration, semantic routing, plan generation, and plan evaluation no longer silently slice the current request at 600–4,000 characters. Specialists can select an exact source span, but ungrounded paraphrases fall back to the existing requirement or source rather than becoming new objectives. The original request remains available to the specialist planner. Existing explicit API and workflow limits still apply; no arbitrary prompt is guaranteed executable.

Mandatory prompt instructions cover exact data, negative constraints, user-requested order, dependency checks, clarification, grounded provider capability, no fabricated completion or approval, and no expansion of authorization even when the user says “force.” Purification is synchronous and uses zero extra model calls. Hints are bounded and optional; the original request is not shortened. Complex literal payloads are kept as written rather than translated or corrected.

Release identifiers: fast router and chat 1.1.0, data assistant 1.3.0, schema proposal 1.2.0, shared integrity and structured generation 2.0.0. The manifest includes the static prompt fingerprints for all ten structured response kinds and both modes. Run the prompt, intent, authority, schema planning, record-set and workflow regression suites before changing these rules. Offline/scripted-model tests verify packet integrity and actual application paths; only live model and provider acceptance tests can establish real-world semantic accuracy and external execution.

Recent user turns are no longer clipped to the first 800 characters. The history budget retains the start and final constraints with an explicit omitted-text marker, while saved chat and current request remain intact. Recovery replies receive the same exact request packet (still text-only, bounded and incapable of executing tools).

### Connection lifecycle and conversation continuity (2026-12-31)

- A chat authorization is now a connection-state change, not a task trigger. The callback returns to the originating workspace/chat. The existing Connect card changes to Connected only on authenticated account status; cards share one in-flight status read and retry briefly if the provider takes time to settle. No model invocation or provider write is triggered by returning from OAuth. The pending request is retained so the user can explicitly say "now" or "continue"; repeated checks reuse existing cards.
- The chat transport retains up to ten recent spoken lines (instead of six) plus bounded work state. Connection-card boilerplate no longer consumes spoken history. The context assembler reserves a bounded portion for recent messages, even when the CRM schema or retrieved memory is large. Server-stored CRM answers/clarifications can be restored and replayed if the browser closed before saving.
- Direct email choices and subsequent provider replies may use exact addresses previously supplied by the user when responding to an unresolved email request. A bare app name, unrelated request, completed action, negative/hypothetical question, or Read Only mode does not authorize a new write. The current provider, exact recipients and email content still appear in the signed review. Native single-recipient sends use individual reviews; MCP direct sends enforce the exact explicit To set when the provider schema supports it.
- The initial MCP function list is a shortlist. Search can return already exposed tool IDs, uses action/object vocabulary including field/property, and permits one bounded false-denial correction from discovered reviewed writes. Provider authorization and schemas are rechecked at approval. Explicit native vs MCP routing remains separate. HubSpot batch receipts require complete distinct contact results; partial or ambiguous responses remain unconfirmed and are never blindly retried.
- Real OAuth and provider side effects require authorized staging accounts. Synthetic provider responses and scripted model calls verify the software paths; they do not establish provider entitlements, model accuracy in all contexts, or support for every restricted tool.
