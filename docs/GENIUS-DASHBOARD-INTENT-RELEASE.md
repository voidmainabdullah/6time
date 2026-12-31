# Zedue — Dashboard, Intent & Intelligent Connections Release

Base: `Zedue-Genius-Accuracy-Upgrade.zip` (the previous delivered 166-app tool-discovery and retrieval release). This release does not change the deployed provider or replace Genius's model/planner wholesale.

## Before → after

| Area | Before | After |
|---|---|---|
| Dashboards | Current widget details could be truncated; append-only edits could ignore placement. Legacy prose calculations could be accepted without actual calculation semantics. | Shared dashboards are addressed by exact ID. All 33 advanced catalog keys and 17 standard engine widget kinds have typed validation. Add, edit, resize, move, duplicate, reorder, remove and organize (KPI/visualization/details order) are reviewable operations. Source/module/field IDs, filters, date ranges, groupings and aggregate calculation ASTs use the existing engine. An ambiguous source is not guessed. Dashboard version is pinned to approval; unrelated existing widgets are preserved. |
| Intent | Narrow sales-oriented clause reader and fixed categories; multiple tasks and dependency markers often lost. | Quote/list-aware ordered candidate requirements; English, Roman Urdu, Hindi and Urdu separators; modes and explicit negation/conditional decisions; known requirements cannot be silently dropped by specialist routing. Reuses existing validated proposal, execution and approval graph. |
| Multi-app execution | Conservative four-write bound and repeat-tool rejection, even for different explicitly requested arguments. | Bounded eight reviewed writes, exact action deduplication, verified prerequisite reads, per-step signed approval and provider/account pinning, receipt checks before dependent steps, explicit stop on uncertain failure, final read-only/report pass when requested. Same tool with distinct arguments requires distinct, explicit user requirements and fresh approvals. |
| Thinking/activity | Generic stage labels and final agent list. | Real coarse intent goals and observed step states; compact, expandable live headings; planned is not executed. No raw prompts, private reasoning, provider payloads or arbitrary model output are sent through activity events. Reduced-motion and keyboard behavior respected. |
| Summaries | Dashboard/record page needed a button; repeated manual generation. | Automatic real Genius summary on first stable authorized data, text only, neutral skeleton then blur reveal, transient local cache + durable exact private summary cache. Same snapshot reuses saved result without extra model calls/AI credits; changed readable facts regenerate. Deduplication, bounded concurrency, cooldown, lease-based cross-tab protection and stale-result guards. General memory is not used. |
| Integration requests | Explicit @app path could show connect; natural requests sometimes produced generic errors. | Natural app names and aliases, typed missing-provider cards, inferred supported external-action provider for unnamed tasks (mail, meetings, SMS, payment links, outbound dial, single email deliverability, business contact/company enrichment and explicit US business KYB), exact native/MCP distinction, existing preference when applicable, ambiguity asks, all missing prerequisites surfaced together, no authorization or dispatch before user review. Fully connected unnamed mixed-provider tasks may need provider choice/explicit names before dependent execution. |
| Prompt engineering base | Individual scattered prompt text, partial versioning. | Minimal code-owned prompt definitions, static SHA-256 fingerprints, versioned active classifier/chat/data/schema manifest, snapshot regression and offline multilingual baseline. `DATA_PROMPT_VERSION` 1.2.0 fixes a false native-only capability description. Full prompt tuning intentionally deferred. |

### Independent intent evaluation

Initial independent 32-case holdout (`docs/genius-intent-eval/compound-holdout-32-results.json`) compares the **actual prior** `understand` implementation against the upgraded candidate extraction:

- Exact ordered **task count** cases: 0/27 → 25/27. This is not end-to-end execution correctness or tool selection.
- Request mode cases: 27/28 → 27/28 initially.
- Both applicable checks: 4/32 → 29/32 initially.
- Residuals (weekday recurrence; Roman Urdu verb-final and contrast splitting) were fixed. The same 32 cases now pass 32/32 as a **tuned regression**, not an independent holdout after tuning. Separate 30-case development fixture also passed. Actual semantic selection, argument correctness, clarification across turns, OAuth scopes and provider execution still require live staging evaluation.

### Research and design decisions

- [Anthropic: Building effective agents](https://www.anthropic.com/research/building-effective-agents) — keep simple requests cheap; use routing, explicit chained stages, workers and verification when complexity justifies them. Genius keeps its fast lane and existing execution graph rather than creating an unrestricted new agent.
- [OpenAI: Practical guide to building agents](https://openai.com/business/guides-and-resources/a-practical-guide-to-building-ai-agents/) — separate instructions/tools, guardrails, explicit human review and incremental evaluation. Genius keeps signed approvals and permission enforcement.
- [LLMCompiler](https://arxiv.org/abs/2312.04511) — use dependency graphs and consume prerequisite results before dependent actions. For consequential operations, Genius deliberately sequences signed steps rather than parallel side effects.
- [TaskBench](https://arxiv.org/abs/2311.18760) — evaluate task decomposition, retrieval/selection and arguments separately. This release reports candidate extraction separately from the prior 45-query tool-retrieval benchmark.
- [TaskLAMA](https://arxiv.org/abs/2308.15299) — temporal dependency prediction is difficult even for good models; therefore explicit ordering and runtime prerequisite validation remain deterministic.
- [τ-bench](https://arxiv.org/abs/2406.12045) — success means final verified business state and compliance with the domain policy, not a plausible answer. Tests verify read-back, signed approvals, exact accounts and failure boundaries.
- [OpenAI model optimization](https://developers.openai.com/api/docs/guides/model-optimization) and [Anthropic effective context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) — pin actual prompt versions, establish baselines, measure held-out data, keep variable workspace data separate. This is the foundation for a later prompt-engineering phase, not an accuracy guarantee.

## Architecture

`User message → posture/intent → ordered candidate objectives → scoped real capabilities and provider prerequisites → current schema and data bindings → typed proposal + policy checks → user approval of exact inputs → sequential, bounded execution and verified receipts/read-back → next dependent step / honest blocked or partial outcome`

Live activity is the allowlisted projection of observed pipeline events; no model chain-of-thought is exposed. Local/private dashboards remain private, with an explicit copy-to-workspace route for Genius shared editing. Existing fixed advanced metrics have defined semantics; for user-specified calculations, choose a supported typed source or aggregate calculation rather than labeling arbitrary numbers as profit or conversion.

`Authorized visible summary facts → stable fingerprint + debounce/single flight → authenticated exact-summary cache claim → cached answer (no model or AI credit) OR existing billed read-only Genius generation → save text only for exact lease and permission stamp → display actual answer`. The durable cache uses workspace+actor+resource+SHA-256 digest, rechecks permissions and schema/record versions, bounds retained entries, and expires old entries on subsequent claims. Server RPCs are service-role only. It does not write facts to conversation memory or retain raw snapshots. If the migration is not installed, the in-session cache continues but cross-reload durability is unavailable. Data changes invalidate old generation results; permission changes never silently reuse them.

## Installation / compatibility

One additive SQL migration: `supabase/migrations/1100_genius_summary_cache.sql`. Apply using the project's normal Supabase migration process before deploying the current source to staging for durable caching. Previous migrations are preserved; source includes 42 migration files total. No credentials included; no live deployment, OAuth actions, emails, meetings or payments were made.

The existing approval and execution architecture remains intact. Show only tasks with supported capabilities; unsupported or uncertain live provider operations must stay blocked or explicitly unverified. A local database/fixture model is not evidence of live LLM semantic accuracy, external acceptance or production latency.

## Verification record

- Broad local non-SQL run: **3,505 passed, 3 skipped, 6 initial failures** across 269 files. All six individual failures were addressed and their suites passed focused reruns: exact account/provider approval-preview test now asserts provider and connection metadata as well as arguments (32/32); no-orphan guard now recognizes the used prompt foundation and the offline catalog is in scripts (7/7 with prompt tests); multilingual decomposition preserves original sentence punctuation (32/32 with intent/cross-app checks); concurrent timing fixture passed with sequential worker execution and the Node-only environment can exercise the cross-process budget test without an absent Bun binary (20/20). The broad run is not claimed as a single all-green rerun after these corrections.
- Actual embedded PostgreSQL: dashboard widget approvals, CRM builder/execute and durable summary cache (27 passed, 1 skipped); separate final cache test adds record version and record-level ownership checks (5/5). Server cache hit/no-credit and exact scope fixtures passed; automatic summary component, account/token scope, stale request, cache lease and cooldown tests passed (29/29 combined).
- Real application-stream and signed synthetic provider tests passed for intent and normal/inferred app requests (24/24 final natural/inferred connection tests; 12/12 preceding provider routing checks). Providers are mocked; no external OAuth action, real call, email, payment or production write was used for testing.
- Final source-focused regression after all provider inference and UI fixes: **389/389 tests across 25 files**. Real production client and SSR builds completed; 397 files packed. Broad suite and focused rerun counts overlap and are not added together.
- Compared with the previous accuracy source archive: **1,504 added / 268 removed physical code, test and SQL lines across 64 files**, 74 changed files including documentation. Current full archive: 184,724 physical code/test/SQL lines in 1,480 code files. One new migration; 42 total.
