#!/usr/bin/env bash
# Real Gemini + the real app in a browser, on a SYNTHETIC database (in-memory Postgres with every migration). Never the live project.
#   LIVE_BUDGET=name LIVE_MAX_CALLS=150 node scripts/with-live-secrets.mjs --only=GEMINI_API_KEY bash tests/live/run.sh [scenario ...]
#   E2E_FAKE_MODEL=1 bash tests/live/run.sh [scenario ...]     the runner itself with a scripted model, no key
# The key reaches the endpoint process only: the app's own dev server starts without it.
# One run at a time per set of ports. The lock belongs to this process and ends with it, however it ends; servers a killed run left behind are
# recognised by the process numbers it wrote down and stopped.
set -euo pipefail
cd "$(dirname "$0")/../.."
export E2E_BACKEND_PORT="${E2E_BACKEND_PORT:-54331}" E2E_API_PORT="${E2E_API_PORT:-54332}" E2E_APP_PORT="${E2E_APP_PORT:-5198}"
# scripted answers never land in the results of the real model
[ "${E2E_FAKE_MODEL:-}" = 1 ] && export LIVE_DIR="${LIVE_DIR:-/tmp/live/fake}"
mkdir -p /tmp/live
LOCK="/tmp/live/run-$E2E_BACKEND_PORT.lock"
exec 9>>"$LOCK"
flock -n 9 || { echo "another run is active ($LOCK)"; exit 3; }
for pid in $(cat "$LOCK" 2>/dev/null); do
  if tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -Eq 'tests/live/server\.ts|vite'; then echo "stopping $pid, left by a run that was killed"; kill "$pid" 2>/dev/null || true; sleep 1; fi
done
: >"$LOCK"
for port in "$E2E_BACKEND_PORT" "$E2E_API_PORT" "$E2E_APP_PORT"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "port $port is used by something else"; exit 3; fi
done
bun tests/live/server.ts 9>&- & api=$!
(
  unset GEMINI_API_KEY
  export VITE_SUPABASE_URL="http://127.0.0.1:$E2E_BACKEND_PORT" SUPABASE_URL="http://127.0.0.1:$E2E_BACKEND_PORT" VITE_SUPABASE_ANON_KEY=synthetic-anon SUPABASE_ANON_KEY=synthetic-anon
  export SUPABASE_SERVICE_ROLE_KEY=synthetic-service EXECUTION_SIGNING_SECRET=live-test-signing-secret-0123456789abcdef CLOUDFLARE_INCLUDE_PROCESS_ENV=true
  exec bunx vite dev --port "$E2E_APP_PORT" --host 127.0.0.1 --strictPort >/tmp/live-vite.log 2>&1
) 9>&- & app=$!
echo "$api $app" >"$LOCK"
trap 'kill $api $app 2>/dev/null || true' EXIT
for _ in $(seq 120); do curl -sf -X POST "http://127.0.0.1:$E2E_BACKEND_PORT/auth/v1/token" >/dev/null && curl -sf "http://127.0.0.1:$E2E_API_PORT/test/usage" >/dev/null && curl -sf "http://127.0.0.1:$E2E_APP_PORT/login" >/dev/null && break; sleep 1; done
env -u GEMINI_API_KEY node "${E2E_SCRIPT:-tests/live/scenarios.e2e.mjs}" "$@" 9>&-
