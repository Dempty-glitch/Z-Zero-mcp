#!/usr/bin/env bash
# Agent Deal channel tests for the MCP (package 2: search_deals; package 3: deal orders).
#   npm run test:agent-deal            # builds, then runs this
#   bash tests/agent-deal/run.sh       # this tree (build first)
# Same box as the wave-M tests: sandbox-exec with all outbound network denied except
# loopback, a fake HOME, the fake Z-ZERO API and the local sites of tests/audit-wave-m/harness.
# The deal-order tests drive real Chromium (the Playwright cache) against a local checkout page.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
HARNESS="$REPO/tests/audit-wave-m/harness"
export ZZ_TARGET="$(cd "${ZZ_TARGET:-$REPO}" && pwd)"
NODE="${NODE:-node}"
PROFILE='(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))'
cd "$REPO"
exec sandbox-exec -p "$PROFILE" "$NODE" \
  --import "$HARNESS/net-guard.mjs" --import "$HARNESS/hooks.mjs" \
  --test --test-concurrency=1 "$HERE"/*.test.mjs
