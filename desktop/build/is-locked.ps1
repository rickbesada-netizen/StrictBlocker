# Exit 1 if ANY of AppBlocker's locks is currently on (the main Strict Mode, the
# adult filter's Strict Mode, or a block list's own Strict Mode), else exit 0.
# Used by the uninstaller to refuse removal while anything is locked.
$ErrorActionPreference = 'SilentlyContinue'
try {
  $cfg = Join-Path $env:ProgramData 'AppBlocker\config.json'
  $j = Get-Content $cfg -Raw | ConvertFrom-Json
  if ($j.strict.enabled) { exit 1 }
  if ($j.adultStrict.enabled) { exit 1 }
  foreach ($l in @($j.lists)) { if ($l -and $l.strict -and $l.strict.enabled) { exit 1 } }
  exit 0
} catch { exit 0 }
