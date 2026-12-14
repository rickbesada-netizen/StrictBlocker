# Keeps StrictBlocker's settings (Strict Mode, lists, lockdown state) safe across
# an update. Older versions' uninstallers - which an update runs first - delete
# C:\ProgramData\AppBlocker, which switched Strict Mode off.
#   keep-settings.ps1 backup   - before the old uninstaller runs
#   keep-settings.ps1 restore  - after the new version is installed: puts back
#                                any file that was removed, never overwrites
param([string]$Mode)
$ErrorActionPreference = 'SilentlyContinue'
$src = Join-Path $env:ProgramData 'AppBlocker'
$keep = Join-Path $env:ProgramData 'AppBlocker-update-keep'
if ($Mode -eq 'backup') {
  if (Test-Path $src) {
    Remove-Item $keep -Recurse -Force
    Copy-Item $src $keep -Recurse -Force
  }
} elseif ($Mode -eq 'restore') {
  if (Test-Path $keep) {
    New-Item -ItemType Directory -Force $src | Out-Null
    Get-ChildItem $keep -Recurse -File | ForEach-Object {
      $rel = $_.FullName.Substring($keep.Length).TrimStart('\')
      $dest = Join-Path $src $rel
      if (-not (Test-Path $dest)) {
        New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
        Copy-Item $_.FullName $dest -Force
      }
    }
    Remove-Item $keep -Recurse -Force
  }
}
exit 0
