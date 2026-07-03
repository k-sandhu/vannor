<#
.SYNOPSIS
  AML Platform dev task runner for Windows / PowerShell (no `make` required).

.EXAMPLE
  ./scripts/dev.ps1 up full           # screening + identity (Keycloak) + apps (the UI stack)
  ./scripts/dev.ps1 up screening      # ES + yente + redis only
  ./scripts/dev.ps1 health            # poll healthchecks (yente, gateway, keycloak)
  ./scripts/dev.ps1 smoke             # auth + screening smoke test (401 -> token -> hits)
  ./scripts/dev.ps1 token             # print an analyst1 access token
  ./scripts/dev.ps1 logs yente        # tail one service
  ./scripts/dev.ps1 down
#>
param(
  [Parameter(Mandatory = $true)][string]$Command,
  [string]$Arg
)

$ErrorActionPreference = "Stop"

# Read values from .env (with fallbacks) so commands hit the configured ports.
function Get-EnvVal([string]$name, [string]$default) {
  $envFile = Join-Path $PSScriptRoot "..\.env"
  if (Test-Path $envFile) {
    $line = Get-Content $envFile | Where-Object { $_ -match "^\s*$name\s*=" } | Select-Object -First 1
    if ($line -and $line -match "=\s*(.+?)\s*$") { return $matches[1] }
  }
  return $default
}
$YentePort   = Get-EnvVal "YENTE_PORT" "8000"
$GatewayPort = Get-EnvVal "GATEWAY_PORT" "8080"
$KcPort      = Get-EnvVal "KEYCLOAK_PORT" "8081"
$UiPort      = Get-EnvVal "ANALYST_UI_PORT" "5173"
$Yente   = "http://localhost:$YentePort"
$Gateway = "http://localhost:$GatewayPort"
$Realm   = "http://localhost:$KcPort/realms/aml-demo"

function Up([string]$p) {
  switch ($p) {
    { $_ -in @("", "full") } {
      docker compose --profile screening --profile identity --profile apps up -d --build
    }
    default { docker compose --profile $p up -d --build }
  }
  Write-Host "Started. First yente index ~15-20 min; Keycloak realm import ~1 min. Then: ./scripts/dev.ps1 health" -ForegroundColor Yellow
}

function Test-Endpoint([string]$url) {
  try { Invoke-RestMethod -Uri $url -TimeoutSec 5 | Out-Null; return $true }
  catch { return $false }
}

function Get-Token([string]$user = "analyst1", [string]$password = "demo1234") {
  (Invoke-RestMethod "$Realm/protocol/openid-connect/token" -Method Post -Body @{
      grant_type = "password"; client_id = "analyst-ui"; username = $user; password = $password; scope = "openid"
    }).access_token
}

function Health() {
  docker compose ps
  Write-Host ("yente    : " + $(if (Test-Endpoint "$Yente/healthz") { "OK" } else { "not ready (indexing?)" }))
  Write-Host ("gateway  : " + $(if (Test-Endpoint "$Gateway/health") { "OK" } else { "not ready" }))
  Write-Host ("keycloak : " + $(if (Test-Endpoint "$Realm/.well-known/openid-configuration") { "OK" } else { "not ready" }))
  Write-Host ("ui       : http://localhost:$UiPort")
}

function Smoke() {
  Write-Host "== /screen WITHOUT token (expect 401) ==" -ForegroundColor Cyan
  try {
    Invoke-WebRequest "$Gateway/screen" -Method Post -ContentType application/json -Body '{"name":"Demo Watchlist Person"}' -UseBasicParsing | Out-Null
  } catch { Write-Host ("  status: " + $_.Exception.Response.StatusCode.value__) }

  Write-Host "`n== token (analyst1) + GET /me ==" -ForegroundColor Cyan
  $tok = Get-Token
  Invoke-RestMethod "$Gateway/me" -Headers @{ Authorization = "Bearer $tok" } | ConvertTo-Json -Compress

  Write-Host "`n== /screen WITH token (local blacklist: Demo Watchlist Person) ==" -ForegroundColor Cyan
  Invoke-RestMethod "$Gateway/screen" -Method Post -ContentType application/json `
    -Headers @{ Authorization = "Bearer $tok" } -Body '{"name":"Demo Watchlist Person"}' |
    ConvertTo-Json -Depth 6
}

switch ($Command) {
  "up"     { Up $Arg }
  "down"   { docker compose down }
  "ps"     { docker compose ps }
  "health" { Health }
  "smoke"  { Smoke }
  "token"  { Get-Token }
  "logs"   { docker compose logs -f $Arg }
  "build"  { docker compose build gateway analyst_ui }
  "test"   { Push-Location services/gateway; uv run pytest -q; Pop-Location }
  default  { Write-Host "Unknown command '$Command'. See: Get-Help ./scripts/dev.ps1 -Examples" -ForegroundColor Red }
}
