# Offline sales workflow: status (first slice)

Checkpoint: git tag `pre-offline-workflow` (commit c70aef1). Nothing is deployed or enabled.

## Done and tested
- `src/genius/salesRule/core.ts` + `tests/sales-rule-core.test.ts` (9 tests): exact decimal threshold, currency and
  activation exclusions, 15-minute settle window, two-contact review, fair rotation, stable per-effect keys,
  next business day, non-overlapping 18:00 report windows (incl. DST), distinct tallies and corrections.

## Not done (each is a real gap, none is simulated)
1. Planner decision contract (answer/inspect/clarify/propose/blocked) and the clarification flow.
2. Simulation with local providers; the single chat approval card for a recurring rule.
3. Standing grant storage, immutable revisions, grant-redeeming executor, revocation. Needs a forward SQL migration (next number 1060).
4. HubSpot trigger discovery (webhook signature check or labelled polling with watermarks).
5. Atomic schedule claim + enqueue (`zedue_schedule_claim` vs `tickSchedules`): crash not yet reproduced.
6. Daily report job, Workflows page controls, default-off rollout switch.
7. Real two-account isolation test, 100x redelivery, crash-matrix and live evals.
Cron: `/api/queue-drain` needs `Authorization: Bearer CRON_SECRET` from an external scheduler; nothing in this app wakes it.
