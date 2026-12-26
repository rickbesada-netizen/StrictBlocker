// USB-stick sync: no account or internet needed.
//
// Set a stick up once (Account & sync -> "Set up a USB stick"): that creates a
// "StrictBlocker Sync" folder on it. From then on, plugging that stick into ANY
// PC running StrictBlocker syncs that PC with the stick automatically:
//   - block lists, web allow-list, adult filter
//   - Strict Mode (on/off, timer, password, cooldown, schedule), weekly window,
//     browser enforcement, app allow-list
// Newest change wins, using the same safety rules as cloud sync
// (settingsSync.js): anything stricter is applied; anything that would weaken
// a PC that's in Strict Mode is refused, and that PC's stricter state is
// written to the stick instead so it spreads to the next PC.
const fs = require('fs');
const path = require('path');
const os = require('os');
const settingsSync = require('./settingsSync');

const FOLDER = 'StrictBlocker Sync';
const FILE = 'strictblocker-sync.json';

// Every place a removable drive can show up.
function candidateRoots() {
  const roots = [];
  if (process.platform === 'win32') {
    for (let c = 68; c <= 90; c++) roots.push(String.fromCharCode(c) + ':\\'); // D: .. Z:
  } else {
    const user = os.userInfo().username;
    for (const base of ['/Volumes', `/media/${user}`, `/run/media/${user}`, '/media', '/mnt']) {
      try { for (const n of fs.readdirSync(base)) roots.push(path.join(base, n)); } catch (e) {}
    }
  }
  return roots;
}

function findSticks() {
  const out = [];
  for (const r of candidateRoots()) {
    const dir = path.join(r, FOLDER);
    try { if (fs.statSync(dir).isDirectory()) out.push(dir); } catch (e) {}
  }
  return out;
}

function readFile(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')); } catch (e) { return {}; }
}
function writeFile(dir, data) {
  const f = path.join(dir, FILE), tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
}
function mtime(dir) {
  try { return fs.statSync(path.join(dir, FILE)).mtimeMs; } catch (e) { return 0; }
}

/**
 * deps: {
 *   store,                       // store.get()/store.set()
 *   listsSnapshot(s),            // what to put on the stick for lists
 *   applyLists(data) -> bool,    // apply lists from the stick (false = refused, e.g. locked)
 *   onChanged(),                 // refresh engine + UI after an apply
 *   deviceName
 * }
 */
function create(deps) {
  const { store } = deps;
  // Lists first: applyLists() saves the store itself, settings are applied after.
  const KEYS = ['lists', ...settingsSync.SECTIONS];
  const seen = new Map();   // stick dir -> file mtime we last synced against
  let lastLocalSig = '';
  let status = { lastSync: 0, stick: '', error: '' };

  // The stick's copy wins if it's newer, or if this PC has never synced (time 0).
  const stickWins = (remote, localAt) => !!remote && (Number(remote._at) > localAt || (!localAt && remote._at !== undefined));

  function snap(s, key) { return key === 'lists' ? deps.listsSnapshot(s) : settingsSync.snapshot(s, key); }

  // Remember WHEN each part last changed on this PC (persisted), so the stick
  // can tell which side is newer.
  function trackLocal() {
    const s = store.get();
    let dirty = false;
    if (!s.usbSync) {
      // First time: record the current state with time 0, so a PC that has
      // never synced takes the stick's settings instead of wiping them.
      s.usbSync = { snaps: {}, changedAt: {} };
      for (const k of KEYS) { s.usbSync.snaps[k] = settingsSync.canon(snap(s, k)); s.usbSync.changedAt[k] = 0; }
      dirty = true;
    }
    const u = s.usbSync;
    for (const k of KEYS) {
      const c = settingsSync.canon(snap(s, k));
      if (u.snaps[k] !== c) { u.snaps[k] = c; u.changedAt[k] = Date.now(); dirty = true; }
    }
    if (dirty) store.set(s);
    return u;
  }

  function syncWith(dir) {
    const file = readFile(dir);
    const parts = file.parts || {};
    let s = store.get();
    let u = trackLocal();
    let changed = false;

    for (const k of KEYS) {
      const remote = parts[k];
      if (!stickWins(remote, u.changedAt[k] || 0)) continue; // ours is newer
      if (k === 'lists') {
        if (deps.applyLists(remote)) { changed = true; s = store.get(); u = s.usbSync; }
        // refused (PC locked): leave the stick's newer lists for later
        else continue;
      } else {
        const res = settingsSync.apply(s, k, remote);
        if (res === 'refused') { u.changedAt[k] = Date.now(); continue; } // ours is stricter -> wins
        if (res === 'applied') changed = true;
      }
      u.snaps[k] = settingsSync.canon(snap(s, k));
      u.changedAt[k] = Number(remote._at) || Date.now();
    }
    s.usbSync = u;
    store.set(s);
    if (changed) { try { deps.onChanged(); } catch (e) {} }

    // Write the winner for each part back to the stick.
    const out = { v: 1, app: 'StrictBlocker', updatedBy: deps.deviceName, updatedAt: Date.now(), parts: {} };
    for (const k of KEYS) {
      const remote = parts[k];
      const localAt = u.changedAt[k] || 0;
      out.parts[k] = stickWins(remote, localAt)
        ? remote
        : Object.assign({}, snap(s, k), { _at: localAt, _by: deps.deviceName });
    }
    writeFile(dir, out);
    seen.set(dir, mtime(dir));
    status = { lastSync: Date.now(), stick: dir, error: '' };
  }

  // Called every few seconds: sync when a stick is plugged in, when the stick
  // was changed by another PC, or when something changed on this PC.
  function tick() {
    if (store.get().usbSyncEnabled === false) return;
    const u = trackLocal();
    const sig = KEYS.map(k => u.changedAt[k] || 0).join(',');
    const localChanged = sig !== lastLocalSig;
    lastLocalSig = sig;
    const sticks = findSticks();
    for (const dir of [...seen.keys()]) if (!sticks.includes(dir)) seen.delete(dir); // unplugged
    for (const dir of sticks) {
      if (seen.has(dir) && seen.get(dir) === mtime(dir) && !localChanged) continue;
      try { syncWith(dir); } catch (e) { status = { ...status, stick: dir, error: String(e && e.message || e) }; }
    }
  }

  function setup(root) {
    const dir = path.join(root, FOLDER);
    fs.mkdirSync(dir, { recursive: true });
    // A brand-new stick takes THIS PC's settings.
    if (!readFile(dir).parts) {
      trackLocal();
      const s = store.get();
      for (const k of KEYS) s.usbSync.changedAt[k] = Date.now();
      store.set(s);
    }
    fs.writeFileSync(path.join(dir, 'README.txt'),
      'This stick syncs StrictBlocker between PCs.\r\n' +
      'Plug it into any PC with StrictBlocker running and it syncs automatically.\r\n' +
      'Delete this folder to stop using the stick for sync.\r\n');
    syncWith(dir);
    return dir;
  }

  return {
    tick,
    setup,
    sticks: findSticks,
    syncNow() { for (const d of findSticks()) syncWith(d); return status; },
    status() { return { ...status, sticks: findSticks(), enabled: store.get().usbSyncEnabled !== false }; }
  };
}

module.exports = { create, FOLDER };
