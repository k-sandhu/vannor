<#
.SYNOPSIS
  AML Platform smoke checks - Tier 1 of the three-tier verification.

  Dependency-light invariant checks: no Docker, no uv, no node. Just reads files
  and asserts the repo's structural contract holds. Wired into /verify and the
  .claude PostToolUse / Stop hooks. Exit 0 = all pass, exit 1 = a check failed.

.NOTES
  Add a check here whenever a rule in AGENTS.md needs a mechanism that survives a
  cold agent session (the "prose <-> mechanism" principle).
#>
[CmdletBinding()]
param(
  # Warn (don't fail) on docs missing a recent "Last reviewed:" date. The convention
  # isn't established across all docs yet - flip to $true once it is.
  [switch]$StrictDocDates
)

$ErrorActionPreference = 'Stop'
# repo root = two levels up from this script (tests/smoke/ -> repo).
$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $Root

$script:Failures = 0
$script:Warnings = 0

# The public mirror withholds the agent-harness files (AGENTS.md, CLAUDE.md,
# docs/WORK_TRACKING.md — see scripts/publish/manifest.mjs). This same script ships
# in the public tree and runs in its CI, so any check that reads those files must be
# PRIVATE-TREE ONLY, or the public repo's first CI run goes red. AGENTS.md presence
# is the tree discriminator.
$script:IsPrivateTree = Test-Path (Join-Path $Root 'AGENTS.md')

function Pass([string]$m) { Write-Host "  [PASS] $m" -ForegroundColor Green }
function Fail([string]$m) { Write-Host "  [FAIL] $m" -ForegroundColor Red; $script:Failures++ }
function Warn([string]$m) { Write-Host "  [WARN] $m" -ForegroundColor Yellow; $script:Warnings++ }

function Test-FileExists([string]$rel) {
  if (Test-Path (Join-Path $Root $rel)) { Pass "exists: $rel" }
  else { Fail "missing: $rel" }
}

function Read-Text([string]$rel) {
  $p = Join-Path $Root $rel
  if (Test-Path $p) { return (Get-Content $p -Raw) }
  return $null
}

Write-Host "AML smoke checks @ $Root" -ForegroundColor Cyan

# --- 1. required files -------------------------------------------------------
Write-Host "`n[1] required files" -ForegroundColor Cyan
# Files that ship in BOTH the private repo and the public mirror.
$required = @(
  'README.md',
  'docker-compose.yml', 'docker-compose.override.yml', '.env.example',
  '.gitignore', '.gitattributes',
  'scripts/dev.ps1', 'scripts/verify.ps1', 'tests/smoke/smoke.ps1',
  'services/gateway/pyproject.toml', 'apps/analyst_ui/package.json',
  'infra/keycloak/aml-demo-realm.json', 'infra/yente/manifest.yml',
  'docs/LICENSING.md', 'docs/ARCHITECTURE.md', 'docs/RUNBOOK.md',
  'docs/SCOPE_COVERAGE.md', 'docs/FEATURE_CHECKLIST.md',
  'docs/architecture/decisions/README.md'
)
foreach ($f in $required) { Test-FileExists $f }
# Agent-harness files: present in the private repo, WITHHELD from the public mirror.
$requiredPrivate = @('AGENTS.md', 'CLAUDE.md', 'docs/WORK_TRACKING.md')
if ($script:IsPrivateTree) {
  foreach ($f in $requiredPrivate) { Test-FileExists $f }
} else {
  Pass "public mirror: agent-harness files intentionally withheld ($($requiredPrivate -join ', '))"
}

# --- 2. compose declares the required services ------------------------------
Write-Host "`n[2] docker-compose services" -ForegroundColor Cyan
$compose = Read-Text 'docker-compose.yml'
if (-not $compose) {
  Fail "cannot read docker-compose.yml"
} else {
  foreach ($svc in @('index', 'yente', 'gateway', 'analyst_ui', 'redis', 'postgres', 'keycloak', 'minio')) {
    if ($compose -match "(?m)^\s{2}$([regex]::Escape($svc)):\s*$") { Pass "service: $svc" }
    else { Fail "service not declared: $svc" }
  }
}

# --- 3. no ':latest' (or untagged) image on anything ------------------------
Write-Host "`n[3] image pinning (rule 5: no :latest)" -ForegroundColor Cyan
if ($compose) {
  $imageLines = [regex]::Matches($compose, '(?m)^\s*image:\s*(\S+)\s*$')
  if ($imageLines.Count -eq 0) { Warn "no 'image:' lines found to check" }
  foreach ($m in $imageLines) {
    $img = $m.Groups[1].Value
    if ($img -match ':latest$') { Fail "image uses :latest -> $img" }
    elseif ($img -notmatch ':') { Fail "image is untagged (floats) -> $img" }
    else { Pass "pinned: $img" }
  }
}

# --- 4. .env.example declares the required vars (placeholders only) ----------
Write-Host "`n[4] .env.example required vars" -ForegroundColor Cyan
$envEx = Read-Text '.env.example'
if (-not $envEx) {
  Fail "cannot read .env.example"
} else {
  $vars = @(
    'YENTE_BASE_URL', 'YENTE_DATASET', 'DATABASE_URL',
    'AUTH_ENABLED', 'KEYCLOAK_ISSUER', 'JWKS_URL',
    'RISK_HIGH_THRESHOLD', 'RISK_MEDIUM_THRESHOLD',
    'POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB',
    'MINIO_ROOT_USER', 'MINIO_ROOT_PASSWORD', 'MINIO_BUCKET_IMPORTS', 'MINIO_BUCKET_PUBLISHED'
  )
  foreach ($v in $vars) {
    if ($envEx -match "(?m)^\s*$([regex]::Escape($v))\s*=") { Pass "var: $v" }
    else { Fail "var not in .env.example: $v" }
  }
  # Dow Jones must stay blocked (licensing invariant).
  if ($envEx -match '(?m)^\s*DOWJONES_\w+\s*=\s*(\S.*)?#?.*BLOCKED ON CONTRACT' -or
      $envEx -match '(?m)^\s*DOWJONES_\w+\s*=\s*#?\s*$|BLOCKED ON CONTRACT') {
    Pass "DOWJONES_* present and blocked-on-contract"
  } else {
    Warn "could not confirm DOWJONES_* is marked BLOCKED ON CONTRACT"
  }
}

# --- 5. secrets hygiene: .env is gitignored and not tracked -----------------
Write-Host "`n[5] secrets hygiene" -ForegroundColor Cyan
$gi = Read-Text '.gitignore'
if ($gi -and ($gi -match '(?m)^\.env\s*$')) { Pass ".env is in .gitignore" }
else { Fail ".env not gitignored" }
try {
  $tracked = (& git ls-files .env) 2>$null
  if ([string]::IsNullOrWhiteSpace($tracked)) { Pass ".env is not tracked by git" }
  else { Fail ".env IS tracked by git: $tracked" }
} catch { Warn "git not available to check tracked .env" }

# --- 6. contract links resolve (AGENTS.md -> local .md targets) -------------
# Private-tree only: AGENTS.md is withheld from the public mirror.
Write-Host "`n[6] AGENTS.md local links resolve" -ForegroundColor Cyan
if (-not $script:IsPrivateTree) {
  Pass "public mirror: AGENTS.md withheld (link check skipped)"
} else {
  $agents = Read-Text 'AGENTS.md'
  if (-not $agents) {
    Fail "cannot read AGENTS.md"
  } else {
    $links = [regex]::Matches($agents, '\]\((?<t>[^)\s#]+\.md)(?:#[^)]*)?\)')
    $seen = @{}
    foreach ($lm in $links) {
      $t = $lm.Groups['t'].Value
      if ($t -match '^https?://') { continue }
      if ($seen.ContainsKey($t)) { continue }
      $seen[$t] = $true
      if (Test-Path (Join-Path $Root $t)) { Pass "link: $t" }
      else { Fail "broken link in AGENTS.md: $t" }
    }
  }
}

# --- 7. doc freshness (advisory unless -StrictDocDates) ---------------------
Write-Host "`n[7] doc freshness (advisory)" -ForegroundColor Cyan
$docs = Get-ChildItem (Join-Path $Root 'docs') -Filter *.md -Recurse -ErrorAction SilentlyContinue
foreach ($d in $docs) {
  $txt = Get-Content $d.FullName -Raw
  if ($txt -match 'Last reviewed:\s*\d{4}-\d{2}-\d{2}') {
    Pass "dated: docs/$($d.Name)"
  } else {
    if ($StrictDocDates) { Fail "no 'Last reviewed: YYYY-MM-DD' in docs/$($d.Name)" }
    else { Warn "no 'Last reviewed:' in docs/$($d.Name)" }
  }
}

# --- 8. gateway schema is owned by Alembic (ADR 0006), not create_all --------
Write-Host "`n[8] gateway migrations (ADR 0006)" -ForegroundColor Cyan
Test-FileExists 'services/gateway/alembic.ini'
Test-FileExists 'services/gateway/migrations/env.py'
$versionsDir = Join-Path $Root 'services/gateway/migrations/versions'
$migrations = @(Get-ChildItem $versionsDir -Filter '*.py' -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -ne '__init__.py' })
if ($migrations.Count -ge 1) { Pass "migration(s) present: $($migrations.Count)" }
else { Fail "no migration files in services/gateway/migrations/versions" }
$pyproject = Read-Text 'services/gateway/pyproject.toml'
if ($pyproject -match '(?m)^\s*"alembic') { Pass "gateway declares the alembic dependency" }
else { Fail "alembic not in services/gateway/pyproject.toml" }
$dbpy = Read-Text 'services/gateway/app/db.py'
# Forbid an actual create_all *invocation* (e.g. metadata.create_all); a prose
# mention in a docstring is fine.
if ($dbpy -match 'run_migrations' -and $dbpy -notmatch '\.create_all') {
  Pass "db.py applies migrations (no create_all invocation)"
} else {
  Fail "db.py should call run_migrations and no longer invoke create_all"
}

# --- 9. observability profile avoids stale Docker-log backfill --------------
Write-Host "`n[9] observability log pipeline" -ForegroundColor Cyan
$alloy = Read-Text 'infra/observability/alloy/config.alloy'
if (-not $alloy) {
  Fail "cannot read infra/observability/alloy/config.alloy"
} else {
  if ($alloy -match 'loki\.process\s+"drop_stale"\s*\{' -and
      $alloy -match 'older_than\s*=\s*"24h"' -and
      $alloy -match 'stale_docker_backfill') {
    Pass "Alloy drops stale Docker-log backfill before Loki"
  } else {
    Fail "Alloy must drop stale Docker-log backfill before Loki"
  }
}

# --- summary ----------------------------------------------------------------
Write-Host "`n----------------------------------------" -ForegroundColor Cyan
if ($script:Failures -eq 0) {
  Write-Host "SMOKE PASS  ($($script:Warnings) warning(s))" -ForegroundColor Green
  exit 0
} else {
  Write-Host "SMOKE FAIL  ($($script:Failures) failure(s), $($script:Warnings) warning(s))" -ForegroundColor Red
  exit 1
}
