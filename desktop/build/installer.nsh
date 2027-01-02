; Custom NSIS hooks for StrictBlocker (electron-builder).
; Runs during the (elevated, per-machine) install/uninstall.

; ---------------------------------------------------------------------------
; UPDATES. electron-builder runs the OLD version's uninstaller before copying
; the new files, and gives up if that fails. Two things broke updates:
;  1. The SYSTEM protection service runs StrictBlocker.exe from the install
;     folder and the scheduled task restarts it every minute, so the old files
;     stayed "in use" and the old uninstaller couldn't delete them.
;  2. The old uninstaller can't tell an update from a real uninstall, so it
;     wiped all settings and undid admin lockdown.
; This runs in the NEW installer before the old uninstaller, and fixes both:
; stop the service + every StrictBlocker process, then (only when Strict Mode
; is off) release any leftover folder lock and swap the old wipe-everything
; uninstall script for an update-safe one. customInstall restarts the service.
; ---------------------------------------------------------------------------
!macro customCheckAppRunning
  ; Checked FIRST, before stopping anything, so a locked PC is left untouched.
  ; Uses the installer's OWN copy of the check (put in by customInit), so it
  ; still works when the installed copy is damaged or missing.
  nsExec::Exec `powershell -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\is-locked.ps1"`
  Pop $R7
  ${If} $R7 == "1"
  ${AndIfNot} ${Silent}
    ${If} ${FileExists} "$INSTDIR\StrictBlocker.exe"
      ; Strict Mode is on and StrictBlocker is fine: its folder is locked
      ; against changes, so say so and stop BEFORE touching anything. (The
      ; silent install started by StrictBlocker's own service runs as SYSTEM,
      ; which may write there, so it carries on.)
      MessageBox MB_OK|MB_ICONINFORMATION "StrictBlocker is in Strict Mode, so its program folder is locked and this installer can't update it.$\r$\n$\r$\nOpen StrictBlocker > Settings > Updates and click Update now instead (works during Strict Mode if 'Allow StrictBlocker updates during Strict Mode' is on), or run this installer again after Strict Mode ends.$\r$\n$\r$\nNothing has been changed."
      Quit
    ${Else}
      ; REPAIR: locked, but StrictBlocker itself is broken (its program file is
      ; gone, e.g. an old installer was stopped half-way). Nothing is protecting
      ; the PC then, so repairing only puts protection BACK: settings, Strict
      ; Mode and lockdown are kept, and the lock is re-applied once installed.
      DetailPrint "StrictBlocker is damaged - repairing it (Strict Mode and settings are kept)..."
      nsExec::Exec 'takeown /f "$INSTDIR" /r /d y'
      nsExec::Exec 'icacls "$INSTDIR" /reset /t /c /q'
      ${If} ${FileExists} "$INSTDIR\resources\app\src\helper\uninstall-windows.ps1"
        FileOpen $0 "$INSTDIR\resources\app\src\helper\uninstall-windows.ps1" w
        FileWrite $0 "# Replaced by the StrictBlocker repair: keep settings + admin lockdown.$\r$\n"
        FileWrite $0 "exit 0$\r$\n"
        FileClose $0
      ${EndIf}
    ${EndIf}
  ${EndIf}
  DetailPrint "Stopping StrictBlocker and its protection service..."
  nsExec::Exec 'schtasks /End /TN AppBlockerHelper'
  nsExec::Exec 'schtasks /Change /TN AppBlockerHelper /DISABLE'
  StrCpy $R9 0
  sb_kill_loop:
    nsExec::Exec 'taskkill /F /T /IM StrictBlocker.exe'
    Sleep 1000
    nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq StrictBlocker.exe" /NH | find /I "StrictBlocker.exe"'
    Pop $R8   ; exit code: 0 = still running
    Pop $R6   ; output (unused)
    IntOp $R9 $R9 + 1
    ${If} $R8 == 0
    ${AndIf} $R9 < 10
      Goto sb_kill_loop
    ${EndIf}

  ${If} ${FileExists} "$INSTDIR\resources\app\src\helper\is-locked.ps1"
    nsExec::Exec 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\app\src\helper\is-locked.ps1"'
    Pop $R7
    ${If} $R7 != "1"
      ; Not in Strict Mode: clear any leftover self-defense lock on the folder.
      nsExec::Exec 'takeown /f "$INSTDIR" /r /d y'
      nsExec::Exec 'icacls "$INSTDIR" /reset /t /c /q'
      ; Make the OLD uninstaller update-safe: only stop the service, keep data.
      FileOpen $0 "$INSTDIR\resources\app\src\helper\uninstall-windows.ps1" w
      FileWrite $0 "# Replaced by the StrictBlocker updater: keep settings + admin lockdown.$\r$\n"
      FileWrite $0 "Unregister-ScheduledTask -TaskName AppBlockerHelper -Confirm:$$false -ErrorAction SilentlyContinue$\r$\n"
      FileWrite $0 "exit 0$\r$\n"
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend

; Runs first, BEFORE the previous version's uninstaller (which older versions
; made wipe all settings). Keep a copy of the settings, Strict Mode and lockdown
; state so an update can never switch Strict Mode off.
!macro customInit
  InitPluginsDir
  File "/oname=$PLUGINSDIR\keep-settings.ps1" "${BUILD_RESOURCES_DIR}\keep-settings.ps1"
  File "/oname=$PLUGINSDIR\is-locked.ps1" "${BUILD_RESOURCES_DIR}\is-locked.ps1"
  nsExec::Exec `powershell -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\keep-settings.ps1" backup`
!macroend

!macro customInstall
  ; Put back any settings the old uninstaller removed during this update. Files
  ; that are still there are left as they are.
  nsExec::Exec `powershell -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\keep-settings.ps1" restore`

  ; Point the helper launcher at the installed app with absolute paths.
  FileOpen $0 "$INSTDIR\resources\app\src\helper\run-helper.cmd" w
  FileWrite $0 "@echo off$\r$\n"
  FileWrite $0 "set ELECTRON_RUN_AS_NODE=1$\r$\n"
  FileWrite $0 '"$INSTDIR\StrictBlocker.exe" "$INSTDIR\resources\app\src\helper\helper.js"$\r$\n'
  FileClose $0

  ; Register + start the SYSTEM helper (hosts/DNS enforcement + Safe-Mode lock +
  ; file protection). It restarts itself if killed. WinRE/boot are left intact.
  nsExec::Exec 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\app\src\helper\install-windows.ps1"'
!macroend

!macro customUnInstall
  ; During an UPDATE only stop the service; keep settings and admin lockdown.
  ${If} ${isUpdated}
    nsExec::Exec 'schtasks /End /TN AppBlockerHelper'
    nsExec::Exec 'taskkill /F /T /IM StrictBlocker.exe'
    Goto sb_uninstall_end
  ${EndIf}
  ; Refuse to uninstall while any lock is active - removal is only allowed in the
  ; weekly buffer window (when Strict Mode is off).
  nsExec::Exec 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\app\src\helper\is-locked.ps1"'
  Pop $0
  StrCmp $0 "1" 0 +4
    MessageBox MB_OK "StrictBlocker is in Strict Mode and can't be uninstalled right now. It can be removed during your weekly buffer window, when Strict Mode turns off."
    Abort
    Goto done
  done:
  ; Remove the SYSTEM helper task and release every protection it applied.
  nsExec::Exec 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\app\src\helper\uninstall-windows.ps1"'
  sb_uninstall_end:
!macroend
