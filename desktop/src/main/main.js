const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog, shell, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { configDir } = require('../shared/paths');
const { Store } = require('./store');
const { Engine } = require('./engine');
const strict = require('./strict');
const apps = require('./apps');
const lock = require('../shared/lock');
const guard = require('../shared/scheduleGuard');
const { rangeActive } = require('../shared/schedule');
const weekly = require('../shared/weekly');
const extserver = require('./extserver');
const browserwatch = require('./browserwatch');
const policy = require('./policy');
const bitlocker = require('./bitlocker');
const sync = require('./sync');
const settingsSync = require('./settingsSync');
const usbSyncMod = require('./usbSync');

// Only ever run ONE instance. A second launch just focuses the first window,
// instead of a second copy fighting over the hosts file (causes EBUSY).
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { showWindow(); });
}

let win = null;
let tray = null;
let store = null;
let engine = null;

// One central Strict Mode governs everything on this device.
function anyLockOn() {
  return lock.isOn(store.get().strict);
}

// When the weekly unlock window is enabled it guarantees a free period every
// week (that 1+ minute is the user's immunity), so a schedule is then allowed to
// cover the whole day (00:00-23:59). Without a weekly window, a schedule must
// leave at least one free minute itself.
function weeklyGrace() {
  const w = store.get().weeklyWindow;
  return !!(w && w.enabled && (Number(w.minutes) || 0) >= 1);
}

// Every schedule that governs this device (block lists + the strict follow-
// schedules), used to check a free minute exists somewhere.
function allScheduleRanges() {
  const s = store.get();
  const out = [];
  for (const l of (s.lists || [])) if (l.scheduleEnabled) out.push(...(l.ranges || []));
  const st = s.strict || {};
  if ((st.methods || []).includes('schedule')) out.push(...(st.ranges || []));
  return out;
}

// Names of what's currently locked, for error messages.
function lockBlockers() {
  return lock.isOn(store.get().strict) ? ['Strict Mode (Strict Mode tab)'] : [];
}

// ---- Cloud sync helpers (block definitions + remote Strict commands) ----
let applyingRemote = false;
let lastPushedJson = '';

// The slice of config that syncs across devices: the BLOCKS themselves, not the
// per-device lock state (each device arms Strict itself).
function syncableConfig(s) {
  return {
    source: 'desktop',
    lists: (s.lists || []).map(l => ({
      id: l.id, name: l.name, websites: l.websites || [], apps: l.apps || [],
      exceptions: l.exceptions || [], scheduleEnabled: !!l.scheduleEnabled, ranges: l.ranges || [],
      enabled: l.enabled !== false, strict: settingsSync.lockOut(l.strict)
    })),
    adultFilter: !!s.adultFilter,
    webFilter: { enabled: !!(s.webFilter && s.webFilter.enabled), allowedSites: (s.webFilter && s.webFilter.allowedSites) || [] }
    // The admin-password / BitLocker vault is intentionally NOT synced - it stays
    // local to this PC only.
  };
}

// Merge block lists / web filter from another PC into settings object `s`.
// mode: 'replace' (take theirs), 'union' (keep ours + take/add theirs: first
// sync) or 'stricter' (locked: only changes that add blocking).
function mergeListsInto(s, data, mode) {
  const remote = data.lists || [];
  // A list's on/off switch and its own lock sync too (older devices don't send
  // them; then this PC keeps its own). Switching a locked list off is refused.
  const listLock = (rl, o) => rl.strict ? settingsSync.mergeLock(s, o.strict, rl.strict).lock : lock.normalize(o.strict);
  const listOn = (rl, o, lk) => {
    const cur = (o.enabled !== undefined) ? o.enabled !== false : true;
    if (typeof rl.enabled !== 'boolean') return cur;
    if (!rl.enabled && cur && (lock.isOn(lk) || mode === 'stricter')) return cur;
    return rl.enabled;
  };
  const fresh = (rl, o = {}) => {
    const lk = listLock(rl, o);
    return {
      id: rl.id, name: rl.name, websites: rl.websites || [], apps: rl.apps || [],
      exceptions: rl.exceptions || [], scheduleEnabled: !!rl.scheduleEnabled, ranges: rl.ranges || [],
      enabled: listOn(rl, o, lk), strict: lk
    };
  };
  const byId = new Map((s.lists || []).map(l => [l.id, l]));
  if (mode === 'stricter') {
    const merged = (s.lists || []).map(l => {
      const rl = remote.find(x => x.id === l.id);
      if (!rl) return l;
      const lk = listLock(rl, l);
      const base = Object.assign({}, l, { strict: lk, enabled: listOn(rl, l, lk) });
      const cand = Object.assign({}, base, { name: rl.name, websites: rl.websites || [], apps: rl.apps || [],
        exceptions: rl.exceptions || [], scheduleEnabled: !!rl.scheduleEnabled, ranges: rl.ranges || [] });
      return weakens(l, cand) ? base : cand;
    });
    for (const rl of remote) if (!byId.has(rl.id)) merged.push(fresh(rl));
    s.lists = merged;
    if (data.adultFilter === true) s.adultFilter = true;
    const wf = s.webFilter || {};
    if (data.webFilter && data.webFilter.enabled && !wf.enabled) s.webFilter = { enabled: true, allowedSites: data.webFilter.allowedSites || [] };
    else if (data.webFilter && wf.enabled && data.webFilter.enabled)
      s.webFilter = { enabled: true, allowedSites: (wf.allowedSites || []).filter(x => (data.webFilter.allowedSites || []).includes(x)) };
    return;
  }
  const taken = remote.map(rl => fresh(rl, byId.get(rl.id)));
  if (mode === 'union') {
    const ids = new Set(remote.map(r => r.id));
    s.lists = [...(s.lists || []).filter(l => !ids.has(l.id)), ...taken];
    if (data.adultFilter === true) s.adultFilter = true;
    if (data.webFilter && data.webFilter.enabled && !(s.webFilter || {}).enabled) s.webFilter = { enabled: true, allowedSites: data.webFilter.allowedSites || [] };
    return;
  }
  s.lists = taken;
  if (typeof data.adultFilter === 'boolean') s.adultFilter = data.adultFilter;
  if (data.webFilter) s.webFilter = { enabled: !!data.webFilter.enabled, allowedSites: data.webFilter.allowedSites || [] };
}
let newListsSeen = false;   // account has the per-platform "desktopLists" slot

function applyRemoteConfig(data) {
  if (!data) return;
  // The old shared "configs" row (phones and PCs overwrote each other there)
  // is ignored once the account has the per-platform list slot.
  if (newListsSeen && store.get().syncSettings !== false) return;
  // Only apply block lists written by another DESKTOP (ignore the phone's
  // different list shape so it can't mangle desktop lists).
  if (data.source && data.source !== 'desktop') return;
  const s = store.get();
  // Locked: still take changes that only ADD blocking (new lists, more sites or
  // apps, filter switched on); never anything that weakens this PC. Anything we
  // kept that's stricter than the cloud copy gets pushed back up by the sync loop.
  if (anyLockOn()) {
    const byIdL = new Map((s.lists || []).map(l => [l.id, l]));
    const remoteIds = new Set((data.lists || []).map(l => l.id));
    const merged = (s.lists || []).map(l => {
      const rl = (data.lists || []).find(x => x.id === l.id);
      if (!rl) return l;                                   // deleted remotely: keep
      const cand = Object.assign({}, l, {
        name: rl.name, websites: rl.websites || [], apps: rl.apps || [],
        exceptions: rl.exceptions || [], scheduleEnabled: !!rl.scheduleEnabled, ranges: rl.ranges || []
      });
      return weakens(l, cand) ? l : cand;
    });
    for (const rl of (data.lists || [])) {
      if (byIdL.has(rl.id)) continue;                      // brand-new list: add it
      merged.push({ id: rl.id, name: rl.name, websites: rl.websites || [], apps: rl.apps || [],
        exceptions: rl.exceptions || [], scheduleEnabled: !!rl.scheduleEnabled, ranges: rl.ranges || [],
        enabled: true, strict: lock.normalize() });
    }
    s.lists = merged;
    if (data.adultFilter === true) s.adultFilter = true;
    const wf = s.webFilter || {};
    if (data.webFilter && data.webFilter.enabled && !wf.enabled) {
      s.webFilter = { enabled: true, allowedSites: data.webFilter.allowedSites || [] };   // switching ON = stricter
    } else if (data.webFilter && wf.enabled && data.webFilter.enabled) {
      // allow-list: removing allowed sites is stricter, adding is weaker
      s.webFilter = { enabled: true, allowedSites: (wf.allowedSites || []).filter(x => (data.webFilter.allowedSites || []).includes(x)) };
    }
    applyingRemote = true;
    store.set(s); try { engine.tick(); } catch (e) {}
    applyingRemote = false;
    if (win && !win.isDestroyed()) win.webContents.send('cloud:changed');
    return true;
  }
  const byId = new Map((s.lists || []).map(l => [l.id, l]));
  s.lists = (data.lists || []).map(rl => {
    const o = byId.get(rl.id) || {};
    return {
      id: rl.id, name: rl.name, websites: rl.websites || [], apps: rl.apps || [],
      exceptions: rl.exceptions || [], scheduleEnabled: !!rl.scheduleEnabled, ranges: rl.ranges || [],
      enabled: (o.enabled !== undefined) ? o.enabled : true,
      strict: lock.normalize(o.strict)
    };
  });
  if (typeof data.adultFilter === 'boolean') s.adultFilter = data.adultFilter;
  if (data.webFilter) s.webFilter = { enabled: !!data.webFilter.enabled, allowedSites: data.webFilter.allowedSites || [] };
  applyingRemote = true;
  store.set(s); try { engine.tick(); } catch (e) {}
  applyingRemote = false;
  lastPushedJson = JSON.stringify(syncableConfig(store.get()));
  if (win && !win.isDestroyed()) win.webContents.send('cloud:changed');
  return true;
}

let usbSync = null;
let exportAdminPw = () => '';   // set once the admin helpers are defined

// ---- Settings + Strict Mode sync (shared with the phone) ----
const settingsTracker = settingsSync.createTracker();
settingsSync.setListsHooks({
  snapshot: (s) => { const c = syncableConfig(s); delete c.source; return c; },
  merge: mergeListsInto,
  anyLock: () => anyLockOn()
});
let settingsPushing = false;
// Shown under Account & sync so you can see sync actually happening.
const syncActivity = { sent: null, received: null, error: '' };
const SECTION_NAMES = { desktopLists: 'block lists', strict: 'Strict Mode', weeklyWindow: 'weekly window',
  adultFilter: 'adult filter', desktop: 'allow-list & PC settings' };

async function pushSettings(pushBack = []) {
  if (settingsPushing || !sync.isSignedIn() || store.get().syncSettings === false) return;
  const built = settingsTracker.buildPatch(store.get(), sync.getDeviceId(), pushBack);
  if (!built) return;
  settingsPushing = true;
  try {
    if (await sync.mergeSettings(built.patch)) {
      built.commit();
      syncActivity.sent = { t: Date.now(), what: Object.keys(built.patch).map(k => SECTION_NAMES[k] || k) };
      syncActivity.error = '';
    } else syncActivity.error = (sync.status().lastError || 'Could not reach your account');
  } finally { settingsPushing = false; }
}

function applyRemoteSettings(data) {
  if (!data || store.get().syncSettings === false) return;
  if (data.desktopLists) newListsSeen = true;
  const s = store.get();
  const { changed, pushBack } = settingsTracker.applyRemote(s, data, sync.getDeviceId());
  if (changed) syncActivity.received = { t: Date.now(), what: Object.keys(data).filter(k => SECTION_NAMES[k] && data[k] && data[k]._by !== sync.getDeviceId()).map(k => SECTION_NAMES[k]) };
  if (changed) {
    store.set(s);
    try { engine.tick(); } catch (e) {}
    if (win && !win.isDestroyed()) win.webContents.send('cloud:changed');
  }
  // Sections this PC refused (it's stricter) or that the cloud doesn't have yet.
  pushSettings(pushBack);
}

// Settings this PC couldn't take yet because it was locked: look again every
// minute, so they apply by themselves as soon as this PC's own lock allows.
setInterval(() => {
  try { if (settingsTracker.hasPending() && sync.isSignedIn()) sync.pullSettings(); } catch (e) {}
}, 60000);

// A command from another device (e.g. your phone telling this laptop to lock).
function handleCommand(c) {
  if (!c || !c.type) return;
  const s = store.get();
  if (c.type === 'strict_on' || c.type === 'lock_all') {
    if (!lock.isOn(s.strict)) { s.strict = lock.activate(s.strict, {}); store.set(s); try { engine.tick(); } catch (e) {} }
  } else if (c.type === 'strict_off') {
    // Still obeys this device's unlock method - remote can't bypass a real lock.
    const res = lock.attemptUnlock(s.strict, {}); s.strict = res.lock; store.set(s); try { engine.tick(); } catch (e) {}
  }
  if (win && !win.isDestroyed()) win.webContents.send('cloud:changed');
}

// Is a particular list locked (its own strict, or the global strict)?
function listLocked(list) {
  // Central Strict Mode locks every list.
  return lock.isOn(store.get().strict);
}

// Would `after` block less than `before`? (add-only guard for locked lists.)
function weakens(before, after) {
  if (!before) return false;
  const inAll = (a, b) => (a || []).every(x => (b || []).includes(x));
  if (!inAll(before.apps, after.apps)) return true;
  if (!inAll(before.websites, after.websites)) return true;
  // Adding a Website Exception loosens the block, so it counts as weakening
  // (can't add exceptions while the list is locked).
  const exBefore = new Set(before.exceptions || []);
  if ((after.exceptions || []).some(x => !exBefore.has(x))) return true;
  if (!before.scheduleEnabled && after.scheduleEnabled) return true; // all-day -> scheduled = weaker
  if (before.scheduleEnabled && after.scheduleEnabled) {
    // Every day/half-hour the old config blocked must still be blocked.
    // Build a clean date for each (weekday, minute) from a fixed Sunday.
    const sunday = new Date();
    sunday.setHours(0, 0, 0, 0);
    sunday.setDate(sunday.getDate() - sunday.getDay()); // this week's Sunday
    for (let day = 0; day < 7; day++) {
      for (let mins = 0; mins < 1440; mins += 30) {
        const d = new Date(sunday);
        d.setDate(sunday.getDate() + day);
        d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
        const beforeOn = (before.ranges || []).some(r => rangeActive(r, d));
        const afterOn = (after.ranges || []).some(r => rangeActive(r, d));
        if (beforeOn && !afterOn) return true;
      }
    }
  }
  return false;
}

// Keep the companion extension force-installed in every Chromium browser, and
// re-assert it so deleting the policy only lasts until the next check. The
// extension does nothing unless there's something to block, so it's safe to
// keep installed always.
function ensureExtension() {
  // Single source of truth: install while enabled, actively remove while not.
  // Re-asserted every 10s, so a user can't delete the policy by hand - it only
  // comes off via the in-app toggle (which is itself locked while any lock is on).
  try { policy.apply(store.get().extensionEnabled !== false); } catch {}
}
function applyWebPolicy() { ensureExtension(); }

// Manual install for Chrome / Edge / Brave while the Web Store hasn't approved
// the extension yet. Chrome on a home Windows PC only auto-installs extensions
// from the Web Store, so: copy the extension out to a normal folder, open it,
// and open the browser's extensions page so it can be added with "Load unpacked".
ipcMain.handle('ext:installManually', async (_e, browser) => {
  const fs = require('fs');
  const { execFile } = require('child_process');
  try {
    const src = path.join(__dirname, '..', 'extension');
    const dest = path.join(app.getPath('documents'), 'StrictBlocker Extension');
    fs.mkdirSync(dest, { recursive: true });
    for (const f of fs.readdirSync(src)) {
      if (/\.(crx|txt)$/i.test(f)) continue;
      fs.writeFileSync(path.join(dest, f), fs.readFileSync(path.join(src, f)));
    }
    const b = ['chrome', 'edge', 'brave'].includes(browser) ? browser : 'chrome';
    browserwatch.holdOff([b], anyLockOn());
    if (process.platform === 'win32') {
      const exe = { chrome: 'chrome', edge: 'msedge', brave: 'brave' }[b];
      const page = { chrome: 'chrome://extensions', edge: 'edge://extensions', brave: 'brave://extensions' }[b];
      execFile('cmd', ['/c', 'start', '', exe, page], { windowsHide: true }, () => {});
    } else {
      const appName = { chrome: 'Google Chrome', edge: 'Microsoft Edge', brave: 'Brave Browser' }[b];
      execFile('open', ['-a', appName, '--args', b + '://extensions'], () => {});
    }
    shell.openPath(dest);
    return { ok: true, folder: dest };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

function createWindow() {
  win = new BrowserWindow({
    width: 980, height: 740, minWidth: 820, minHeight: 580,
    backgroundColor: '#0A0A12', title: 'StrictBlocker',
    icon: path.join(__dirname, '..', '..', 'build',
      process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false
    }
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('close', (e) => {
    if (anyLockOn() && !app.isQuitting) { e.preventDefault(); win.hide(); }
  });
  // When the window is actually destroyed (closed while unlocked), forget it so
  // the next "open" rebuilds it instead of touching a destroyed object.
  win.on('closed', () => { win = null; });
}

// Always-safe way to bring the app forward: rebuild the window if it was closed.
function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

function buildTray() {
  const img = nativeImage.createFromPath(
    path.join(__dirname, '..', '..', 'build', process.platform === 'win32' ? 'tray.png' : 'trayTemplate.png')
  );
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
  tray.setToolTip('StrictBlocker');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open StrictBlocker', click: () => showWindow() },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        if (anyLockOn()) { showWindow(); return; } // locked -> can't just quit
        app.isQuitting = true; app.quit();
      }
    }
  ]));
  tray.on('click', () => showWindow());
}

if (gotLock) app.whenReady().then(() => {
  store = new Store();
  engine = new Engine(store);
  engine.start();
  extserver.start(store);
  browserwatch.start(store);
  // When a browser is closed for not having the extension, say so and offer a
  // short window to install it there (rationed: once per 10 minutes per browser).
  const askedClose = new Map();
  browserwatch.setOnClosed((id, nice, canInstall) => {
    const now = Date.now();
    if (now - (askedClose.get(id) || 0) < 120000) return; // don't stack popups
    askedClose.set(id, now);
    const buttons = canInstall ? ['Install the extension in ' + nice, 'OK'] : ['OK'];
    dialog.showMessageBox({
      type: 'warning', title: 'StrictBlocker', buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true,
      message: nice + ' was closed',
      detail: 'The StrictBlocker extension is missing or switched off in ' + nice + '.' +
        (canInstall ? '\n\nClick "Install" to open ' + nice + ' on the extension page. You get 3 minutes to add it (or switch it back on in the add-ons page). After that, ' + nice + ' is closed again if the extension still isn\'t running.' : '')
    }).then(r => {
      if (!canInstall || r.response !== 0) return;
      const res = browserwatch.allowInstall(id, anyLockOn());
      if (!res.ok && res.wait) dialog.showMessageBox({ type: 'info', title: 'StrictBlocker', buttons: ['OK'], message: 'Try again in ' + Math.ceil(res.wait / 60000) + ' minute(s)', detail: 'While Strict Mode is on, the install window can be used once every 10 minutes per browser. With Strict Mode off there is no limit.' });
    }).catch(() => {});
  });
  ensureExtension();

  // Optional cloud sync (no-op unless a Supabase project is configured).
  try { sync.init(store, { onRemoteConfig: applyRemoteConfig, onCommand: handleCommand, onRemoteSettings: applyRemoteSettings }, app.getPath('userData')); } catch (e) {}
  setInterval(() => {
    try {
      if (!sync.configured() || applyingRemote) return;
      const j = JSON.stringify(syncableConfig(store.get()));
      if (j !== lastPushedJson) { lastPushedJson = j; sync.pushConfig(JSON.parse(j)); }
    } catch (e) {}
    pushSettings().catch(() => {});   // Strict Mode / settings changed locally?
  }, 5000);
  // USB-stick sync: plug a set-up stick in and this PC syncs with it.
  usbSync = usbSyncMod.create({
    store,
    deviceName: require('os').hostname(),
    listsSnapshot: syncableConfig,
    applyLists: (data) => {
      // Locked PCs merge too (only stricter changes are taken).
      applyRemoteConfig(data);
      // Unlike a change that CAME from the cloud, lists from the stick must be
      // uploaded to the account too, so clear the "already pushed" marker.
      lastPushedJson = '';
      return true;
    },
    onChanged: () => {
      try { engine.tick(); } catch (e) {}
      if (win && !win.isDestroyed()) win.webContents.send('cloud:changed');
    }
  });
  setInterval(() => { try { usbSync.tick(); } catch (e) {} }, 4000);
  // The two Strict Mode exceptions are now ON by default. Existing installs
  // get them switched on once - but only while unlocked, because switching a
  // loosening option on during a lock is exactly what the lock forbids.
  setInterval(() => {
    try {
      const s = store.get();
      if (s.exceptionsDefaultOnV1 || anyLockOn()) return;
      s.strictAllowUpdates = true; s.allowListInstallers = true; s.exceptionsDefaultOnV1 = true;
      store.set(s);
    } catch (e) {}
  }, 10000);
  setInterval(() => {
    ensureExtension(); // re-assert the force-install policy every 10s
    // Remember the first time the extension connects (unlocks hard enforcement).
    if (extserver.isFresh(180000) && !store.get().extEverConnected) {
      const s = store.get(); s.extEverConnected = true; store.set(s);
    }
  }, 10000);

  createWindow();
  buildTray();
  app.setLoginItemSettings({ openAtLogin: store.get().launchOnStartup !== false });

  // ---------- IPC ----------
  ipcMain.handle('state:get', () => ({
    ...store.get(),
    lastError: engine.lastError,
    extConnected: extserver.isFresh(180000), // is any browser extension alive?
    extBeats: extserver.beatAges()          // per-browser: ms since last heartbeat
  }));

  // Loosening switches: ON only while Strict Mode is off; OFF any time.
  ipcMain.handle('settings:strictOptions', (_e, patch = {}) => {
    const s = store.get();
    for (const k of ['strictAllowUpdates', 'allowListInstallers']) {
      if (typeof patch[k] !== 'boolean' || patch[k] === !!s[k]) continue;
      if (patch[k] && anyLockOn()) return { error: 'Turn Strict Mode off first. Options that loosen it can only be switched on while it\'s off.' };
      s[k] = patch[k];
    }
    // Cooling-off for updates: stricter, so ON any time, OFF only while unlocked.
    if (typeof patch.strictCoolingOff === 'boolean' && patch.strictCoolingOff !== !!s.strictCoolingOff) {
      if (!patch.strictCoolingOff && anyLockOn()) return { error: 'Turn Strict Mode off first. This can only be switched off while it\'s off.' };
      s.strictCoolingOff = patch.strictCoolingOff;
    }
    // Stricter switch: ON any time, OFF only while unlocked.
    if (typeof patch.requireExtension === 'boolean' && patch.requireExtension !== !!s.requireExtension) {
      if (!patch.requireExtension && anyLockOn()) return { error: 'Turn Strict Mode off first. This can only be switched off while it\'s off.' };
      s.requireExtension = patch.requireExtension;
    }
    store.set(s); try { engine.tick(); } catch (e) {}
    return { ...store.get() };
  });

  ipcMain.handle('settings:enforcement', (_e, on) => {
    // Can't turn OFF browser enforcement while the global Strict Mode is on.
    if (!on && lock.isOn(store.get().strict)) return { error: 'Locked by Strict Mode' };
    const s = store.get(); s.strictBrowserEnforcement = !!on; store.set(s);
    return store.get();
  });

  // The ONLY sanctioned way to remove the browser extension. Turning it off
  // lifts the force-install policy (so the browser lets it be removed); turning
  // it on reinstalls it. Removal is blocked while anything is locked, so it can
  // only happen in the weekly buffer window - never as a casual bypass.
  ipcMain.handle('extension:setEnabled', (_e, on) => {
    if (!on && anyLockOn()) {
      const who = lockBlockers();
      return { error: 'Still locked by: ' + who.join('; ') +
        '.\n\nTurn these off first, then you can remove the extension. (This is the weekly-buffer rule — removal is only allowed when every lock is off.)' };
    }
    const s = store.get(); s.extensionEnabled = !!on; store.set(s);
    ensureExtension(); // apply immediately (install or remove now)
    return store.get();
  });

  // ----- Lists -----
  ipcMain.handle('lists:save', (_e, list) => {
    const s = store.get();
    const prev = (s.lists || []).find(l => l.id === list.id);
    // Add-only while locked.
    if (prev && listLocked(prev) && weakens(prev, list)) {
      return { error: 'Locked: you can only add to this list, not remove from it' };
    }
    // Schedule 24/7 guard (waived when a weekly unlock window gives immunity).
    const err = weeklyGrace() ? null : guard.scheduleError(list.scheduleEnabled, list.ranges);
    if (err) return { error: err };
    // Preserve the stored strict lock (it's managed via its own IPC).
    list.strict = lock.normalize(prev ? prev.strict : list.strict);
    const i = (s.lists || []).findIndex(l => l.id === list.id);
    if (i >= 0) s.lists[i] = list; else (s.lists = s.lists || []).push(list);
    store.set(s); engine.tick();
    return store.get();
  });

  ipcMain.handle('lists:delete', (_e, id) => {
    const l = (store.get().lists || []).find(x => x.id === id);
    if (l && listLocked(l)) return { error: 'Locked by Strict Mode' };
    const s = store.get();
    s.lists = (s.lists || []).filter(x => x.id !== id);
    store.set(s); engine.tick();
    return store.get();
  });

  ipcMain.handle('lists:toggle', (_e, { id, enabled }) => {
    const l = (store.get().lists || []).find(x => x.id === id);
    if (!enabled && l && listLocked(l)) return { error: 'Locked by Strict Mode' };
    const s = store.get();
    const t = (s.lists || []).find(x => x.id === id);
    if (t) t.enabled = enabled;
    store.set(s); engine.tick();
    return store.get();
  });

  // Per-list strict: configure unlock methods (only while not locked).
  ipcMain.handle('list:unlock:config', (_e, { id, config }) => {
    const s = store.get();
    const l = (s.lists || []).find(x => x.id === id);
    if (!l) return { error: 'No such list' };
    if (lock.isOn(l.strict)) return { error: 'Unlock methods are locked while this list is locked' };
    const err = configError(config);
    if (err) return { error: err };
    l.strict = applyConfig(l.strict, config);
    store.set(s); return store.get();
  });

  ipcMain.handle('list:strict:activate', (_e, { id }) => {
    if (!store.get().consentAccepted) return { error: 'Please accept the setup disclosure first.' };
    const s = store.get();
    const l = (s.lists || []).find(x => x.id === id);
    if (!l) return { error: 'No such list' };
    l.strict = lock.activate(l.strict, {});
    store.set(s); return store.get();
  });

  ipcMain.handle('list:strict:deactivate', (_e, { id, password }) => {
    const s = store.get();
    const l = (s.lists || []).find(x => x.id === id);
    if (!l) return { error: 'No such list' };
    const res = lock.attemptUnlock(l.strict, { password });
    l.strict = res.lock; store.set(s);
    return { ok: res.ok, reason: res.ok ? undefined : lock.reasonText(res), unlockAt: res.unlockAt, state: store.get() };
  });

  // ----- Running processes -----
  ipcMain.handle('processes:list', async () => apps.listProcesses());
  ipcMain.handle('apps:installed', async () => apps.listInstalledApps());
  // The "flip side" of the allow-lists: what's being closed/blocked right now,
  // so the user can see it. appsBlocked = real apps running but not allowed;
  // webBrowsers = running browsers the web filter closes (can't run the extension
  // / anti-detect browsers).
  ipcMain.handle('filters:blocked', async (_e, allowedApps) => {
    let appsBlocked = [];
    let webBrowsers = [];
    try { appsBlocked = await apps.appsBlockedByAllow(allowedApps || []); } catch (e) {}
    try {
      const running = new Set((await apps.listProcesses()).map(s => s.toLowerCase()));
      const closable = browserwatch.closableBrowserNames();
      webBrowsers = [...new Set(closable.filter(b => running.has(b)))];
    } catch (e) {}
    return { appsBlocked, webBrowsers };
  });

  // ----- Global Strict Mode -----
  ipcMain.handle('strict:activate', (_e, opts) => {
    if (!store.get().consentAccepted) return { error: 'Please accept the setup disclosure first.' };
    const err = (opts && opts.methods && opts.methods.includes('schedule') && !weeklyGrace())
      ? guard.scheduleError(true, opts.ranges) : null;
    if (err) return { error: err };
    return strict.activate(store, opts || {});
  });
  ipcMain.handle('strict:deactivate', (_e, password) => {
    // The weekly window, if on, is the ONLY time Strict Mode can be turned off.
    const w = store.get().weeklyWindow;
    if (w && w.enabled && !weekly.withinWeeklyWindow(w)) {
      const at = weekly.nextWindowStart(w);
      return { ok: false, reason: 'Locked until your weekly window — opens ' + at.toLocaleString(), state: store.get() };
    }
    const r = strict.tryDeactivate(store, password);
    return { ...r, state: store.get() };
  });

  // Weekly unlock window (the one time per week things can be turned off).
  ipcMain.handle('weeklywindow:set', (_e, win) => {
    // Can't change the window while Strict Mode is locked outside the window.
    const cur = store.get();
    if (lock.isOn(cur.strict) && cur.weeklyWindow && cur.weeklyWindow.enabled
        && !weekly.withinWeeklyWindow(cur.weeklyWindow)) {
      return { error: 'You can only change the weekly window during the window itself.' };
    }
    // Don't let turning the window OFF seal a schedule that covers the whole
    // day/week with no free minute (it's the only escape in that case).
    if (!(win && win.enabled)) {
      const ranges = allScheduleRanges();
      if (ranges.length && !guard.leavesWeeklyGap(ranges)) {
        return { error: 'Can\'t turn the weekly window off: one of your schedules covers the whole day with no free minute, and this window is the only time you could unlock. End that range a minute early (for example 00:00-23:58) first, or leave the window on.' };
      }
    }
    const s = store.get();
    s.weeklyWindow = {
      enabled: !!(win && win.enabled),
      day: Math.max(0, Math.min(6, Number(win && win.day) || 0)),
      start: (win && win.start) || '03:00',
      minutes: Math.max(1, Number(win && win.minutes) || 1)
    };
    store.set(s);
    return store.get();
  });

  // Frozen Turkey: freeze specific Windows accounts on a schedule.
  ipcMain.handle('frozen:set', (_e, accounts) => {
    // Add-only while Strict is locked outside the window (can't weaken a freeze).
    const cur = store.get();
    const locked = lock.isOn(cur.strict) && cur.weeklyWindow && cur.weeklyWindow.enabled
      && !weekly.withinWeeklyWindow(cur.weeklyWindow);
    if (locked) return { error: 'Frozen accounts can only be changed during your weekly window.' };
    const s = store.get();
    s.frozenAccounts = (accounts || []).map(a => ({
      username: String(a.username || '').trim(),
      enabled: a.enabled !== false,
      ranges: Array.isArray(a.ranges) ? a.ranges : []
    })).filter(a => a.username);
    store.set(s);
    return store.get();
  });
  // List local Windows user accounts, to pick who to freeze.
  ipcMain.handle('os:listUsers', () => new Promise((res) => {
    if (process.platform !== 'win32') return res([]);
    try {
      require('child_process').execFile('powershell', ['-NoProfile', '-Command',
        "Get-LocalUser | Where-Object {$_.Enabled} | Select-Object -ExpandProperty Name"],
        (err, out) => res(err ? [] : String(out).split(/\r?\n/).map(s => s.trim()).filter(Boolean)));
    } catch (e) { res([]); }
  }));
  // Persist the global Strict Mode's unlock method BEFORE it's activated, so the
  // choice survives (it used to live only in the window and got wiped on refresh,
  // which is why Strict Mode activated with "no unlock method").
  ipcMain.handle('strict:unlock:config', (_e, config) => {
    if (lock.isOn(store.get().strict)) return { error: 'Unlock methods are locked while Strict Mode is on' };
    const err = configError(config);
    if (err) return { error: err };
    const s = store.get();
    s.strict = applyConfig(s.strict, config); // sets methods/password/etc; stays disabled
    store.set(s);
    return store.get();
  });

  // ----- Adult filter (hosts) + its own strict -----
  ipcMain.handle('adult:set', (_e, on) => {
    if (!on && lock.isOn(store.get().strict)) return { error: 'Locked by Strict Mode - turn it off first (Strict Mode tab).' };
    const s = store.get(); s.adultFilter = !!on; store.set(s); engine.tick();
    return store.get();
  });

  ipcMain.handle('adult:strict:activate', (_e) => {
    if (!store.get().consentAccepted) return { error: 'Please accept the setup disclosure first.' };
    const s = store.get(); s.adultStrict = lock.activate(s.adultStrict, {}); store.set(s);
    return store.get();
  });
  ipcMain.handle('adult:strict:deactivate', (_e, password) => {
    const s = store.get();
    const res = lock.attemptUnlock(s.adultStrict, { password });
    s.adultStrict = res.lock; store.set(s);
    return { ok: res.ok, reason: res.ok ? undefined : lock.reasonText(res), unlockAt: res.unlockAt, state: store.get() };
  });
  ipcMain.handle('adult:unlock:config', (_e, config) => {
    const s = store.get();
    if (lock.isOn(s.adultStrict)) return { error: 'Unlock methods are locked while the filter is locked' };
    const err = configError(config);
    if (err) return { error: err };
    s.adultStrict = applyConfig(s.adultStrict, config); store.set(s);
    return store.get();
  });

  // ----- Web allow-list filter -----
  ipcMain.handle('webfilter:set', (_e, { enabled, allowedSites }) => {
    const s = store.get();
    const locked = lock.isOn(s.strict);
    const cur = s.webFilter || { enabled: false, allowedSites: [] };
    if (locked) {
      // Add-only while locked: can't turn off, can't add new allowed sites.
      if (enabled === false && cur.enabled) return { error: 'Locked by Strict Mode - turn it off first (Strict Mode tab).' };
      const curSet = new Set(cur.allowedSites || []);
      const added = (allowedSites || []).some(x => !curSet.has(x));
      if (added) return { error: 'Locked: you can remove allowed sites, but not add new ones' };
    }
    s.webFilter = {
      enabled: enabled === undefined ? cur.enabled : !!enabled,
      allowedSites: allowedSites === undefined ? (cur.allowedSites || []) : allowedSites
    };
    store.set(s);
    applyWebPolicy();
    return store.get();
  });

  // ----- App allow-list (close every app except the allowed ones) -----
  ipcMain.handle('appfilter:set', (_e, { enabled, allowedApps }) => {
    const s = store.get();
    const locked = lock.isOn(s.strict);
    const cur = s.appFilter || { enabled: false, allowedApps: [] };
    if (locked) {
      // Add-only while locked: can't turn off, can't newly allow more apps.
      if (enabled === false && cur.enabled) return { error: 'Locked by Strict Mode - turn it off first (Strict Mode tab).' };
      const curSet = new Set(cur.allowedApps || []);
      const added = (allowedApps || []).some(x => !curSet.has(x));
      if (added) return { error: 'Locked: you can remove allowed apps, but not add new ones' };
    }
    s.appFilter = {
      enabled: enabled === undefined ? cur.enabled : !!enabled,
      allowedApps: allowedApps === undefined ? (cur.allowedApps || []) : allowedApps
    };
    store.set(s);
    return store.get();
  });

  // Drive encryption (BitLocker) — detect + guide only.
  ipcMain.handle('bitlocker:get', () => new Promise(res => bitlocker.status(res)));
  ipcMain.handle('bitlocker:open', () => { bitlocker.openSettings(); return true; });

  // Recovery-key vault: save it so it can't be lost; reveal it only when the
  // global Strict Mode is OFF (so it can't be used to wipe the app mid-lock).
  ipcMain.handle('bitlocker:setKey', (_e, key) => {
    const s = store.get(); s.bitlockerKey = String(key || '').trim(); store.set(s);
    return { ok: true, has: !!s.bitlockerKey };
  });
  const keyPdfPath = () => path.join(app.getPath('userData'), 'recovery-key.pdf');
  ipcMain.handle('bitlocker:getKey', () => {
    const s = store.get();
    const has = !!(s.bitlockerKey && s.bitlockerKey.length);
    const hasPdf = (() => { try { return fs.existsSync(keyPdfPath()); } catch (e) { return false; } })();
    if (lock.isOn(s.strict)) return { has, hasPdf, locked: true };
    return { has, hasPdf, locked: false, key: s.bitlockerKey || '' };
  });
  // Upload a recovery-key PDF (e.g. "BitLocker Recovery Key.pdf") into the vault.
  ipcMain.handle('bitlocker:uploadKeyPdf', async () => {
    try {
      const r = await dialog.showOpenDialog(win, {
        title: 'Choose your BitLocker recovery-key file',
        filters: [{ name: 'Recovery key', extensions: ['pdf', 'txt'] }],
        properties: ['openFile']
      });
      if (r.canceled || !r.filePaths[0]) return { ok: false };
      const src = r.filePaths[0];
      const dst = src.toLowerCase().endsWith('.txt')
        ? path.join(app.getPath('userData'), 'recovery-key.txt')
        : keyPdfPath();
      fs.copyFileSync(src, dst);
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  // Open the saved recovery-key file - only when Strict Mode is OFF.
  ipcMain.handle('bitlocker:openKeyPdf', () => {
    if (lock.isOn(store.get().strict)) return { locked: true };
    const pdf = keyPdfPath();
    const txt = path.join(app.getPath('userData'), 'recovery-key.txt');
    const f = fs.existsSync(pdf) ? pdf : (fs.existsSync(txt) ? txt : '');
    if (!f) return { ok: false, error: 'No file saved' };
    shell.openPath(f);
    return { ok: true };
  });

  // ----- Cloud account + sync + remote control -----
  ipcMain.handle('cloud:status', () => sync.status());
  ipcMain.handle('cloud:signin', (_e, { email, password }) => sync.signIn(email, password));
  ipcMain.handle('cloud:signup', (_e, { email, password }) => sync.signUp(email, password));
  ipcMain.handle('cloud:signout', () => { settingsTracker.reset(); return sync.signOut(); });
  ipcMain.handle('cloud:devices', () => sync.listDevices());
  ipcMain.handle('cloud:send', (_e, { type, target }) => sync.sendCommand(type, target));
  ipcMain.handle('cloud:removeDevice', (_e, id) => sync.removeDevice(id));
  ipcMain.handle('cloud:removeOthers', () => sync.removeOtherDevices());
  // Export StrictBlocker (installer + settings + a one-time sign-in) to a stick.
  ipcMain.handle('usb:export', async (e, { password, includeInstaller, lockdown } = {}) => {
    const progress = (msg) => { try { e.sender.send('usb:exportProgress', msg); } catch (err) {} };
    progress('Checking your password…');
    let account = null;
    if (sync.isSignedIn()) {             // check the password BEFORE picking a drive
      const c = await sync.createStickSignIn(password);
      if (c.error) return { error: c.error };
      account = c.account;
    }
    const r = await dialog.showOpenDialog(win, { title: 'Pick your USB stick', buttonLabel: 'Export here', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    const root = r.filePaths[0];
    try {
      const dir = usbSync.setup(root);
      // One-time setup for the next PC: sign-in + "lock down admin like this PC".
      // Reuses THIS PC's sealed admin password (the one you already saved), so
      // every PC has the same admin password. Deleted from the stick once used.
      const s0 = store.get();
      const adminPw = (lockdown !== false && s0.adminLockdownDone) ? exportAdminPw() : '';
      fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({
        v: 1, from: os.hostname(), createdAt: Date.now(),
        account: account || null,
        lockdown: lockdown !== false,
        adminAccount: s0.adminAccount || 'AppBlockerAdmin',
        adminPassword: adminPw
      }));
      fs.writeFileSync(path.join(root, 'START HERE - StrictBlocker.txt'),
        'To set StrictBlocker up on another PC:\r\n' +
        '1. Plug this stick into the PC.\r\n' +
        '2. Run StrictBlocker-Setup.exe from the stick.\r\n' +
        '3. Open StrictBlocker with the stick still plugged in.\r\n' +
        (account ? '   It signs in to ' + account.email + ' and loads all your settings.\r\n' : '   It loads all your settings from the stick.\r\n') +
        '\r\nThe sign-in on this stick works once. Export again for each new PC.\r\n');
    } catch (e) { return { error: 'Could not write to the stick: ' + (e.message || e) }; }
    let installer = false, installerError = '';
    if (includeInstaller !== false) {
      try {
        const data = JSON.parse((await httpsGet(UPDATE_BASE + '/version.json')).toString('utf8'));
        const exe = data.exe || 'StrictBlocker-Setup-' + (data.version || app.getVersion()) + '.exe';
        // Download to the PC first (fast, reliable), check it's complete, THEN
        // copy to the stick. Writing a download straight to a slow stick left
        // half-finished "StrictBlocker-Setup.exe.part" files behind.
        const local = path.join(os.tmpdir(), 'StrictBlocker-Export-Setup.exe');
        const crypto = require('crypto');
        const sha256Of = (f) => new Promise((resolve, reject) => {
          const h = crypto.createHash('sha256');
          fs.createReadStream(f).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
        });
        // Download, and check it's whole: right size, and (newer builds publish
        // it) the exact checksum. One retry - a new build being published at
        // that moment can give a broken copy.
        let got = 0;
        for (let attempt = 1; ; attempt++) {
          progress(attempt === 1 ? 'Downloading the installer…' : 'Downloading the installer again…');
          const expected = await downloadTo(UPDATE_BASE + '/' + exe, local);
          got = fs.statSync(local).size;
          let bad = '';
          if (expected && got !== expected) bad = 'download incomplete (' + Math.round(got / 1e6) + ' of ' + Math.round(expected / 1e6) + ' MB). Check your internet and export again.';
          else if (data.sha256 && (await sha256Of(local)) !== String(data.sha256).toLowerCase()) bad = 'the downloaded installer is damaged (checksum mismatch). Export again in a minute.';
          if (!bad) break;
          if (attempt >= 2) throw new Error(bad);
        }
        const part = path.join(root, 'StrictBlocker-Setup.exe.part');
        // Stream the copy (never copyFileSync: an 80 MB copy to a slow stick froze
        // the whole app as "Not Responding") and report progress as it goes.
        await new Promise((resolve, reject) => {
          const total = got; let done = 0, lastPct = -1;
          const rd = fs.createReadStream(local), wr = fs.createWriteStream(part);
          rd.on('data', (chunk) => {
            done += chunk.length;
            const pct = Math.floor(done * 100 / total);
            if (pct !== lastPct) { lastPct = pct; progress('Copying the installer to the stick… ' + pct + '%'); }
          });
          rd.on('error', reject); wr.on('error', reject); wr.on('finish', resolve);
          rd.pipe(wr);
        });
        progress('Finishing…');
        // Force the data onto the stick itself (not just Windows' write cache),
        // then read it back and compare, so a stick pulled out early or a bad
        // copy is caught here instead of as "integrity check failed" later.
        try { const fd = fs.openSync(part, 'r+'); fs.fsyncSync(fd); fs.closeSync(fd); } catch (e) {}
        if (fs.statSync(part).size !== got) throw new Error('copying to the stick failed. Is it full or was it unplugged?');
        progress('Checking the copy on the stick…');
        if ((await sha256Of(part)) !== (await sha256Of(local))) throw new Error('the copy on the stick is damaged. Try again, or try another stick.');
        fs.renameSync(part, path.join(root, 'StrictBlocker-Setup.exe'));
        try { fs.unlinkSync(local); } catch (e) {}
        installer = true;
      } catch (e) { installerError = String(e.message || e); }
      // Never leave a half-finished file on the stick.
      try { fs.unlinkSync(path.join(root, 'StrictBlocker-Setup.exe.part')); } catch (e) {}
    }
    return { ok: true, root, installer, installerError, signedIn: !!account, email: account && account.email,
      lockdown: lockdown !== false, adminPwIncluded: !!(lockdown !== false && store.get().adminLockdownDone) };
  });
  ipcMain.handle('usb:status', () => usbSync ? usbSync.status() : null);
  ipcMain.handle('usb:setup', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Pick your USB stick', buttonLabel: 'Use this drive', properties: ['openDirectory']
    });
    if (r.canceled || !r.filePaths.length) return usbSync.status();
    try { usbSync.setup(r.filePaths[0]); } catch (e) { return { ...usbSync.status(), error: String(e.message || e) }; }
    return usbSync.status();
  });
  ipcMain.handle('usb:syncNow', () => { try { usbSync.syncNow(); } catch (e) {} return usbSync.status(); });
  ipcMain.handle('usb:enabled', (_e, on) => { const s = store.get(); s.usbSyncEnabled = !!on; store.set(s); return usbSync.status(); });
  // "Send this PC's blocks & Strict Mode to my account" / "Get them from my account".
  ipcMain.handle('cloud:activity', () => syncActivity);
  ipcMain.handle('cloud:sendNow', async () => {
    if (!sync.isSignedIn()) return { error: 'Sign in first.' };
    { const s = store.get(); if (s.syncSettings === false) { s.syncSettings = true; store.set(s); } }
    settingsTracker.reset();
    await pushSettings([...settingsSync.SECTIONS]);
    return { ok: true };
  });
  ipcMain.handle('cloud:getNow', async () => {
    if (!sync.isSignedIn()) return { error: 'Sign in first.' };
    { const s = store.get(); if (s.syncSettings === false) { s.syncSettings = true; store.set(s); } }
    settingsTracker.reset();
    await sync.pullSettings();
    return { ok: true };
  });
  ipcMain.handle('cloud:syncSettings', async (_e, on) => {
    const s = store.get(); s.syncSettings = !!on; store.set(s);
    settingsTracker.reset();
    if (on) { await sync.pullSettings(); await pushSettings(); }
    return sync.status();
  });
  ipcMain.handle('cloud:setkeys', (_e, { url, anonKey }) => {
    const s = store.get(); s.cloudUrl = (url || '').trim(); s.cloudAnonKey = (anonKey || '').trim(); store.set(s);
    return { ok: true, restart: true };
  });

  // ----- In-app updater -----
  // Compares the build number stamped at build time against version.json on the
  // "windows-latest" release. Installing is BLOCKED while any lock is on, so the
  // updater can never be used to swap in a tampered build to bypass Strict Mode.
  const UPDATE_BASE = 'https://github.com/rickbesada-netizen/StrictBlocker/releases/download/windows-latest';
  const currentBuildInfo = () => {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json'), 'utf8')); }
    catch (e) { return { build: 0, version: app.getVersion() }; }
  };
  const httpsGet = (url, redirects = 0) => new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'StrictBlocker' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 6) {
        res.resume(); return resolve(httpsGet(res.headers.location, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = []; res.on('data', (d) => chunks.push(d)); res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
  const downloadTo = (url, dest, redirects = 0) => new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'StrictBlocker' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 6) {
        res.resume(); return resolve(downloadTo(res.headers.location, dest, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const expected = Number(res.headers['content-length']) || 0;
      const f = fs.createWriteStream(dest);
      res.on('error', reject); res.on('aborted', () => reject(new Error('download interrupted')));
      res.pipe(f); f.on('finish', () => f.close(() => resolve(expected))); f.on('error', reject);
    }).on('error', reject);
  });

  ipcMain.handle('update:version', () => {
    const b = currentBuildInfo();
    return { version: b.version || app.getVersion(), build: b.build || 0 };
  });

  const helperUp = () => { const hb = readAdminJson('helper-alive.json'); return !!(hb && hb.t && Date.now() - hb.t < 15000); };
  ipcMain.handle('update:status', () => readAdminJson('update-status.json'));
  ipcMain.handle('update:check', async () => {
    const cur = currentBuildInfo();
    try {
      const data = JSON.parse((await httpsGet(UPDATE_BASE + '/version.json')).toString('utf8'));
      const latest = Number(data.build) || 0;
      const sx = store.get();
      const lockedNow = anyLockOn();
      // Why it can't install right now (shown on the Updates card).
      let waitReason = '';
      if (lockedNow) {
        if (!sx.strictAllowUpdates) waitReason = 'notAllowed';
        else if (sx.strictCoolingOff && lock.isOn(sx.strict) && !(Date.parse(data.time || '') < (sx.strict.activatedAt || 0))) waitReason = 'publishedDuringLock';
        else if (!helperUp()) waitReason = 'noService';
      }
      return { current: Number(cur.build) || 0, latest, updateAvailable: latest > (Number(cur.build) || 0), strictOn: !!waitReason, waitReason };
    } catch (e) {
      return { current: Number(cur.build) || 0, latest: null, error: 'Could not reach the update server (no internet?).', strictOn: anyLockOn() };
    }
  });

  ipcMain.handle('update:install', async () => {
    if (process.platform !== 'win32') return { error: 'Windows only' };
    // Preferred path: the protection service (SYSTEM) downloads + installs the
    // official update itself. Works during Strict Mode and as a Standard user
    // (admin lockdown) - updating is allowed, only uninstalling is blocked.
    const hb = readAdminJson('helper-alive.json');
    if (anyLockOn() && !store.get().strictAllowUpdates) return { error: 'Updates are locked while Strict Mode is on. (You can allow them in the Strict Mode tab while it\'s off.)' };
    if (hb && hb.t && Date.now() - hb.t < 15000) return startHelperUpdate();
    return installWithInstaller();
  });

  // Ask the protection service (SYSTEM) to download + silently install the
  // official update; a small watcher reopens StrictBlocker afterwards.
  function startHelperUpdate() {
    {
      const id = 'up-' + Date.now();
      fs.writeFileSync(adminFile('update-request.json'), JSON.stringify({ id, t: Date.now() }));
      // Reopen StrictBlocker in this account once the new version is in (the
      // installer closes this window; a silent SYSTEM install can't reopen it).
      const exePath = process.execPath.replace(/'/g, "''");
      const status = adminFile('update-status.json').replace(/'/g, "''");
      const ps = "$end=(Get-Date).AddMinutes(15); while((Get-Date) -lt $end){ Start-Sleep 5; " +
        "try { $s = Get-Content -Raw '" + status + "' | ConvertFrom-Json } catch { continue }; " +
        "if($s.id -eq '" + id + "' -and $s.state -eq 'error'){ break }; " +
        "if($s.id -eq '" + id + "' -and $s.state -eq 'done'){ Start-Sleep 3; if(-not (Get-Process StrictBlocker -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -ne 0 -and $_.MainWindowHandle -ne 0 })){ Start-Process '" + exePath + "' }; break } }";
      try { require('child_process').spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) {}
      return { ok: true, viaHelper: true, id };
    }
  }

  async function installWithInstaller() {
    // No protection service: the normal installer (asks for admin rights).
    if (anyLockOn()) return { error: 'Turn Strict Mode off first (Strict Mode tab), then update.' };
    try {
      const data = JSON.parse((await httpsGet(UPDATE_BASE + '/version.json')).toString('utf8'));
      const exe = data.exe || 'StrictBlocker-Setup-' + (data.version || app.getVersion()) + '.exe';
      const dest = path.join(os.tmpdir(), 'StrictBlocker-Update.exe');
      const expected = await downloadTo(UPDATE_BASE + '/' + exe, dest);
      const got = fs.statSync(dest).size;
      if (expected && got !== expected) return { error: 'The download was incomplete (' + Math.round(got / 1e6) + ' of ' + Math.round(expected / 1e6) + ' MB). Check your internet and try again.' };
      app.isQuitting = true;
      await shell.openPath(dest);           // runs the installer (UAC prompts)
      setTimeout(() => app.quit(), 1500);   // quit so it can replace the files
      return { ok: true };
    } catch (e) { return { error: String(e.message || e) }; }
  }

  // ----- Automatic updates (Settings > Updates, on by default) -----
  // Checks every 3 minutes (first check 10 seconds after start) and installs a
  // newer build silently through the protection service - no installer
  // windows, no admin password. Obeys the Strict Mode rules: during a lock it
  // only installs if "Allow StrictBlocker updates during Strict Mode" is on and
  // the build was published before the lock started.
  const autoTried = {};
  async function autoUpdateTick() {
    try {
      if (process.platform !== 'win32') return;
      const s = store.get();
      if (s.autoUpdate === false || !helperUp()) return;
      const data = JSON.parse((await httpsGet(UPDATE_BASE + '/version.json')).toString('utf8'));
      const latest = Number(data.build) || 0;
      if (latest <= (Number(currentBuildInfo().build) || 0)) return;
      if (anyLockOn()) {
        if (!s.strictAllowUpdates) return;
        if (s.strictCoolingOff && lock.isOn(s.strict) && !(Date.parse(data.time || '') < (s.strict.activatedAt || 0))) return;
      }
      if (autoTried[latest] && Date.now() - autoTried[latest] < 10 * 60000) return;   // just tried (retry after 10 min)
      const st = readAdminJson('update-status.json');
      if (st && (st.state === 'downloading' || st.state === 'installing') && Date.now() - (st.t || 0) < 10 * 60000) return;
      autoTried[latest] = Date.now();
      startHelperUpdate();
    } catch (e) {}
  }
  setTimeout(autoUpdateTick, 10 * 1000);
  setInterval(autoUpdateTick, 3 * 60 * 1000);   // tiny version.json check
  ipcMain.handle('update:auto', (_e, on) => { const s = store.get(); s.autoUpdate = !!on; store.set(s); if (on) autoUpdateTick(); return !!on; });

  // ----- Admin lockdown (Option A) -----
  // The SYSTEM helper creates a sealed Administrator account, drops the daily
  // account to Standard, and seals the password where a standard user can't read
  // it. The app only ever TALKS to the helper through small files in the config
  // dir; it never stores the password itself.
  const adminFile = (name) => path.join(configDir(), name);
  const readAdminJson = (name) => { try { return JSON.parse(fs.readFileSync(adminFile(name), 'utf8')); } catch (e) { return null; } };
  const currentUser = () => { try { return os.userInfo().username; } catch (e) { return ''; } };

  // App-side backup copy of the admin password, so "Show" works even if the
  // SYSTEM helper's reveal file isn't there. Encrypted with the OS keystore
  // (DPAPI) when available; shown by the app only while Strict Mode is off.
  const sealPwForApp = (s, password) => {
    const p = String(password || '');
    try {
      if (p && safeStorage && safeStorage.isEncryptionAvailable()) {
        s.adminPwEnc = safeStorage.encryptString(p).toString('base64');
        delete s.adminPwPlain;
        return;
      }
    } catch (e) {}
    if (p) { s.adminPwPlain = p; delete s.adminPwEnc; }
  };
  const readAppPw = (s) => {
    try {
      if (s.adminPwEnc && safeStorage && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(s.adminPwEnc, 'base64'));
      }
    } catch (e) {}
    return s.adminPwPlain || '';
  };
  const clearAppPw = (s) => { delete s.adminPwEnc; delete s.adminPwPlain; };
  // The signed-in user's SID matches reliably even for Microsoft accounts,
  // where the bare username doesn't match the Administrators membership.
  const currentUserSid = () => new Promise((res) => {
    if (process.platform !== 'win32') return res('');
    try {
      require('child_process').execFile('whoami', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true }, (err, out) => {
        if (err || !out) return res('');
        const m = String(out).match(/S-1-[0-9-]+/);
        res(m ? m[0] : '');
      });
    } catch (e) { res(''); }
  });

  exportAdminPw = () => readAppPw(store.get());

  // ----- New PC set up from an exported USB stick -----
  // When a stick with setup.json is plugged in and this PC isn't set up yet,
  // ask ONCE ("Set it up" / "Not now") and then do everything: accept the
  // setup disclosure, sign in to the account, and lock down Windows admin with
  // the same admin password as the exporting PC. Asking first matters: admin
  // lockdown turns this Windows account into a Standard user.
  const askedSticks = new Set();
  let stickSetupBusy = false;
  const helperAlive = () => { const hb = readAdminJson('helper-alive.json'); return !!(hb && hb.t && Date.now() - hb.t < 15000); };
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 1000)); } return !!fn(); };

  async function runStickSetup(dir, setup) {
    const f = path.join(dir, 'setup.json');
    const st = store.get();
    const needSignIn = !!(setup.account && !sync.isSignedIn() && sync.configured());
    const needLockdown = !!(process.platform === 'win32' && setup.lockdown && !st.adminLockdownDone);
    if (!needSignIn && !needLockdown) return;
    const key = setup.createdAt + ':' + (setup.account ? setup.account.email : '');
    if (askedSticks.has(key)) return;
    askedSticks.add(key);

    const lines = [];
    if (needSignIn) lines.push('• Sign in to ' + setup.account.email + ' and keep this PC in sync with it');
    lines.push('• Load the block lists, Strict Mode and settings from the stick');
    if (needLockdown) lines.push('• Lock down admin: this Windows account (' + currentUser() + ') becomes a Standard user, and a sealed "' +
      (setup.adminAccount || 'AppBlockerAdmin') + '" admin account is created' +
      (setup.adminPassword ? ' with the same admin password as ' + (setup.from || 'your other PC') : '') + '.');
    if (win && !win.isDestroyed()) showWindow();
    const r = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Set it up', 'Not now'], defaultId: 0, cancelId: 1,
      title: 'Set up StrictBlocker from USB',
      message: 'Set this PC up like ' + (setup.from || 'your other PC') + '?',
      detail: lines.join('\n') + '\n\nBy continuing you accept StrictBlocker\'s setup disclosure.'
    });
    if (r.response !== 0) return;

    { const s = store.get(); s.consentAccepted = true; store.set(s); }
    const done = [];
    let lockdownFailed = false;
    if (needSignIn) {
      const sr = await sync.signInWithStick(setup.account);
      done.push(sr.ok ? '✓ Signed in to ' + sr.email : '✗ Sign-in failed: ' + sr.error + ' (sign in from Settings → Account & sync)');
    }
    if (needLockdown) {
      let pw = setup.adminPassword || '';
      let generated = false;
      if (!pw) { pw = require('crypto').randomBytes(15).toString('base64').replace(/[+/=]/g, 'x'); generated = true; }
      if (!(await waitFor(helperAlive, 60000))) {
        lockdownFailed = true;
        done.push('✗ Admin lockdown: the protection service isn\'t running yet. Unplug the stick and plug it back in in a minute to try again.');
      } else {
        const id = 'ld-' + Date.now();
        const cmd = [{ id, type: 'lockdown', account: setup.adminAccount || 'AppBlockerAdmin', demoteUser: currentUser(), demoteSid: await currentUserSid(), password: pw }];
        fs.writeFileSync(adminFile('admin-queue.json'), JSON.stringify(cmd));
        { const s = store.get(); s.adminAccount = setup.adminAccount || 'AppBlockerAdmin'; sealPwForApp(s, pw); store.set(s); }
        // Creating a Windows account can take a while on a slow or freshly set-up
        // PC, so wait up to 3 minutes as long as the service is alive.
        const ok = await waitFor(() => { const res = readAdminJson('admin-result.json'); return (res && res.id === id) || !helperAlive(); }, 180000)
          && (() => { const res = readAdminJson('admin-result.json'); return res && res.id === id; })();
        const res = readAdminJson('admin-result.json');
        if (ok && res && res.ok) {
          const s = store.get(); s.adminLockdownDone = true; s.adminRestored = false; store.set(s);
          done.push('✓ Admin locked down. ' + (generated
            ? 'New admin password: ' + pw + '  (write it down; it is also under Settings → Admin lockdown → Show, while Strict Mode is off)'
            : 'The admin password is the same as on ' + (setup.from || 'your other PC') + '.') + ' Sign out and back in once to finish.');
        } else {
          lockdownFailed = true;
          { const s = store.get(); s.lockdownPending = true; store.set(s); }
          done.push('✗ Admin lockdown didn\'t finish yet' + (res && (res.err || res.error) ? ': ' + (res.err || res.error) : '') + '. StrictBlocker will keep retrying it by itself in the background - nothing to do. (You can also use Settings → Admin lockdown.)');
        }
      }
    }
    // The secrets on the stick are single-use: remove them now - except, if
    // lockdown failed, keep its part (admin password) so re-plugging retries.
    try {
      if (lockdownFailed) fs.writeFileSync(f, JSON.stringify(Object.assign({}, setup, { account: null })));
      else fs.unlinkSync(f);
    } catch (e) {}
    if (win && !win.isDestroyed()) win.webContents.send('cloud:changed');
    await dialog.showMessageBox(win, { type: 'info', title: 'StrictBlocker', message: 'This PC is set up', detail: done.join('\n\n') || 'Settings loaded from the stick.' });
  }

  // Finish a lockdown that didn't complete (e.g. set up from the stick while
  // the service was still starting): retry quietly every 2 minutes until done,
  // so nobody has to visit each PC. Also picks up a result that arrived late.
  let lockdownRetryBusy = false;
  setInterval(async () => {
    if (process.platform !== 'win32' || lockdownRetryBusy) return;
    const s = store.get();
    if (s.adminLockdownDone) { if (s.lockdownPending) { s.lockdownPending = false; store.set(s); } return; }
    const res = readAdminJson('admin-result.json');
    if (res && res.ok && typeof res.id === 'string' && res.id.indexOf('ld-') === 0) {
      s.adminLockdownDone = true; s.adminRestored = false; s.lockdownPending = false; store.set(s);
      if (win && !win.isDestroyed()) win.webContents.send('cloud:changed');
      return;
    }
    if (!s.lockdownPending || !helperAlive()) return;
    const q = readAdminJson('admin-queue.json');
    if (Array.isArray(q) && q.length) return;                 // one already waiting
    if (readAdminJson('admin-working.json')) return;          // one being done now
    const pw = readAppPw(s);
    if (!pw) return;
    lockdownRetryBusy = true;
    try {
      const id = 'ld-' + Date.now();
      fs.writeFileSync(adminFile('admin-queue.json'), JSON.stringify([{ id, type: 'lockdown', account: s.adminAccount || 'AppBlockerAdmin', demoteUser: currentUser(), demoteSid: await currentUserSid(), password: pw }]));
    } catch (e) {} finally { lockdownRetryBusy = false; }
  }, 120000);

  setInterval(async () => {
    if (stickSetupBusy || !usbSync) return;
    const sticks = usbSync.sticks();
    if (!sticks.length) { askedSticks.clear(); return; }   // unplugged: re-plugging asks again
    for (const dir of sticks) {
      let setup; try { setup = JSON.parse(fs.readFileSync(path.join(dir, 'setup.json'), 'utf8')); } catch (e) { continue; }
      stickSetupBusy = true;
      try { await runStickSetup(dir, setup); } catch (e) {} finally { stickSetupBusy = false; }
      break;
    }
  }, 4000);

  // Everything the setup/recovery UI needs in one call.
  ipcMain.handle('admin:info', () => {
    if (process.platform !== 'win32') return { supported: false };
    const s = store.get();
    const hb = readAdminJson('helper-alive.json');
    const helperAlive = !!(hb && hb.t && (Date.now() - hb.t < 15000));
    const reveal = readAdminJson('reveal.json');
    const strictOn = lock.isOn(s.strict);
    // Prefer the app's own saved copy (reliable); fall back to the helper's file.
    const pw = strictOn ? '' : (readAppPw(s) || ((reveal && reveal.password) ? reveal.password : ''));
    return {
      supported: true,
      username: currentUser(),
      account: s.adminAccount || 'AppBlockerAdmin',
      done: !!s.adminLockdownDone,
      // true after "Give my admin rights back": lockdown is paused until re-locked.
      restored: !!s.adminRestored,
      helperAlive,
      strictOn,
      revealable: !strictOn && !!pw,
      pw
    };
  });

  // Ask the helper to create the sealed admin + demote this account to Standard.
  ipcMain.handle('admin:lockdown', async (_e, { account, password } = {}) => {
    if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
    const s = store.get();
    // First-time lockdown only makes things stricter, so it's allowed during a lock.
    if (lock.isOn(s.strict) && s.adminLockdownDone) return { ok: false, error: 'Turn Strict Mode off before changing admin setup.' };
    const name = (account || 'AppBlockerAdmin').trim();
    const sid = await currentUserSid();
    const id = 'ld-' + Date.now();
    const cmd = [{ id, type: 'lockdown', account: name, demoteUser: currentUser(), demoteSid: sid, password: String(password || '') }];
    try { fs.writeFileSync(adminFile('admin-queue.json'), JSON.stringify(cmd)); } catch (e) { return { ok: false, error: String(e.message || e) }; }
    s.adminAccount = name; sealPwForApp(s, password); store.set(s); // "done" is set only once the helper confirms success
    return { ok: true, id };
  });

  // Change the sealed admin password (only allowed while Strict is off).
  ipcMain.handle('admin:setpw', (_e, { account, password } = {}) => {
    if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
    const s = store.get();
    if (lock.isOn(s.strict)) return { ok: false, error: 'Turn Strict Mode off first.' };
    const id = 'pw-' + Date.now();
    const cmd = [{ id, type: 'setpw', account: (account || s.adminAccount || 'AppBlockerAdmin').trim(), password: String(password || '') }];
    try { fs.writeFileSync(adminFile('admin-queue.json'), JSON.stringify(cmd)); } catch (e) { return { ok: false, error: String(e.message || e) }; }
    // Save the app-side backup too, so Show works right away regardless of the helper.
    sealPwForApp(s, password); store.set(s);
    return { ok: true, id };
  });

  // Put this account back into Administrators (to uninstall / do admin work).
  // The helper only runs this while Strict is off, so it can't be used mid-lock.
  ipcMain.handle('admin:restore', async () => {
    if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
    const s = store.get();
    if (lock.isOn(s.strict)) return { ok: false, error: 'Turn Strict Mode off first.' };
    const id = 'pr-' + Date.now();
    const cmd = [{ id, type: 'promote', user: currentUser(), userSid: await currentUserSid() }];
    try { fs.writeFileSync(adminFile('admin-queue.json'), JSON.stringify(cmd)); } catch (e) { return { ok: false, error: String(e.message || e) }; }
    s.adminRestored = true; store.set(s);
    return { ok: true, id };
  });

  // Re-lock: remove this account's admin rights again, reusing the existing
  // sealed admin account (no new password). Only while Strict is off.
  ipcMain.handle('admin:relock', async () => {
    if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
    const s = store.get();
    if (lock.isOn(s.strict)) return { ok: false, error: 'Turn Strict Mode off first.' };
    const id = 'dm-' + Date.now();
    const cmd = [{ id, type: 'demote', account: s.adminAccount || 'AppBlockerAdmin', demoteUser: currentUser(), demoteSid: await currentUserSid() }];
    try { fs.writeFileSync(adminFile('admin-queue.json'), JSON.stringify(cmd)); } catch (e) { return { ok: false, error: String(e.message || e) }; }
    s.adminRestored = false; store.set(s);
    return { ok: true, id };
  });

  // Fully remove the lockdown: delete the AppBlockerAdmin account and give this
  // account admin back. Setup can be redone later. Only while Strict is off.
  ipcMain.handle('admin:teardown', async () => {
    if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
    const s = store.get();
    if (lock.isOn(s.strict)) return { ok: false, error: 'Turn Strict Mode off first.' };
    const id = 'td-' + Date.now();
    const cmd = [{ id, type: 'teardown', account: s.adminAccount || 'AppBlockerAdmin', demoteUser: currentUser(), demoteSid: await currentUserSid() }];
    try { fs.writeFileSync(adminFile('admin-queue.json'), JSON.stringify(cmd)); } catch (e) { return { ok: false, error: String(e.message || e) }; }
    return { ok: true, id };
  });

  // Poll the result of the last queued admin command.
  ipcMain.handle('admin:result', (_e, id) => {
    const r = readAdminJson('admin-result.json');
    const hb = readAdminJson('helper-alive.json');
    const alive = !!(hb && hb.t && Date.now() - hb.t < 20000);
    const w = readAdminJson('admin-working.json');
    const working = !!(w && (!id || w.id === id));
    let queued = false; try { const q = readAdminJson('admin-queue.json'); queued = Array.isArray(q) && q.some(c => !id || c.id === id); } catch (e) {}
    if (!r || (id && r.id && r.id !== id)) return { pending: true, alive, working, queued };
    // Mark lockdown as done only once the helper actually confirms it.
    if (r.ok && typeof r.id === 'string' && r.id.indexOf('ld-') === 0) {
      const s = store.get(); if (!s.adminLockdownDone) { s.adminLockdownDone = true; store.set(s); }
    }
    // Teardown confirmed: the account is gone, so the card returns to setup.
    if (r.ok && typeof r.id === 'string' && r.id.indexOf('td-') === 0) {
      const s = store.get(); s.adminLockdownDone = false; s.adminRestored = false; clearAppPw(s); store.set(s);
    }
    return { pending: false, ok: !!r.ok, error: r.err || '' };
  });

  // Is the current Windows user a local Administrator? (Drives the setup advice.)
  ipcMain.handle('os:isAdmin', () => new Promise((res) => {
    if (process.platform !== 'win32') return res({ admin: false, supported: false });
    try {
      require('child_process').execFile('net', ['session'], (err) => res({ admin: !err, supported: true }));
    } catch (e) { res({ admin: false, supported: true }); }
  }));

  // First-run disclosure / consent.
  ipcMain.handle('consent:accept', () => {
    const s = store.get(); s.consentAccepted = true; store.set(s); return store.get();
  });
  // Open Windows' "Other users" settings so the user can make a Standard account.
  ipcMain.handle('os:openUserSettings', () => {
    if (process.platform === 'win32') require('child_process').execFile('cmd', ['/c', 'start', 'ms-settings:otherusers'], { windowsHide: true }, () => {});
    return true;
  });

  ipcMain.handle('settings:startup', (_e, on) => {
    // Can't disable launch-on-startup while Strict Mode is on (that would stop
    // enforcement after a reboot).
    if (!on && lock.isOn(store.get().strict)) return { error: 'Locked by Strict Mode' };
    const s = store.get(); s.launchOnStartup = !!on; store.set(s);
    app.setLoginItemSettings({ openAtLogin: !!on });
    return store.get();
  });
});

// Shared helpers for unlock-method config coming from the renderer.
function configError(config) {
  if (!config) return null;
  const methods = config.methods || [];
  if (methods.includes('schedule')) {
    const active = (config.ranges || []).filter(r => (r.days || []).length > 0);
    if (!active.length) {
      return 'Add at least one weekly time window for "follow schedules" - with none set, the lock could never be turned off.';
    }
    const err = weeklyGrace() ? null : guard.scheduleError(true, config.ranges || []);
    if (err) return err;
  }
  return null;
}
function applyConfig(current, config) {
  const l = lock.normalize(current);
  l.methods = config.methods || [];
  l.waitMinutes = Number(config.waitMinutes) || 0;
  l.cooldownSeconds = Number(config.cooldownSeconds) || 0;
  l.ranges = config.ranges || [];
  if (config.password) l.passwordHash = lock.hash(config.password);
  if (config.clearPassword) l.passwordHash = '';
  return l;
}

app.on('window-all-closed', () => { /* stay alive in tray so blocking continues */ });

app.on('before-quit', () => {
  // Leave blocks in place while anything is locked; otherwise tidy up.
  if (!anyLockOn()) engine && engine.clearAll();
});
