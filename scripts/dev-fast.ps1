<#
.SYNOPSIS
  Fast edit-compile-run loop for OpenCode (Rune) on Windows.

.DESCRIPTION
  Runs `opencode-desktop` with the `dev-fast` profile (no PDB, 64 codegen units),
  skips optional stories and the office feature crate via `--no-default-features --features knobs,mcp`,
  and enables plugin hot reload (`--plugin-hot`).

.EXAMPLE
  pwsh scripts/dev-fast.ps1
  pwsh scripts/dev-fast.ps1 --server http://127.0.0.1:4096
  pwsh scripts/dev-fast.ps1 -Office
#>
param(
  [switch]$Office
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$features = if ($Office -or $env:OPENCODE_DEV_OFFICE -eq '1') { 'knobs,mcp,office' } else { 'knobs,mcp' }

Push-Location $root
try {
  & cargo build --profile dev-fast -p opencode-desktop --no-default-features --features $features
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  # Daisy Bloom: the dev build runs under its own name, as the installed app does (cargo's stays
  # opencode-desktop to keep upstream merges small).
  $out = Join-Path $(if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root 'target' }) 'dev-fast'
  Copy-Item -Force (Join-Path $out 'opencode-desktop.exe') (Join-Path $out 'daisy-bloom.exe')
  & (Join-Path $out 'daisy-bloom.exe') --live --plugin-hot @Args
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
