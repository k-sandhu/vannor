<#
.SYNOPSIS
  AML Platform fast gate (the /verify gate). Run on every change.

  Chains: smoke -> gateway unit tests (uv) -> UI unit tests (vitest) ->
  docker compose config --quiet. Seconds, not minutes - no stack required.
  The slower LIVE gate (real HTTP against a running stack) is separate:
  see services/gateway/tests/test_integration.py and the /verify-live command.

.EXAMPLE
  ./scripts/verify.ps1            # full fast gate
  ./scripts/verify.ps1 -SkipUi    # skip vitest (e.g. node_modules broken under OneDrive)

.NOTES
  CI runs this same chain so "green locally" predicts "green in CI".
#>
[CmdletBinding()]
param(
  [switch]$SkipUi,
  [switch]$SkipCompose
)

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$results = [ordered]@{}

function Invoke-Stage([string]$name, [scriptblock]$body) {
  Write-Host "`n=== $name ===" -ForegroundColor Cyan
  & $body
  $code = $LASTEXITCODE
  if ($null -eq $code) { $code = 0 }
  $results[$name] = $code
  if ($code -eq 0) { Write-Host "--- $name OK ---" -ForegroundColor Green }
  else { Write-Host "--- $name FAILED (exit $code) ---" -ForegroundColor Red }
}

# 1. smoke (structural invariants)
Invoke-Stage 'smoke' {
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/smoke/smoke.ps1')
}

# 2. gateway unit tests
Invoke-Stage 'gateway-pytest' {
  Push-Location (Join-Path $Root 'services/gateway')
  try {
    if (Get-Command uv -ErrorAction SilentlyContinue) {
      uv run pytest -q
    } else {
      Write-Host "uv not found on PATH - cannot run gateway tests" -ForegroundColor Red
      $global:LASTEXITCODE = 1
    }
  } finally { Pop-Location }
}

# 3. UI unit tests (vitest run)
# A missing node_modules records an honest SKIP (not PASS): the OneDrive-worktree
# path where deps aren't installed must not masquerade as "UI tests passed".
if ($SkipUi) {
  Write-Host "`n=== ui-vitest (skipped) ===" -ForegroundColor DarkGray
  $results['ui-vitest'] = 'skip'
} elseif (-not (Test-Path (Join-Path $Root 'apps/analyst_ui/node_modules'))) {
  Write-Host "`n=== ui-vitest (skipped: node_modules missing) ===" -ForegroundColor DarkGray
  Write-Host "node_modules missing - run 'npm ci' in apps/analyst_ui or build the UI in Docker (see docs/RUNBOOK.md)." -ForegroundColor Yellow
  $results['ui-vitest'] = 'skip'
} else {
  Invoke-Stage 'ui-vitest' {
    Push-Location (Join-Path $Root 'apps/analyst_ui')
    try {
      npm test --silent
    } finally { Pop-Location }
  }
}

# 4. compose validates (and does NOT print secrets - note the --quiet)
if ($SkipCompose) {
  Write-Host "`n=== compose-config (skipped) ===" -ForegroundColor DarkGray
  $results['compose-config'] = 'skip'
} else {
  Invoke-Stage 'compose-config' {
    if (Get-Command docker -ErrorAction SilentlyContinue) {
      docker compose config --quiet
    } else {
      Write-Host "docker not found on PATH - cannot validate compose" -ForegroundColor Red
      $global:LASTEXITCODE = 1
    }
  }
}

# summary
Write-Host "`n======== /verify summary ========" -ForegroundColor Cyan
$failed = 0
foreach ($k in $results.Keys) {
  $v = $results[$k]
  if ($v -eq 'skip') { Write-Host ("  {0,-16} SKIP" -f $k) -ForegroundColor DarkGray }
  elseif ($v -eq 0)  { Write-Host ("  {0,-16} PASS" -f $k) -ForegroundColor Green }
  else { Write-Host ("  {0,-16} FAIL (exit $v)" -f $k) -ForegroundColor Red; $failed++ }
}
if ($failed -eq 0) {
  Write-Host "`n/verify PASS" -ForegroundColor Green
  exit 0
} else {
  Write-Host "`n/verify FAIL - $failed stage(s) failed" -ForegroundColor Red
  exit 1
}
