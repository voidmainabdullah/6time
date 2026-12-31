#!/usr/bin/env bash
# Browser tests for Genius on synthetic data: the real app and Worker, a throwaway Postgres (PGlite) with every migration, no model key.
#   PLAYWRIGHT_FROM: a package.json from which `playwright` resolves (it is not a dependency of the app)
set -euo pipefail
cd "$(dirname "$0")/../.."
export BACKEND_PORT="${BACKEND_PORT:-54329}" APP_PORT="${APP_PORT:-5199}"
export VITE_SUPABASE_URL="http://127.0.0.1:$BACKEND_PORT" SUPABASE_URL="http://127.0.0.1:$BACKEND_PORT"
export VITE_SUPABASE_ANON_KEY=synthetic-anon SUPABASE_ANON_KEY=synthetic-anon SUPABASE_SERVICE_ROLE_KEY=synthetic-service
export EXECUTION_SIGNING_SECRET=browser-test-signing-secret-0123456789abcdef CLOUDFLARE_INCLUDE_PROCESS_ENV=true
unset GEMINI_API_KEY || true
bun tests/browser/backend.ts & backend=$!
bunx vite dev --port "$APP_PORT" --host 127.0.0.1 --strictPort & app=$!
trap 'kill $backend $app 2>/dev/null || true' EXIT
for _ in $(seq 120); do curl -sf -X POST "$SUPABASE_URL/auth/v1/token" >/dev/null && curl -sf "http://127.0.0.1:$APP_PORT/login" >/dev/null && break; sleep 1; done
node "tests/browser/${SCRIPT:-genius.e2e.mjs}"
