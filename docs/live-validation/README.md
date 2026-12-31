# Live Gemini validation

Results of running Genius against the real Gemini API (never mocked). Reproduce with `LIVE_GEMINI=1 LIVE_KEYFILE=<file holding the key> npx vitest run tests/live/`.
The default test run skips these. `report.json` has, per test: request, detected intent, tasks, strategy, specialists, operations, semantic evaluation,
approval payload, outcome and per-test model usage; `gemini-calls.json` has every API call (model, latency, tokens, status). No credentials are stored here.
