// App blocking: poll running processes and terminate any that match a blocked
// app. Cross-platform via built-in OS commands (no native deps).
const { execFile } = require('child_process');
const tricksterlink = require('./tricksterlink');

function listProcesses() {
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      // CSV: "Image Name","PID",...
      execFile('tasklist', ['/fo', 'csv', '/nh'], { maxBuffer: 1 << 24 }, (err, out) => {
        if (err) return resolve([]);
        const names = out.split(/\r?\n/).map(line => {
          const m = line.match(/^"([^"]+)"/);
          return m ? m[1].toLowerCase() : null;
        }).filter(Boolean);
        resolve(names);
      });
    } else {
      execFile('ps', ['-axco', 'comm'], { maxBuffer: 1 << 24 }, (err, out) => {
        if (err) return resolve([]);
        resolve(out.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean));
      });
    }
  });
}

function killByName(name, reason) {
  const n = String(name).trim();
  if (!n) return;
  try { require('../shared/killlog').log(n, reason || 'block rule'); } catch (e) {}
  if (process.platform === 'win32') {
    const image = n.toLowerCase().endsWith('.exe') ? n : n + '.exe';
    execFile('taskkill', ['/IM', image, '/F', '/T'], () => {});
  } else {
    // match the process "comm" name exactly
    execFile('pkill', ['-x', n.replace(/\.app$/i, '')], () => {});
  }
}

// blockedNames: array of executable names ("instagram.exe", "Discord").
async function enforce(blockedNames) {
  if (!blockedNames.length) return;
  const running = await listProcesses();
  const wanted = blockedNames.map(s => {
    const x = s.toLowerCase();
    return process.platform === 'win32' && !x.endsWith('.exe') ? x + '.exe' : x;
  });
  for (const proc of running) {
    if (wanted.includes(proc)) killByName(proc, 'blocked app in a block list');
  }
}

// Processes we must NEVER close (the desktop shell + AppBlocker itself),
// regardless of the allow-list. Everything else not explicitly allowed is fair
// game. (As a standard user, taskkill on system/other-user processes just fails,
// so this only ever closes the user's own apps.)
const WIN_ESSENTIALS = new Set([
  'explorer.exe', 'dwm.exe', 'sihost.exe', 'taskhostw.exe', 'ctfmon.exe', 'searchhost.exe', 'searchapp.exe',
  'startmenuexperiencehost.exe', 'shellexperiencehost.exe', 'runtimebroker.exe', 'applicationframehost.exe',
  'textinputhost.exe', 'systemsettings.exe', 'fontdrvhost.exe', 'csrss.exe', 'winlogon.exe', 'wininit.exe',
  'services.exe', 'lsass.exe', 'svchost.exe', 'smss.exe', 'conhost.exe', 'dllhost.exe', 'taskmgr.exe',
  'lockapp.exe', 'logonui.exe', 'userinit.exe', 'spoolsv.exe', 'audiodg.exe', 'wmiprvse.exe',
  'backgroundtaskhost.exe', 'securityhealthsystray.exe', 'msedgewebview2.exe',
  'strictblocker.exe', 'strictblocker-helper.exe',
  'appblocker.exe', 'appblocker-helper.exe', 'node.exe', 'electron.exe',
  // Trickster (antidetect browser) force-loads the same AppBlocker extension and
  // enforces the allow-list itself, so the app allow-list never closes it.
  'trickster.exe', 'trickster3.exe',
  // Windows' own core processes (tasklist shows some without ".exe"). They
  // can't be closed anyway and shouldn't show up as "being closed".
  'system', 'system idle process', 'registry', 'memory compression', 'secure system',
  'vmmem', 'vmmemwsl', 'vmwp.exe', 'vmcompute.exe', 'lsaiso.exe', 'wudfhost.exe', 'sgrmbroker.exe',
  // Windows Update's own installer service.
  'trustedinstaller.exe', 'tiworker.exe',
  // Built-in Windows tools and overlays that open from shortcuts and must keep
  // working: Win+Shift+S / Print Screen snipping, Win+V clipboard, Win+.
  // emoji, Alt+Tab / Win+Tab, notifications, Quick Settings, the touch
  // keyboard, the UAC and sign-in prompts.
  'screenclippinghost.exe', 'snippingtool.exe', 'screensketch.exe',
  'shellhost.exe', 'widgets.exe', 'searchui.exe', 'lockscreencontent.exe',
  'tabtip.exe', 'consent.exe', 'credentialuibroker.exe', 'useroobebroker.exe',
  'smartscreen.exe', 'sechealthui.exe', 'securityhealthsystray.exe', 'smartscreensettings.exe', 'securityhealthhost.exe', 'openwith.exe', 'pickerhost.exe',
  'filepicker.exe', 'werfault.exe'
]);

// Installers, updaters and uninstallers (e.g. "Trickster-Setup-2.1.exe",
// "Uninstall Trickster.exe", Windows Installer). Only let through the
// allow-list when the user switched on "Let installers through" (off by
// default: with it off, nothing new can be installed while the allow-list is on).
const INSTALLER_NAME = /(setup|install|update|updater)/i;
const INSTALLER_EXES = new Set(['msiexec.exe', 'au_.exe', 'un_a.exe']);
const isInstaller = (x) => INSTALLER_EXES.has(x) || INSTALLER_NAME.test(x);

// True for processes the allow-list must never close.
function isAlwaysAllowed(image, opts = {}) {
  const x = String(image || '').toLowerCase();
  return WIN_ESSENTIALS.has(x) || MAC_ESSENTIALS.has(x) || (!!opts.installers && isInstaller(x));
}
const MAC_ESSENTIALS = new Set([
  'finder', 'dock', 'systemuiserver', 'windowserver', 'loginwindow', 'controlcenter', 'notificationcenter',
  'spotlight', 'coreservicesuiagent', 'universalcontrol', 'strictblocker', 'appblocker', 'electron'
]);

// App allow-list: close every running app EXCEPT the allowed ones (and the
// essentials above). allowedNames: array of executable names.
async function enforceAllowOnly(allowedNames, opts = {}) {
  const win = process.platform === 'win32';
  const essentials = win ? WIN_ESSENTIALS : MAC_ESSENTIALS;
  const allowed = new Set((allowedNames || []).map(s => {
    let x = String(s).trim().toLowerCase();
    if (!x) return '';
    if (win && !x.endsWith('.exe')) x += '.exe';
    if (!win) x = x.replace(/\.app$/i, '');
    return x;
  }).filter(Boolean));
  const running = await listProcesses();
  for (const proc of running) {
    if (essentials.has(proc) || isAlwaysAllowed(proc, opts) || allowed.has(proc)) continue;
    if (/^firefox(\.exe)?$/.test(proc) && await tricksterlink.closeOtherFirefox()) continue; // keeps Trickster 3's windows
    killByName(proc, 'app allow-list');
  }
}

// Enumerate INSTALLED apps so the user can scroll a list and tick the ones
// they want, instead of typing executable names by hand.
//   Windows: resolve every Start Menu shortcut (.lnk) to its target .exe.
//   macOS:   every .app bundle in the Applications folders.
// We also fold in anything currently running, so a freshly-opened app that has
// no Start Menu shortcut still shows up. Returns [{ name, exe }] sorted by name.
function listInstalledApps() {
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      const ps = [
        '$ErrorActionPreference="SilentlyContinue";',
        '$sh=New-Object -ComObject WScript.Shell;',
        '$dirs=@("$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs",',
        '"$env:AppData\\Microsoft\\Windows\\Start Menu\\Programs");',
        'Get-ChildItem -Path $dirs -Recurse -Filter *.lnk | ForEach-Object {',
        '  try { $t=$sh.CreateShortcut($_.FullName).TargetPath;',
        '    if ($t -and $t.ToLower().EndsWith(".exe")) {',
        '      [pscustomobject]@{ name=$_.BaseName; exe=[System.IO.Path]::GetFileName($t) } } } catch {}',
        '} | Sort-Object exe -Unique | ConvertTo-Json -Compress'
      ].join(' ');
      execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { maxBuffer: 1 << 24 }, async (err, out) => {
          let apps = [];
          try {
            const parsed = JSON.parse(out || '[]');
            apps = Array.isArray(parsed) ? parsed : [parsed];
          } catch (e) { apps = []; }
          resolve(await mergeRunning(apps));
        });
    } else {
      const sh = [
        'for d in /Applications /System/Applications "$HOME/Applications"; do',
        '  [ -d "$d" ] || continue;',
        '  for app in "$d"/*.app; do',
        '    [ -d "$app" ] || continue;',
        '    name=$(basename "$app" .app);',
        '    exe=$(defaults read "$app/Contents/Info" CFBundleExecutable 2>/dev/null || echo "$name");',
        '    printf "%s\\t%s\\n" "$name" "$exe";',
        '  done;',
        'done'
      ].join(' ');
      execFile('bash', ['-c', sh], { maxBuffer: 1 << 24 }, async (err, out) => {
        const apps = (out || '').split(/\r?\n/).map(line => {
          const [name, exe] = line.split('\t');
          return name && exe ? { name: name.trim(), exe: exe.trim() } : null;
        }).filter(Boolean);
        resolve(await mergeRunning(apps));
      });
    }
  });
}

// Add currently-running processes that aren't already covered, and drop the
// essentials / StrictBlocker itself so they can't be picked.
async function mergeRunning(apps) {
  const win = process.platform === 'win32';
  const essentials = win ? WIN_ESSENTIALS : MAC_ESSENTIALS;
  const byExe = new Map();
  const add = (name, exe) => {
    const key = String(exe || '').trim().toLowerCase();
    if (!key || essentials.has(key)) return;
    if (!byExe.has(key)) byExe.set(key, { name: (name || exe).trim(), exe: exe.trim() });
  };
  for (const a of apps) add(a.name, a.exe);
  try {
    const running = await listProcesses();
    for (const proc of running) {
      const key = proc.toLowerCase();
      if (!byExe.has(key)) add(proc, proc);
    }
  } catch (e) { /* running list is a bonus, not required */ }
  return [...byExe.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

// The flip side of the app allow-list: which REAL apps that are running right
// now would be (or are being) closed — i.e. installed apps currently running
// that aren't allowed and aren't essentials. Used so the user can SEE what the
// allow-list is closing, instead of guessing. Returns [{ name, exe }].
async function appsBlockedByAllow(allowedNames, opts = {}) {
  const win = process.platform === 'win32';
  const allowed = new Set((allowedNames || []).map(s => {
    let x = String(s).trim().toLowerCase();
    if (!x) return '';
    if (win && !x.endsWith('.exe')) x += '.exe';
    if (!win) x = x.replace(/\.app$/i, '');
    return x;
  }).filter(Boolean));
  const running = new Set((await listProcesses()).map(s => s.toLowerCase()));
  // listInstalledApps already drops essentials + StrictBlocker itself.
  const installed = await listInstalledApps();
  return installed
    .filter(a => running.has(a.exe.toLowerCase()) && !allowed.has(a.exe.toLowerCase()) && !isAlwaysAllowed(a.exe, opts))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

module.exports = { WIN_ESSENTIALS, isAlwaysAllowed, listProcesses, listInstalledApps, appsBlockedByAllow, enforce, enforceAllowOnly, killByName };
