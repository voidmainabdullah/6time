#!/usr/bin/env bash
# Every kind of operation, from the message to the database, in a browser with a scripted model (no key, no quota): bash tests/browser/ops.sh [kind ...]
set -euo pipefail
cd "$(dirname "$0")/../.."
E2E_FAKE_MODEL=1 E2E_SCRIPT="${E2E_SCRIPT:-tests/browser/ops.mjs}" exec bash tests/live/run.sh "$@"
