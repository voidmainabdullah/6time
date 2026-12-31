# ADR-001: Unified Genius Orchestrator

Status: **Accepted, phases 0 to 3 implemented; phases 4 to 6 open.** Every Genius request enters one server-side orchestrator, `runTurn`.
Legacy pipelines are adapters behind a capability registry. No new agents until the bypass-path count is zero.

## Entry and layout

```
browser ──POST /api/genius/turn──▶ routes/api.genius.turn.ts            (the only call site of handleTurn)
                                     └▶ server/genius/turn.ts           (the only call site of runTurn; builds the registry)
                                          └▶ genius/turn/runTurn.ts     admit → route → assemble context → gate → claim → run → verify → close
```

| File | Role |
|---|---|
| `src/genius/turn/contracts.ts` | `TurnEnvelope` (no client turn id), `Capability`, `TurnEvent`, effects, approval modes |
| `src/genius/turn/registry.ts` | the one place capabilities are registered; at most 20 visible per route |
| `src/genius/turn/router.ts` | deterministic routing into six kinds, rules first, no model call |
| `src/genius/turn/context.ts` | `ContextAssembler`: token budget, schema snapshot, permission filter before the model sees anything |
| `src/genius/turn/policy.ts` | policy gate: default deny, forbid overrides permit, system principals can never write or approve. `authorize()` is the seam for Cedar |
| `src/genius/turn/idempotency.ts` + `supabase/migrations/0950_*.sql` | idempotency keys backed by a unique constraint; failed steps and dead workers' claims (5 min) can be taken over, done steps never re-run |
| `src/genius/turn/telemetry.ts` | one trace per turn, W3C `traceparent` honoured, all attribute names in one module |
| `src/server/genius/turn.ts` | adapters: `studio.*`, `crm.*`, `specialist.*`, `mcp.*` wrap the existing handlers unchanged |

## Audit gaps

| # | Finding | Status | Evidence |
|---|---|---|---|
| 1 | LangGraph graph with durable checkpointer | Done (already durable) | `RpcCheckpointSaver` stores checkpoints in Postgres through RPCs and works in a Worker; `tests/sql/graph-checkpoints.test.ts` proves a pending approval survives a restart; `studio.decide` resumes the same thread |
| 2 | Server path behind a client flag | Done | `genius.serverExecution` flag retired; `turn.id` is server-issued and returned on every response (`x-turn-id` for streams) |
| 3 | `runTurn` had no call site | Done | the old function is `runChatTurn` (a building block); the new `runTurn` has exactly one call site, asserted in `tests/genius-turn-architecture.test.ts` |
| 4 | Separate Studio pipeline | Adapter done, internals open | `studio.propose/approve/decide/status/cancel/generate`; `/api/genius-generate` and `/api/genius-execute` are deleted. `stores/studioStore.ts` still imports `runGenius` (tracked, list may only shrink) |
| 5 | Separate CRM assistant | Done | `crm.ask/tool/plan` behind the gate; `/api/genius-data` deleted |
| 6 | Store routing and legacy fallback | Fallback removed; routing branches open | an unreachable server is a visible, retryable error and never runs locally; reads retry once (`retryRead`). Routing branches in `studioStore` remain |
| 7 | Shared context | Done | `ContextAssembler` builds history, schema block and flags; capabilities receive it |
| 8 | Recovery and tracing | Done at turn level | one trace per turn, idempotency keys, `compensate` on a failed read-back. Fault injection at 100 kills is open (needs the Phase 6 job engine) |

## Bypass-path count

The measured metric. `tests/genius-turn-architecture.test.ts` fails CI if it grows.

| Path | Counts as bypass? |
|---|---|
| `/api/genius-execute`, `-data`, `-generate`, `-specialist`, `-mcp` | Was 5, now **0** (routes deleted, test asserts no client call) |
| Browser fallback to the local builder after a server failure | Was 1, now **0** |
| `stores/studioStore.ts` runtime import of `genius/service/run` (local draft preview, now only a fallback) | **0 bypasses, 1 named exception.** Refining the open design runs on the server as `studio.refine` (stored draft, model call, six-stage validation, bounded repair, salvage); the browser refines locally only when the server has no draft and could not be given one. Fresh builds, changes and conversation are decided by the server. Drafts are mirrored to the server (`0960_genius_drafts.sql`). Exit: port config rebuild, validation and the repair loop to the server, run both paths side by side, then delete the local path. Parity so far (`tests/genius-refine-parity.test.ts`): the same model answers give the same outcome on both for a valid design, a repaired one, a model question and a model failure. Still local-only, so the path stays: answers to clarifying questions (no `answers` input on `studio.refine`), targeted fragment repair, the requirements brief, cancel (no abort signal), and every non-refine use of `runGenius` (server execution off, clarification rounds, a selection with no open draft) |
| `/api/genius-runs` (machine identity) | No. It only executes actions a person approved by plan hash; it never plans or calls a model. Asserted by test |
| `/api/ai-prefetch`, `/api/ai-memory` | No. Memory warm-up and owner health, no task execution |

## Open items

1. Phase 4: OpenFeature shadow mode and per-tenant ramp. Needs production traffic.
2. Phase 5: delete `service/run` from the store and move the remaining routing into `/turn`; 14 clean days at bypass count 1 → 0.
3. Phase 6: webhook and schedule intake as a `system` principal (the gate already refuses its writes), job engine spike, dead-letter queue.
4. Cedar behind `authorize()`, promptfoo trajectory evals in CI, a 150+ utterance corpus from real logs (`tests/fixtures/genius-turn-corpus.ts` holds a 46-utterance seed, 46/46 on write intent).
5. Apply migration `0950_genius_turn_idempotency.sql` on the Supabase project. Without the service-role key the server uses an in-process store (single instance only).

## Agent runtime (`src/genius/agents`, migration `0980_genius_agents.sql`)

Agents are non-human principals (`kind: 'agent'`) that go through the same `runTurn` and gate. They read and propose; a person approves any change.

| Capability | Where |
|---|---|
| Independent identities | `genius_agents`: own id (`agent:<id>`), owner, capability allow-list (the gate's `agent-allowlist` rule refuses anything else), limits. Created by a person through `agent.create` |
| Inbox and messaging | `genius_agent_messages`: idempotent send, 2-minute leases, retry with backoff, dead-letter after 5. A finished task posts a `result` to a sending agent's inbox (agent-to-agent without agent writes) |
| Heartbeat and health | `health.ts`: healthy, degraded, stale (90 s), dead (300 s), inactive. Beats on every delivery and tick |
| Wake-up and lifecycle | `lifecycle.ts` state machine (8 states), applied as compare-and-set so two workers cannot wake one agent; wake on mail, sleep after idle time |
| Persistent execution history | `genius_agent_runs`: per message, with turn id, capability, status, error; `agent.status` shows the latest 10 |
| Supervisor and resources | `supervisor.ts`: hourly turn budget, concurrency cap, restart budget with exponential backoff, quarantine when spent, failed on lost heartbeat. Runs on each `/api/queue-drain` call |

People manage agents with `agent.create`, `agent.send`, `agent.status`, `agent.list` and `agent.control` (stop, start, release from quarantine).

## Unified durable execution (`src/genius/exec`, migration `0990_genius_executions.sql`)

Every runtime is an Execution with one lifecycle (`queued, running, paused, succeeded, failed, cancelled, timed_out`), one append-only journal and one recovery pass.

| Piece | Where |
|---|---|
| Lifecycle manager | `manager.ts`: begin-or-resume per (kind, ref), lease, global deadline per kind, bounded retry, cooperative pause and cancel at checkpoints |
| Universal checkpointing | `ctx.checkpoint(data)` for every kind; a resumed run starts from it |
| Worker-crash recovery | `store.sweep()` (SQL `zedue_exec_sweep`): lapsed lease -> queued for another attempt, or failed when attempts are spent; past deadline -> timed_out. Run on each `/api/queue-drain` |
| Saga and compensation | `saga.ts`: checkpointed after every step, retries with backoff, dependents wait and continue when a step recovers, bounded replan, reverse-order compensation exactly once (itself resumable), cancel rolls back |
| Execution journal and replay | `reducer.ts`: `replay` re-derives state from events, `verifyJournal` names every disagreement; `exec.journal` shows it |
| Scheduled workflows | `schedule.ts`: durable, a missed period runs once, delivery id per slot; runs through intake as the owner's system principal |
| Control | `exec.control`: pause, cancel, resume on any kind |
| Fault injection | `tests/genius-fault-injection.test.ts`: 100 random kills each for saga, saga rollback (including kills inside compensation), intake and agents; zero duplicate effects |

Journaled runtimes today: turns, intake deliveries and agent runs. A turn is journaled but not resumed (the client retries; the plan hash is the idempotency key). The LangGraph graph run keeps its own checkpointer and is not yet written into this journal (kind `graph` is reserved).

Live verification: `APP_URL=... CRON_SECRET=... node scripts/genius-recovery-check.mjs` runs the recovery pass on a deployment and exits non-zero if anything is stuck.

### Durable execution, second pass

| Item | Where |
|---|---|
| Saga over the real CRM | `src/server/genius/atomic.ts`: an approved plan runs all-or-nothing (`atomic: true` on approve/decide, or `GENIUS_ATOMIC_PLANS=1` for the default). Every step still goes through the grant path; the saga adds reverse-order rollback of only what the run created (existence is recorded BEFORE each effect, so a worker that dies right after writing still rolls back correctly). A plan containing `field.delete` is refused up front (not reversible here). Nothing unapproved is ever executed: after a rollback the existing repair PROPOSAL still needs its own approval |
| LangGraph checkpoints in the journal | `graphJournal.ts`: every checkpoint is a journal entry and renews the lease; a thread's lifecycle maps to execution states (awaiting approval = paused, applying = running, applied = succeeded, failed = failed, rejected = cancelled) by legal paths only |
| Interrupted turns resume | A client `requestId` makes a retry replay a finished run (no second model call, no second bill). A turn whose worker died is re-run from its stored request, but only as a read-only system principal for the same person; if it needed to write, the gate refuses and it ends failed (the person retries) |
| After a failure | Steps are classified: conflicts, timeouts and 5xx are retried with backoff; permission and validation failures are not. Saga-level replacement steps are stored as specs (a model answer is not repeatable) and rebuilt on resume |
| Multi-hour | A saga advances one time slice per scheduler tick (checkpoint, yield without spending an attempt); a running step heartbeats its lease; the sweep recovers dead workers; deadlines up to 8 h. Verified in simulation: 600 steps over ten hours with kills, each step applied once |
| Machine execution | `repoFor` now acts as the approving user through the auth admin API (works with Supabase's new JWT signing keys); the legacy JWT secret is only a fallback |

### Latency: intent-driven lazy hydration and the fast lane

A simple conversational turn used to cost ~15 s because every turn, whatever it was, paid for everything first: a workspace lookup and a full schema snapshot, a rule-based gate plus extra model calls to arbitrate intent and route, then a tool-and-memory-and-MCP answer from a model run with thinking on, with a retry chain behind it.

| Step | Now |
|---|---|
| Route before hydrate | Rules first, then one model call. `src/server/genius/chatLane.ts` `ruleLane` runs the existing conversation gate (no model call): a message it is sure is conversation (a greeting, a general question, asking for ideas) and that points at nothing in the workspace (no "my/our", no "the deals", no data question) is CHAT at once. Everything else goes to `src/server/ai/fast.ts` `classifyIntent`: ONE model call on the raw message plus the last two lines. A one-word enum (`CHAT`, `READ`, `MUTATE`), no tools, no workspace, thinking at its minimum for the model family, 8 output tokens, a prompt under 700 characters, one short try (2.5 s). If it cannot answer in time, `fallbackLane` lets plain conversation still take CHAT and sends everything else to the full path. The rules never route to a write: a wrong guess can only make a turn slower |
| CHAT: zero hydration | `src/server/genius/fastPath.ts`: no membership lookup, no schema snapshot, no memory, no tools, no journal write before the answer, and the execution binding (`turn.ts`: planner, executor, graph, MCP, specialists) is not even loaded; it is imported lazily by the full path only. CHAT still goes through `runTurn` (the gate, the trace) against a registry holding only `chat.reply` (`chatLane.ts`), and streams from the fast model. The journal entry is written after the last token |
| Memory and retrieved context | `src/genius/turn/memory.ts` `retrieveTurnMemory`, called once in `handleTurn` for every free-text READ / MUTATE / FULL turn, after membership is verified and in parallel with the schema snapshot: one bounded MemStrata query (800 ms), filtered to this workspace and to the modules the request names. The facts enter the ContextAssembler as one `memory` source (wrapped as data, permission-checked, budgeted) and are handed to the planner, which no longer queries the ledger itself. Optional: no `SUPABASE_SERVICE_ROLE_KEY`, a slow ledger or a failing one leave the turn running on the schema alone, and the turn's context records `memory:disabled` / `memory:timeout` / `memory:unavailable` |
| First token | Server-sent events from the fast model with thinking minimal; a model that sends nothing within 4 s is dropped for the next one, only before any text is shown |
| READ / MUTATE | Hydrate then, and only then: the full path as before, with heartbeats on the stream so a slow answer is not mistaken for a dead one |
| Client | `turnStream`: newline-delimited events (`route`, `delta`, `done` or `result`, `error`). The browser sends the raw message and lets the server decide; the old browser-side keyword routing only runs if the server could not decide |

Measure it: the `route` event carries the router's time and the stream reports the first-token time (`firstTokenMs` in the `done` payload). The tests pin the shape (no tools, no thinking above minimal, the small prompt, zero workspace reads on CHAT) and a first token well under 500 ms with the model stubbed, so a regression that reintroduces hydration before routing fails CI. Real model latency depends on the model and the region, and has to be read from the live numbers.
