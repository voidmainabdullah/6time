# Genius action/tool retrieval improvement — 2026-12-30

## Before / After
The prior tool audit proved discovery and mock dispatch by exact ID, not prediction from natural language. This revision targets which eligible connected actions Genius sees before its existing model chooses and confirms an action. It does not replace the intelligence model, planner, account isolation, schema validation or approval system.

- Before: generic overlapping words and broad aliases ranked tool candidates, sometimes promoting irrelevant or opposite actions. After: normalized Unicode tokens, weighted action and entity features, bounded description matches, exact-ID precedence when positively requested, and explicit negation-aware exclusion. English, Roman Urdu, Urdu script and Devanagari lexical mappings are supported; this is not a general multilingual language model.
- Before: multi-step requests could favor one clause, and zero-score tools could appear as initial choices. After: positive compound clauses interleave shortlists, irrelevant zero-score tools are omitted, and the authenticated app remains searchable even without an initial match. Initial provider-scoped shortlist budget is bounded to 40 tools (up to eight selected providers), later scoped exact-ID search to 12. Negated exact IDs stay excluded; literal segments inside exact IDs (such as NO_SHOW or MAT) are not mistaken for user-language negation.
- Before: capability retrieval and confidence were conflated. After: existing connection selection and exact account bindings remain intact; explicit provider selection, ambiguity clarification, model-compatible schemas, protected fields and signed writes remain authoritative. Ranking is not permission or an approval decision.

## Independent evaluation
The root held an initial 52 prompts separately from implementation; the first upgrade improved only slightly. General failure classes were used to revise the algorithm. A second independent 45-prompt set was then authored and held blind until rank implementation froze. It covers ordinary and multi-app instructions, English and mixed-language requests, and no-send/read-only distinctions. The final benchmark filters upgraded zero-score candidates, so rank zero is absent rather than an artificial hit. Expected IDs were matched against the previous exhaustive audit's allowed mock-dispatched tools. All app-document distractors and a separate policy-eligible subset were scored. User-provided sensitive data is absent; prompts and IDs are synthetic.

| Independent 45-case app-scoped benchmark | Before | After |
|---|---:|---:|
| All documented current-tool distractors: Top 1 | 19/45 (42.2%) | 28/45 (62.2%) |
| All documented: Top 5 | 32/45 (71.1%) | 38/45 (84.4%) |
| All documented: Top 12 | 38/45 (84.4%) | 41/45 (91.1%) |
| All documented MRR | 0.569 | 0.730 |
| Policy-eligible: Top 1 | 25/45 (55.6%) | 32/45 (71.1%) |
| Policy-eligible: Top 5 | 36/45 (80.0%) | 40/45 (88.9%) |
| Policy-eligible: Top 12 | 40/45 (88.9%) | 43/45 (95.6%) |
| Policy-eligible: all expected actions in top 12 | 39/45 (86.7%) | 42/45 (93.3%) |
| Policy-eligible MRR | 0.676 | 0.799 |

Top-k means at least one expected tool appears in the first k ranked candidates; for multi-step coverage consult “all expected”. MRR is mean reciprocal rank of first relevant returned tool. A shortlist hit is not proof that the live LLM selects it, fills correct parameters or completes a provider action. The sample is a practical regression/holdout, not a statistical production accuracy guarantee.

A ten-query all-166-app eligible-pool stress benchmark is separate from the 45 app-scoped holdout. The global test intentionally ranks a large corpus rather than the actual app-scoped runtime, and uses a 120-second total benchmark timeout; do not infer production latency from this run.

## Research and method
See [ToolRet](https://arxiv.org/abs/2503.01763) for evaluating large heterogeneous tool corpora rather than manually pre-annotated small pools, and [GRETEL](https://arxiv.org/abs/2510.17843) for the distinction between semantic relevance and functional viability. These papers motivated the evaluation and architecture, not the measured Zedue results or a claim to have reproduced those models. No extra paid model, embeddings service, remote API or credentials were used.

Reproduce with public snapshots regenerated as described in `docs/composio-audit/verification-method.md`, then run `GENIUS_RETRIEVAL_CASES=docs/genius-tool-retrieval-eval/independent-holdout-45.json GENIUS_RETRIEVAL_ELIGIBLE=1 ./node_modules/.bin/vitest run --silent=false tests/genius-tool-retrieval-benchmark.test.ts`. Omit `GENIUS_RETRIEVAL_ELIGIBLE=1` for all documented distractors; the global stress file additionally needs `--testTimeout=120000`. Detailed per-prompt outputs are in `docs/genius-tool-retrieval-eval/`.

## Limitations
Explicit provider selection or a single connected native/MCP option is still needed when scope is ambiguous, particularly generic non-email or non-meeting requests. This is safer than guessing between CRM workspace and external app accounts. Exact IDs and user approval remain guarded. The final live model can make mistakes even with an accurate shortlist; production semantic prediction requires a separate authorized live-model benchmark on representative synthetic interactions, verifying correct tool and arguments, refusal/clarification, multi-step dependencies and no unapproved writes. No live provider action or deployment occurred.

## Final large-catalogue stress result
All-166-app policy-eligible pool, 10 independent synthetic prompts: top 1: 2/10 → 8/10; top 5 and top 12: 6/10 → 9/10; MRR: 0.387 → 0.858. Final run exit 0; this deliberately unscoped stress test is not the normal production retrieval path or a latency claim.

## Deterministic functional safety evidence (not live prediction)
- `tests/genius-provider-routing.test.ts`: explicit native/MCP Gmail/Google Meet/Calendar, actual connected readiness fixture, sole compatible provider, disconnected/ambiguous accounts fail closed, fabricated native send rejected when MCP selected.
- `tests/genius-composio.test.ts`: pinned connection and exact declared ID, unapproved write denial, signed one-time mock dispatch, unrelated/blocked/missing ID does not substitute.
- `tests/genius-cross-app-continuation.test.ts`: read-to-write continuation, separate approvals, disconnected and Discuss Only no dispatch; `tests/genius-chat-actions.test.ts` explicit Roman Urdu cancellation.
- `tests/genius-email-apps.test.ts` and `tests/genius-scheduling-apps.test.ts`: schema/parameter bounds, date/timezone, approval and receipt tests. `tests/genius-record-provider-binding.test.ts`: exact record/provider/recipient binding and acceptance.
- `tests/genius-tool-retrieval.test.ts`: new negation, exact-ID literal collision, multilingual and compound-clause controls, no irrelevant initial tool exposure, bounded scope.

Final current-source tool census rerun: 166 apps, 23,567 exact documented IDs, zero coverage gaps; 14,522 current mock dispatches unchanged (6,828 reads, 7,694 signed writes). All earlier blocked/unverified outcome totals unchanged. Refreshed discovery/verification files and per-ID CSV reflect current source. Final targeted regression 442/442 across 24 files; Vite client/server build passed. No real provider dispatch.

Code/test source delta relative to the previous exhaustive audit ZIP: 7 changed files, +253/-44 lines; no migrations added (41 total). The release includes this benchmark report and reproducibility fixtures in addition to the prior audited source.
Project-wide final `tsc --noEmit`: exit 0, zero diagnostics. Both exhaustive audit strata and independent benchmark runs exited 0. The production build retains existing non-fatal chunking warnings. No source change followed these tests (only release documentation and evidence packaging).
