#!/usr/bin/env bash
# Time per reply with a scripted model and database of fixed speed (no key, no quota): TRACE=1 MODEL_MS=1000 DB_MS=60 bash tests/live/latency.sh [case ...]
set -euo pipefail
cd "$(dirname "$0")/../.."
export E2E_FAKE_MODEL=1 E2E_BACKEND_PORT="${E2E_BACKEND_PORT:-54341}" E2E_API_PORT="${E2E_API_PORT:-54342}"
bun tests/live/server.ts >/tmp/latency-server.log 2>&1 & api=$!
trap 'kill $api 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -sf "http://127.0.0.1:$E2E_API_PORT/test/usage" >/dev/null && curl -sf -X POST "http://127.0.0.1:$E2E_BACKEND_PORT/auth/v1/token" >/dev/null && break; sleep 1; done
node "${LATENCY_SCRIPT:-tests/live/latency.mjs}" "$@"
