param(
  [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'bw-bridge'),
  [switch]$SkipRegistry,
  [switch]$Purge
)

$ErrorActionPreference = 'Stop'
$HostName = 'com.local.bw_bridge'

if (-not $SkipRegistry) {
  $regPath = "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
  & reg.exe delete $regPath /f 2>$null | Out-Null
}

foreach ($name in @('com.local.bw_bridge.json', 'launch-host.cmd', 'start-bridge-edge.cmd', 'start-bridge.vbs')) {
  $p = Join-Path $DataDir $name
  if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
}

if ($Purge) {
  foreach ($name in @('token.txt', 'secret.dpapi', 'bad-items.json', 'bridge.log')) {
    $p = Join-Path $DataDir $name
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
  }
}

Write-Host "Removed launcher files from: $DataDir"
if ($Purge) { Write-Host 'Removed token, DPAPI secret, bad-items cache, and bridge log.' }
else { Write-Host 'Kept token/secret/data files. Re-run with -Purge to remove them.' }
