<#
.SYNOPSIS
  Builds the Windows CEF browser engine from this repo into a local file: feed.

.DESCRIPTION
  Daisy Bloom: wraps apps/browser-engine/scripts/package-windows.ps1 so a Windows source build
  installs the browser engine from a local file: index with trust `local`, without Anomaly's
  servers or Authenticode signing.

  Default feed folder: %LOCALAPPDATA%\daisy-bloom\browser-engine-feed
  Re-run after an upstream ENGINE_REVISION or CEF bump to publish the newer version into the
  same folder; the app installs the newer version beside the previous one.

.EXAMPLE
  pwsh scripts/browser-engine-feed.ps1
  pwsh scripts/browser-engine-feed.ps1 -Arch arm64
  pwsh scripts/browser-engine-feed.ps1 -Feed C:\path\to\feed
#>
param(
  [ValidateSet('', 'x64', 'arm64')][string]$Arch = '',
  [string]$Feed = ''
)
$ErrorActionPreference = 'Stop'

if (-not $Arch) {
  $Arch = if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq [Runtime.InteropServices.Architecture]::Arm64) {
    'arm64'
  } else {
    'x64'
  }
}

$repoRoot = Split-Path $PSScriptRoot -Parent
if (-not $Feed) {
  $Feed = Join-Path $env:LOCALAPPDATA 'daisy-bloom\browser-engine-feed'
}
New-Item -ItemType Directory -Force $Feed | Out-Null
$Feed = [IO.Path]::GetFullPath($Feed)

& (Join-Path $repoRoot 'apps\browser-engine\scripts\package-windows.ps1') -Arch $Arch -Out $Feed

Remove-Item -Recurse -Force (Join-Path $Feed "stage-$Arch") -ErrorAction SilentlyContinue

$indexPath = Join-Path $Feed 'index.json'
$index = Get-Content -Raw $indexPath | ConvertFrom-Json
$keep = @($index.release.targets.PSObject.Properties.Value.url)
Get-ChildItem -LiteralPath $Feed -Filter "OpenCode-Browser-Engine-*-windows-$Arch.tar.zst" -File |
  Where-Object { $_.Name -notin $keep } |
  Remove-Item -Force

$indexUri = [System.Uri]::new($indexPath).AbsoluteUri
Write-Host ""
Write-Host "Build Daisy Bloom with this feed:"
Write-Host "  `$env:OPENCODE_BROWSER_ENGINE_SOURCE = '$indexUri'"
Write-Host "  `$env:OPENCODE_BROWSER_ENGINE_TRUST = 'local'"
