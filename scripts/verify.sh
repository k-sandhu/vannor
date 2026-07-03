#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# AML Platform fast gate (the /verify gate) — Linux/macOS/WSL companion to
# scripts/verify.ps1. Chains: smoke -> gateway unit tests (uv) -> UI unit tests
# (vitest) -> docker compose config. Seconds-to-minutes, no running stack.
#
#   scripts/verify.sh              # full fast gate
#   scripts/verify.sh --skip-ui    # skip vitest (e.g. no node_modules)
#   scripts/verify.sh --skip-compose
#
# CI runs the same four stages (.github/workflows/ci.yml), so "green locally"
# predicts "green in CI". The slower LIVE gate is separate (see CONTRIBUTING.md).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SKIP_UI=0
SKIP_COMPOSE=0
for a in "$@"; do
  case "$a" in
    --skip-ui) SKIP_UI=1 ;;
    --skip-compose) SKIP_COMPOSE=1 ;;
  esac
done

# Stage results tracked in plain variables (bash 3.2 compatible — stock macOS
# bash has no associative arrays). Stage names sanitize '-' -> '_' for the var.
result_set() { eval "RESULT_${1//-/_}=\"$2\""; }
result_get() { eval "printf '%s' \"\${RESULT_${1//-/_}:-}\""; }

run_stage() { # name, command...
  local name="$1"; shift
  echo ""
  echo "=== $name ==="
  if "$@"; then result_set "$name" 0; echo "--- $name OK ---"
  else local rc=$?; result_set "$name" "$rc"; echo "--- $name FAILED (exit $rc) ---"; fi
}

# 1. smoke (structural invariants). smoke.ps1 is single-sourced and runs under
#    pwsh on every platform (CI uses pwsh on ubuntu). Skip cleanly if pwsh absent.
if command -v pwsh >/dev/null 2>&1; then
  run_stage smoke pwsh -NoProfile -File "$ROOT/tests/smoke/smoke.ps1"
elif command -v powershell >/dev/null 2>&1; then
  run_stage smoke powershell -NoProfile -File "$ROOT/tests/smoke/smoke.ps1"
else
  echo ""; echo "=== smoke (skipped: PowerShell not found; install pwsh to run structural smoke) ==="
  result_set smoke skip
fi

# 2. gateway unit tests
if command -v uv >/dev/null 2>&1; then
  run_stage gateway-pytest bash -c "cd '$ROOT/services/gateway' && uv run pytest -q"
else
  echo ""; echo "=== gateway-pytest FAILED: uv not found on PATH ==="; result_set gateway-pytest 1
fi

# 3. UI unit tests
if [ "$SKIP_UI" = "1" ]; then
  echo ""; echo "=== ui-vitest (skipped) ==="; result_set ui-vitest skip
elif [ ! -d "$ROOT/apps/analyst_ui/node_modules" ]; then
  echo ""; echo "=== ui-vitest (skipped: node_modules missing — run npm install) ==="; result_set ui-vitest skip
else
  run_stage ui-vitest bash -c "cd '$ROOT/apps/analyst_ui' && npm test --silent"
fi

# 4. compose validates (--quiet: no resolved values in logs)
if [ "$SKIP_COMPOSE" = "1" ]; then
  echo ""; echo "=== compose-config (skipped) ==="; result_set compose-config skip
elif command -v docker >/dev/null 2>&1; then
  run_stage compose-config docker compose config --quiet
else
  echo ""; echo "=== compose-config FAILED: docker not found on PATH ==="; result_set compose-config 1
fi

echo ""
echo "======== /verify summary ========"
failed=0
for k in smoke gateway-pytest ui-vitest compose-config; do
  v="$(result_get "$k")"
  if [ "$v" = "skip" ]; then printf "  %-16s SKIP\n" "$k"
  elif [ "$v" = "0" ]; then printf "  %-16s PASS\n" "$k"
  elif [ -n "$v" ]; then printf "  %-16s FAIL (exit %s)\n" "$k" "$v"; failed=$((failed+1))
  fi
done
if [ "$failed" -eq 0 ]; then echo ""; echo "/verify PASS"; exit 0
else echo ""; echo "/verify FAIL - $failed stage(s) failed"; exit 1; fi
