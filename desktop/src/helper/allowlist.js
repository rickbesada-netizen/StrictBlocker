// App allow-list enforcement from the SYSTEM helper (Windows).
//
// The StrictBlocker window also closes non-allowed apps, but it runs as the
// normal user, so it CAN'T close apps running as administrator (e.g. ixBrowser
// and other tools that ask for admin rights) - taskkill just fails silently.
// The helper runs as SYSTEM, so it closes those too.
//
// Safety: only processes in a signed-in user's session (session # != 0) that
// belong to a real user account are touched. Windows' own processes (SYSTEM,
// LOCAL/NETWORK SERVICE, DWM, font driver host) and session 0 services are
// never closed, nor anything on the essentials list.
const { execFile } = require('child_process');
const { WIN_ESSENTIALS, isAlwaysAllowed } = require('../main/apps');
const killlog = require('../shared/killlog');

// Extra Windows bits that run in the user's session and must keep working.
const EXTRA_ESSENTIALS = new Set([
  'consent.exe', 'smartscreen.exe', 'tabtip.exe', 'useroobebroker.exe', 'openwith.exe',
  'pickerhost.exe', 'filecoauth.exe', 'credentialuibroker.exe', 'securityhealthhost.exe',
  'werfault.exe', 'wermgr.exe', 'unsecapp.exe', 'sppextcomobj.exe',
  // Windows Security / SmartScreen / UAC windows ("Windows protected your PC", "Run anyway")
  'sechealthui.exe', 'securityhealthsystray.exe', 'securityhealthservice.exe', 'smartscreensettings.exe',
  'applicationframehost.exe', 'runtimebroker.exe', 'dllhost.exe'
]);
const SERVICE_USERS = /^(nt authority\\|window manager\\|font driver host\\|n\/a$)/i;

let busy = false;

function normalize(names) {
  return new Set((names || []).map(s => {
    let x = String(s).trim().toLowerCase();
    if (x && !x.endsWith('.exe')) x += '.exe';
    return x;
  }).filter(Boolean));
}

// tasklist /v (as SYSTEM) gives image, pid, session name, session #, ..., user.
function listUserProcesses() {
  return new Promise(resolve => {
    execFile('tasklist', ['/v', '/fo', 'csv', '/nh'], { maxBuffer: 1 << 25, windowsHide: true }, (err, out) => {
      if (err || !out) return resolve([]);
      const rows = [];
      for (const line of out.split(/\r?\n/)) {
        const cols = line.match(/"([^"]*)"/g);
        if (!cols || cols.length < 7) continue;
        const c = cols.map(x => x.slice(1, -1));
        rows.push({ image: c[0].toLowerCase(), pid: c[1], session: Number(String(c[3]).replace(/\D/g, '')) || 0, user: c[6] });
      }
      resolve(rows);
    });
  });
}

async function reconcile(cfg) {
  if (process.platform !== 'win32' || busy) return;
  const af = cfg && cfg.appFilter;
  if (!af || !af.enabled) return;
  busy = true;
  try {
    const allowed = normalize(af.allowedApps);
    for (const p of await listUserProcesses()) {
      if (p.session === 0) continue;                       // services
      if (!p.user || SERVICE_USERS.test(p.user)) continue;  // Windows' own accounts
      if (WIN_ESSENTIALS.has(p.image) || EXTRA_ESSENTIALS.has(p.image) || isAlwaysAllowed(p.image, { installers: !!cfg.allowListInstallers }) || allowed.has(p.image)) continue;
      killlog.log(p.image + ' (pid ' + p.pid + ', ' + p.user + ')', 'app allow-list (service)');
      execFile('taskkill', ['/PID', p.pid, '/F'], { windowsHide: true }, () => {});
    }
  } catch (e) {} finally { busy = false; }
}

module.exports = { reconcile };
