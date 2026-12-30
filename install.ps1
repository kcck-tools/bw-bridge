param(
  [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'bw-bridge'),
  [string]$NodePath = '',
  [switch]$SkipRegistry
)

$ErrorActionPreference = 'Stop'
$RepoDir = $PSScriptRoot
$Bridge = Join-Path $RepoDir 'bridge.mjs'
if (-not (Test-Path -LiteralPath $Bridge)) { throw "bridge.mjs not found: $Bridge" }

if (-not $NodePath) {
  $nodeCmd = Get-Command node -ErrorAction Stop
  $NodePath = $nodeCmd.Source
}
if (-not (Test-Path -LiteralPath $NodePath)) { throw "node.exe not found: $NodePath" }

$ExtensionId = 'odemkpcofpgaejnljofnfplfkbhjakmg'
$HostName = 'com.local.bw_bridge'
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$Manifest = Join-Path $DataDir 'com.local.bw_bridge.json'
$Launch = Join-Path $DataDir 'launch-host.cmd'
$Start = Join-Path $DataDir 'start-bridge-edge.cmd'
$TokenFile = Join-Path $DataDir 'token.txt'

$startText = "@echo off`r`nset `"BW_BRIDGE_TIED_TO_EDGE=1`"`r`nstart `"`" /b `"$NodePath`" `"$Bridge`"`r`nexit /b 0`r`n"
$launchText = "@echo off`r`nstart `"`" /b cmd.exe /c `"%~dp0start-bridge-edge.cmd`" > nul 2>&1`r`nexit /b 0`r`n"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($Start, $startText, $utf8NoBom)
[System.IO.File]::WriteAllText($Launch, $launchText, $utf8NoBom)

$manifestObj = [ordered]@{
  name = $HostName
  description = 'Bitwarden local bridge launcher'
  path = $Launch
  type = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifestText = $manifestObj | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($Manifest, $manifestText, $utf8NoBom)

$needsToken = $true
if (Test-Path -LiteralPath $TokenFile) {
  $existing = ([System.IO.File]::ReadAllText($TokenFile)).Trim()
  if ($existing.Length -ge 16) { $needsToken = $false }
}
if ($needsToken) {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
  [System.IO.File]::WriteAllText($TokenFile, $token, $utf8NoBom)
  Write-Host "Generated bridge token: $TokenFile"
}

$prevDataDir = $env:BW_BRIDGE_DATA_DIR
$env:BW_BRIDGE_DATA_DIR = $DataDir
try {
  & $NodePath (Join-Path $RepoDir 'build-userscript.mjs')
  if ($LASTEXITCODE -ne 0) { throw "userscript build failed (node exit $LASTEXITCODE)" }
} finally {
  if ($null -eq $prevDataDir) { Remove-Item Env:BW_BRIDGE_DATA_DIR -ErrorAction SilentlyContinue }
  else { $env:BW_BRIDGE_DATA_DIR = $prevDataDir }
}

if (-not $SkipRegistry) {
  $regPath = "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
  & reg.exe add $regPath /ve /d $Manifest /f | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "failed to register native messaging host (reg.exe exit $LASTEXITCODE)" }
}

Write-Host "Installed native messaging host: $Manifest"
Write-Host "Launcher: $Launch"
Write-Host "Userscript: $(Join-Path $RepoDir 'dist\bw-bridge.user.js')"
Write-Host "Extension ID: $ExtensionId"
Write-Host 'Next: load edge-ext/ in Edge (edge://extensions -> Developer mode -> Load unpacked), run node set-secret.mjs, then serve dist with node serve-userscript.mjs.'
