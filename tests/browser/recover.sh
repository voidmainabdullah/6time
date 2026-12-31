#!/usr/bin/env bash
# Records the published version left in people's browsers: bash tests/browser/recover.sh [tag of the published version]
set -euo pipefail
cd "$(dirname "$0")/../.."
OLD="${1:-restore-genius-round3}"
export OLD_DIR=/tmp/zedue-published BACKEND_PORT="${BACKEND_PORT:-54361}" APP_PORT="${APP_PORT:-5196}"
export VITE_SUPABASE_URL="http://127.0.0.1:$BACKEND_PORT" SUPABASE_URL="http://127.0.0.1:$BACKEND_PORT"
export VITE_SUPABASE_ANON_KEY=synthetic-anon SUPABASE_ANON_KEY=synthetic-anon SUPABASE_SERVICE_ROLE_KEY=synthetic-service
export EXECUTION_SIGNING_SECRET=browser-test-signing-secret-0123456789abcdef CLOUDFLARE_INCLUDE_PROCESS_ENV=true
unset GEMINI_API_KEY || true
rm -rf "$OLD_DIR"; git worktree prune
git worktree add --detach "$OLD_DIR" "$OLD" >/dev/null 2>&1
ln -s "$PWD/node_modules" "$OLD_DIR/node_modules"
bun tests/browser/backend.ts & backend=$!
trap 'kill $backend 2>/dev/null || true; rm -f "$OLD_DIR/node_modules"; git worktree remove --force "$OLD_DIR" 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -sf -X POST "$SUPABASE_URL/auth/v1/token" >/dev/null && break; sleep 1; done
node tests/browser/recover.mjs
