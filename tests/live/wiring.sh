#!/usr/bin/env bash
# Schedules, agents, webhooks and outside tools through the real endpoints with local stand-ins (no key, no quota): bash tests/live/wiring.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
export E2E_FAKE_MODEL=1 E2E_BACKEND_PORT="${E2E_BACKEND_PORT:-54351}" E2E_API_PORT="${E2E_API_PORT:-54352}"
bun tests/live/server.ts >/tmp/wiring-server.log 2>&1 & api=$!
trap 'kill $api 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -sf "http://127.0.0.1:$E2E_API_PORT/test/usage" >/dev/null && curl -sf -X POST "http://127.0.0.1:$E2E_BACKEND_PORT/auth/v1/token" >/dev/null && break; sleep 1; done
node tests/live/wiring.mjs
