// Install official StrictBlocker updates from the SYSTEM helper (Windows).
//
// Why: with admin lockdown the everyday account is a Standard user, so a normal
// installer needs the sealed admin password, which is hidden during Strict
// Mode. Updates are allowed during Strict Mode (only UNINSTALLING is blocked),
// so the helper installs them itself.
//
// Safety: the app can only ASK for an update (update-request.json). The helper
// downloads the installer itself, only from the fixed official release address,
// into a folder only SYSTEM/Administrators can write to, so nobody can swap in
// a different file to run with SYSTEM rights. The installer runs from a
// one-off SYSTEM scheduled task so it isn't killed along with this process
// when the installer stops StrictBlocker. Silent (/S) + --updated: settings and
// admin lockdown are kept, and the uninstall block still applies.
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');

const BASE = 'https://github.com/rickbesada-netizen/StrictBlocker/releases/download/windows-latest';
const TASK = 'StrictBlockerUpdate';
let busy = false;

// Every request has a timeout: a stalled connection used to hang forever and,
// because the helper stayed "busy", no update was ever retried.
function get(url, redirects = 6) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'StrictBlocker-Helper' }, timeout: 30000 }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume(); return resolve(get(new URL(res.headers.location, url).toString(), redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('connection timed out')));
    req.on('error', reject);
  });
}
async function getText(url) {
  const res = await get(url);
  return new Promise((resolve, reject) => { let d = ''; res.setEncoding('utf8'); res.on('data', c => d += c); res.on('end', () => resolve(d)); res.on('error', reject); });
}
async function download(url, dest, onProgress) {
  const res = await get(url);
  const expected = Number(res.headers['content-length']) || 0;
  await new Promise((resolve, reject) => {
    const f = fs.createWriteStream(dest);
    let got = 0, lastPct = -1;
    // No data for 30 s, or longer than 15 min in total = give up (retried).
    let idle = setTimeout(() => res.destroy(new Error('download stalled')), 30000);
    const total = setTimeout(() => res.destroy(new Error('download took too long')), 15 * 60000);
    const done = (fn) => (x) => { clearTimeout(idle); clearTimeout(total); fn(x); };
    res.on('data', (c) => {
      clearTimeout(idle); idle = setTimeout(() => res.destroy(new Error('download stalled')), 30000);
      got += c.length;
      const pct = expected ? Math.floor(got * 100 / expected) : 0;
      if (onProgress && pct !== lastPct && pct % 5 === 0) { lastPct = pct; onProgress(pct); }
    });
    res.on('error', done(reject)); res.on('aborted', done(() => reject(new Error('download interrupted'))));
    res.pipe(f); f.on('finish', () => f.close(done(resolve))); f.on('error', done(reject));
  });
  const got = fs.statSync(dest).size;
  if (expected && got !== expected) throw new Error('download incomplete');
}
const run = (cmd, args) => new Promise(r => execFile(cmd, args, { windowsHide: true }, (e, out) => r({ ok: !e, out: String(out || '') })));
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const writeJson = (f, o) => { try { fs.writeFileSync(f, JSON.stringify(o)); } catch (e) {} };

async function tick(dir, cfg) {
  if (process.platform !== 'win32') return;
  const statusFile = path.join(dir, 'update-status.json');
  const reqFile = path.join(dir, 'update-request.json');

  // After an update, the NEW helper starts: report it finished.
  const st = readJson(statusFile);
  if (st && st.state === 'installing' && Date.now() - (st.t || 0) > 5000) {
    writeJson(statusFile, { id: st.id, state: 'done', t: Date.now() });
    run('schtasks', ['/Delete', '/TN', TASK, '/F']);
  }

  if (busy) return;
  const req = readJson(reqFile);
  if (!req) return;
  try { fs.unlinkSync(reqFile); } catch (e) {}
  if (!req.t || Date.now() - req.t > 10 * 60 * 1000) return;   // stale request
  busy = true;
  try {
    writeJson(statusFile, { id: req.id, state: 'downloading', t: Date.now() });
    // Private download folder: only SYSTEM + Administrators can write.
    const upd = path.join(process.env.ProgramData || 'C:\\ProgramData', 'StrictBlockerUpdate');
    fs.mkdirSync(upd, { recursive: true });
    await run('icacls', [upd, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '/grant:r', '*S-1-5-32-545:(OI)(CI)RX']);
    const info = JSON.parse(await getText(BASE + '/version.json'));
    // During Strict Mode: only if the user allowed it, and only versions that
    // were published BEFORE Strict Mode was turned on (cooling-off), so a
    // bypass written mid-lock can't be installed until the lock is over.
    if (!cfg) throw new Error('settings unreadable, try again');
    const st = cfg.strict || {};
    if (st.enabled) {
      if (!cfg.strictAllowUpdates) throw new Error('updates are locked while Strict Mode is on (turn on "Allow StrictBlocker updates during Strict Mode" while unlocked)');
      const published = Date.parse(info.time || '') || Infinity;
      if (cfg.strictCoolingOff && !(published < (st.activatedAt || 0))) throw new Error('this version was published after you turned Strict Mode on, so it can only be installed once Strict Mode is off');
    }
    const exeName = String(info.exe || ('StrictBlocker-Setup-' + info.version + '.exe'));
    if (!/^[\w.\-]+\.exe$/.test(exeName)) throw new Error('bad installer name');
    const exe = path.join(upd, 'StrictBlocker-Setup.exe');
    try { fs.unlinkSync(exe); } catch (e) {}
    // Up to 3 tries, with progress shown on the Updates card.
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await download(BASE + '/' + encodeURIComponent(exeName), exe,
          (pct) => writeJson(statusFile, { id: req.id, state: 'downloading', pct, attempt, t: Date.now() }));
        lastErr = null; break;
      } catch (e) { lastErr = e; try { fs.unlinkSync(exe); } catch (x) {} }
    }
    if (lastErr) throw lastErr;

    writeJson(statusFile, { id: req.id, state: 'installing', build: info.build, t: Date.now() });
    await run('schtasks', ['/Create', '/TN', TASK, '/SC', 'ONCE', '/ST', '23:59', '/RU', 'SYSTEM', '/RL', 'HIGHEST', '/F',
      '/TR', '"' + exe + '" /S --updated']);
    const r = await run('schtasks', ['/Run', '/TN', TASK]);
    if (!r.ok) throw new Error('could not start the installer');
  } catch (e) {
    writeJson(statusFile, { id: req.id, state: 'error', err: String(e && e.message || e), t: Date.now() });
  } finally { busy = false; }
}

module.exports = { tick };
