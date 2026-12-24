// Trickster 3 opens ordinary Firefox windows with the filter built into each profile,
// so they can't send the extension's heartbeats. Its guard reports each protected
// profile folder instead. When Firefox has to be closed, windows using a folder that
// reported recently are kept and every other Firefox window is closed.
const { execFile } = require('child_process');

const FRESH_MS = 45000;   // Trickster reports every 10 seconds
const SCAN_MS = 12000;    // listing command lines is slow, so not on every tick
const reports = new Map(); // profile folder -> last report
let lastScan = 0;

const tidy = s => String(s).replace(/"/g, '').replace(/\//g, '\\').toLowerCase();

function report(dir) { if (dir) reports.set(tidy(dir), Date.now()); }

function freshDirs(now = Date.now()) {
  for (const [dir, at] of reports) if (now - at >= FRESH_MS) reports.delete(dir);
  return [...reports.keys()];
}

// procs: [{ pid, ppid, cmd }], all Firefox. Returns the pids that aren't protected.
function unprotected(procs, dirs) {
  const keep = new Set(procs.filter(p => dirs.some(d => (tidy(p.cmd) + ' ').includes('-profile ' + d + ' '))).map(p => p.pid));
  for (let grew = true; grew;) { // a window's tabs are child processes
    grew = false;
    for (const p of procs) if (!keep.has(p.pid) && keep.has(p.ppid)) { keep.add(p.pid); grew = true; }
  }
  return procs.filter(p => !keep.has(p.pid)).map(p => p.pid);
}

function parse(out) {
  return out.split(/\r?\n/).map(l => l.match(/^\s*(\d+)\s+(\d+)\s*(.*)$/)).filter(Boolean)
    .map(m => ({ pid: +m[1], ppid: +m[2], cmd: m[3] }));
}

function firefoxProcesses() {
  const win = process.platform === 'win32';
  const ps = "Get-CimInstance Win32_Process -Filter \"name='firefox.exe'\" | " +
    "ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }";
  const [file, args] = win ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]] : ['ps', ['-axww', '-o', 'pid=,ppid=,command=']];
  return new Promise(resolve => {
    execFile(file, args, { maxBuffer: 1 << 24, windowsHide: true, timeout: 15000 }, (err, out) => {
      if (err) return resolve([]);
      const all = parse(out);
      resolve(win ? all : all.filter(p => /\/firefox\.app\/contents\/macos\//i.test(p.cmd)));
    });
  });
}

function kill(pid) {
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/F'], () => {});
  else try { process.kill(pid, 'SIGKILL'); } catch {}
}

// Returns false if no Trickster profile is open, so the caller closes Firefox as usual.
async function closeOtherFirefox() {
  const dirs = freshDirs();
  if (!dirs.length) return false;
  if (Date.now() - lastScan < SCAN_MS) return true;
  lastScan = Date.now();
  unprotected(await firefoxProcesses(), dirs).forEach(kill);
  return true;
}

module.exports = { report, freshDirs, unprotected, parse, closeOtherFirefox };
