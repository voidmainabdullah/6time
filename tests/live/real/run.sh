#!/usr/bin/env bash
# The latest local code against the REAL Supabase project, inside new "ZZ Test ..." workspaces only (see guard.mjs).
#   LIVE_TEST_EMAIL=... bash tests/live/real/run.sh                     scripted model
#   LIVE_TEST_EMAIL=... E2E_REAL_MODEL=1 bash tests/live/real/run.sh    a few real Gemini calls
# Each process gets only what it needs: the address of the project goes to the guard and to the read-back, the service-role key to the Genius
# endpoint, the password to the test. Nothing is written to disk but workspace ids and call names (/tmp/live/real).
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${LIVE_TEST_EMAIL:?}"
export LIVE_TEST_EMAIL LIVE_RUN="${LIVE_RUN:-r$(date +%m%d%H%M%S)}" LIVE_GUARD_PORT="${LIVE_GUARD_PORT:-54351}" E2E_API_PORT="${E2E_API_PORT:-54352}" E2E_APP_PORT="${E2E_APP_PORT:-5197}"
export E2E_GUARD="http://127.0.0.1:$LIVE_GUARD_PORT" LIVE_REAL_DIR=/tmp/live/real
export LIVE_REGISTRY="$LIVE_REAL_DIR/$LIVE_RUN.json" LIVE_GUARD_LOG="$LIVE_REAL_DIR/$LIVE_RUN.log"
[ "${E2E_REAL_MODEL:-}" = 1 ] && export LIVE_MAX_CALLS="${LIVE_MAX_CALLS:-15}" LIVE_DIR="$LIVE_REAL_DIR/$LIVE_RUN" || export E2E_FAKE_MODEL=1
mkdir -p "$LIVE_REAL_DIR"
for p in "$LIVE_GUARD_PORT" "$E2E_API_PORT" "$E2E_APP_PORT"; do if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then echo "port $p is in use: another run is active"; exit 3; fi; done
S="node scripts/with-live-secrets.mjs"
$S --only=SUPABASE_URL node tests/live/real/guard.mjs & guard=$!
$S --app-server bun tests/live/server.ts >"$LIVE_REAL_DIR/api.log" 2>&1 & api=$!
$S --only=SUPABASE_ANON_KEY,VITE_SUPABASE_ANON_KEY bash -c "export SUPABASE_URL=$E2E_GUARD VITE_SUPABASE_URL=$E2E_GUARD CLOUDFLARE_INCLUDE_PROCESS_ENV=true; exec bunx vite dev --port $E2E_APP_PORT --host 127.0.0.1 --strictPort" >"$LIVE_REAL_DIR/vite.log" 2>&1 & app=$!
trap 'kill $guard $api $app 2>/dev/null || true' EXIT
for _ in $(seq 90); do curl -sf "$E2E_GUARD/__guard" >/dev/null && curl -sf "http://127.0.0.1:$E2E_API_PORT/test/usage" >/dev/null && curl -sf "http://127.0.0.1:$E2E_APP_PORT/login" >/dev/null && break; sleep 1; done
code=0
$S --only=SUPABASE_URL,SUPABASE_ANON_KEY,TEST_SUPABASE_PASSWORD node "${E2E_SCRIPT:-tests/live/real/persistence.mjs}" "$@" || code=$?
$S --only=SUPABASE_ANON_KEY,TEST_SUPABASE_PASSWORD node tests/live/real/cleanup.mjs || code=4
exit $code
