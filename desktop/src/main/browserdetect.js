// Finds browsers by WHAT THEY ARE, not by name.
//
// The name lists in browserwatch.js only catch browsers we've heard of. An
// anti-detect browser we don't know, or a known one whose .exe was renamed
// ("notchrome.exe"), sails straight past them. This looks inside each running
// program for a browser ENGINE instead:
//   - Chromium-based (Chrome, Edge, Brave, GoLogin/Orbita, AdsPower, Dolphin...):
//     the engine library chrome.dll / msedge.dll, or a *_elf.dll next to
//     Chromium's V8 snapshot. macOS: a "<Something> Framework.framework" of a
//     Chromium browser in Contents/Frameworks.
//   - Firefox-based (Firefox, LibreWolf, Mullvad, Tor, Multilogin Stealthfox...):
//     xul.dll plus omni.ja. macOS: Contents/MacOS/XUL.
// Apps that merely EMBED a browser engine to draw their own window (Electron
// apps like Discord/VS Code/Slack, Edge WebView2 users, Steam's CEF) are not
// browsers you can type an address into, and are skipped.
//
// Results are cached per executable path, and the full process list (which
// needs paths) is only fetched every SCAN_MS, so this stays cheap.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SCAN_MS = 12000;

// Never classify these, whatever they contain.
const WIN_SKIP = new Set([
  'msedgewebview2.exe',   // WebView2: the engine Windows apps embed, not a browser
  'thunderbird.exe',      // mail client built on Firefox's engine
  'strictblocker.exe', 'appblocker.exe', 'electron.exe'
]);
const MAC_SKIP = new Set(['thunderbird', 'strictblocker', 'appblocker', 'electron']);

const cache = new Map();      // exe path -> 'chromium' | 'firefox' | null
let lastScan = 0;
let lastFound = [];           // [{ name, path, engine }]

function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

function listDir(p) {
  try { return fs.readdirSync(p); } catch { return []; }
}

// --- Windows ---

function classifyWin(exePath) {
  const dir = path.dirname(exePath);
  const lowerDir = dir.toLowerCase();
  // Windows' own folders and WebView2's runtime folder.
  if (lowerDir.startsWith((process.env.SystemRoot || 'C:\\Windows').toLowerCase())) return null;
  if (lowerDir.includes('\\edgewebview\\')) return null;
  // Electron / embedded apps keep their own code in resources\app.asar.
  if (exists(path.join(dir, 'resources', 'app.asar')) || exists(path.join(dir, 'resources', 'app'))) return null;
  // Chromium browsers keep the engine in the exe's folder or in a version folder
  // under it (e.g. Chrome\Application\131.0.6778.86\chrome.dll).
  const dirs = [dir, ...listDir(dir).filter(n => /^\d+\.\d+/.test(n)).map(n => path.join(dir, n))];
  for (const d of dirs) {
    const files = listDir(d).map(f => f.toLowerCase());
    const has = f => files.includes(f);
    if (has('chrome.dll') || has('msedge.dll')) return 'chromium';
    if (files.some(f => f.endsWith('_elf.dll')) && (has('v8_context_snapshot.bin') || has('snapshot_blob.bin'))
        && !has('libcef.dll')) return 'chromium';
    if (has('xul.dll') && (has('omni.ja') || exists(path.join(d, 'browser', 'omni.ja')))) return 'firefox';
  }
  return null;
}

function winProcesses() {
  // Name + full path of every process this user can see.
  const ps = 'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | ' +
    'ForEach-Object { $_.Name + "|" + $_.ExecutablePath }';
  return new Promise(resolve => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { maxBuffer: 1 << 24, windowsHide: true, timeout: 15000 }, (err, out) => {
        if (err || !out) return resolve([]);
        resolve(out.split(/\r?\n/).map(l => {
          const i = l.indexOf('|');
          return i > 0 ? { name: l.slice(0, i).trim().toLowerCase(), path: l.slice(i + 1).trim() } : null;
        }).filter(Boolean));
      });
  });
}

// --- macOS ---

const MAC_CHROMIUM_FRAMEWORK = /(chrom|chrome|edge|brave|opera|vivaldi|yandex|orbita|arc|browser|sunbrowser|mimic).*framework\.framework$/i;

function macBundle(exePath) {
  const m = exePath.match(/^(.*?\.app)\/Contents\/MacOS\/[^/]+$/);
  return m ? m[1] : null;  // only the app's MAIN executable, not its helpers
}

function classifyMac(exePath) {
  const bundle = macBundle(exePath);
  if (!bundle) return null;
  if (bundle.startsWith('/System/')) return null;
  const frameworks = listDir(path.join(bundle, 'Contents', 'Frameworks'));
  if (frameworks.some(f => /^electron framework\.framework$/i.test(f))) return null;
  if (frameworks.some(f => MAC_CHROMIUM_FRAMEWORK.test(f))) return 'chromium';
  if (exists(path.join(bundle, 'Contents', 'MacOS', 'XUL')) ||
      exists(path.join(bundle, 'Contents', 'Resources', 'omni.ja'))) return 'firefox';
  return null;
}

function macProcesses() {
  return new Promise(resolve => {
    execFile('ps', ['-axo', 'comm='], { maxBuffer: 1 << 24 }, (err, out) => {
      if (err || !out) return resolve([]);
      resolve(out.split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith('/'))
        .map(p => ({ name: path.basename(p).toLowerCase(), path: p })));
    });
  });
}

// Browsers running right now that aren't in `knownNames` (lower-cased process
// names browserwatch already handles). Returns [{ name, path, engine }].
async function findUnknownBrowsers(knownNames) {
  const now = Date.now();
  if (now - lastScan < SCAN_MS) return lastFound;
  lastScan = now;
  const win = process.platform === 'win32';
  if (!win && process.platform !== 'darwin') return (lastFound = []);
  const procs = win ? await winProcesses() : await macProcesses();
  const skip = win ? WIN_SKIP : MAC_SKIP;
  const known = new Set(knownNames.map(s => s.toLowerCase()));
  const found = [];
  const seen = new Set();
  for (const p of procs) {
    if (skip.has(p.name) || known.has(p.name) || seen.has(p.path)) continue;
    seen.add(p.path);
    let engine = cache.get(p.path);
    if (engine === undefined) {
      engine = win ? classifyWin(p.path) : classifyMac(p.path);
      cache.set(p.path, engine);
    }
    if (engine) found.push({ name: p.name, path: p.path, engine });
  }
  lastFound = found;
  return found;
}

module.exports = { findUnknownBrowsers, classifyWin, classifyMac };
