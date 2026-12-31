# Evaluation of Genius

Made by `scripts/eval-report.mjs` from saved results and the deterministic tests. No model was called to make it.

- **REAL**: answers of the real Gemini models, saved on 19 December 2026. "Accepted way of working" means the strategy was one of those the test allows, often two or three.
- **REAL, UNRELIABLE**: whole conversations on 24 December 2026. Two runs shared one database and the model limit was reached. Read them as a list of things to check again, not as a score.
- **SCRIPTED**: the app's code with canned or no model answers. This is a count of tests that pass, not the accuracy of the model.

All samples are small. None of these percentages is an estimate for real customers.

| Measure | REAL | REAL, UNRELIABLE | SCRIPTED (tests passed) |
|---|---|---|---|
| Task completion | 8/8 (100%) builds applied with every check met; 37/37 (100%) checks | 6/13 (46%) checks in 2 conversations | 30/30 (100%) |
| Tool selection | 22/22 (100%) change or no change; 10/10 (100%) accepted way of working | not measured | 69/69 (100%) |
| Entity resolution | not measured | 1/3 (33%) lookups of one customer | 22/22 (100%) |
| Memory retention | not measured | 1/6 (17%) checks that need earlier turns | 71/71 (100%) |
| Grounded answers | not measured | not measured | 22/22 (100%) |

Plans judged complete by the model's own second look (REAL): 4/8 (50%). The judge is a model too, so this is an opinion, not a check.

Run again after a fix, not counted above: "Make it better (after the clarification fix)" (accepted).

## Time

| What | Result |
|---|---|
| REAL, one model call that succeeded | median 1088 ms, 90th percentile 1811 ms (n = 64; 7 of 71 calls failed) |
| REAL, model time of one build | median 2621 ms, lowest 2123 ms, highest 6578 ms (n = 8) |
| REAL, UNRELIABLE, one message in the app | median 5039 ms, lowest 603 ms, highest 77329 ms (n = 10) |

SCRIPTED time to the answer, with a stand-in model that takes about one second per call (one run each):

| Request | Before | After |
|---|---|---|
| chat | 1076 ms, 1 calls | 1075 ms, 1 calls |
| question | 3305 ms, 2 calls | 1658 ms, 1 calls |
| field | 4740 ms, 3 calls | 2662 ms, 2 calls |
| fields | 4716 ms, 3 calls | 1665 ms, 1 calls |
| build | 4718 ms, 3 calls | 2651 ms, 2 calls |

## Tokens and cost of one task

| What | Result |
|---|---|
| REAL, tokens of one build (in, out and thinking) | median 4100, lowest 3595, highest 6956 (n = 8) |
| REAL, model calls of one build | median 3, lowest 2, highest 5 (n = 8) |
| REAL, UNRELIABLE, tokens of one message in the app | median 6525, lowest 0, highest 61160 (n = 10) |
| Cost of one build | not calculated: no price was given (EVAL_USD_PER_M_IN, EVAL_USD_PER_M_OUT) |

## What was left out

- s2 on 2026-12-24T18:39:17.331Z: cut short by the model limit.
- s3 on 2026-12-24T17:44:36.609Z: stopped: sql: {"message":"duplicate key value violates unique constraint \"crm_records_pkey\""}.
- s6 on 2026-12-24T17:46:20.624Z: stopped: sql: {"message":"duplicate key value violates unique constraint \"crm_records_pkey\""}.
- s7 on 2026-12-24T17:46:27.326Z: stopped: fetch failed.
- 43 of 151 model calls on 24 December failed (16 429, 11 503, 16 no answer in time).
- Checks that failed on 24 December: s2 "found in the same chat"; s2 "found with a typo after a reload"; s5 "built after one approval"; s5 "refinement 1 adds both fields"; s5 "refinement 3: module and link"; s5 "refinement 4: dashboard (Roman Urdu)"; s5 "earlier work kept".
- The scripted run of conversation s3: its stand-in model has no answers for those messages, so it says nothing about Genius.
