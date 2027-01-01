// Enforces the web allow-list at the process level, the "Cold Turkey" way:
//
//  - While the web filter is ON, any browser we CAN'T protect with the
//    companion extension (Firefox, Safari, Opera, Brave, Vivaldi, ...) is
//    closed on sight - it would bypass the allow-list.
//  - A browser we DO protect (Chrome, Edge) is left alone while the extension
//    is alive (fresh heartbeats). If the extension is removed or disabled the
//    heartbeats stop, and after a short grace period we close that browser.
//    On next launch the force-install policy reinstalls the extension.
//
// Honest limit: a browser launched with policies/extensions forcibly stripped,
// or a portable/unknown browser, can still bypass until it's closed on the next
// tick. See README.
const apps = require('./apps');
const extserver = require('./extserver');
const browserdetect = require('./browserdetect');
const tricksterlink = require('./tricksterlink');
const { listActive } = require('../shared/schedule');

// The extension heartbeats every ~30s (alarm wakes the worker even when idle),
// plus on every navigation. Tolerate a couple of missed beats before acting.
const GRACE_MS = 150000;      // a NEVER-seen browser gets time to AUTO-INSTALL the extension
const QUICK_GRACE_MS = 45000; // a browser that HAD the extension and lost it is closed after this
// A browser's heartbeat older than this = its extension is really gone. Set high
// on purpose: Brave/Chrome MV3 service workers sleep when the browser is idle and
// stop beating for a while, so a short window would close a browser that still
// HAS the extension. Better to wait than to close a browser you're using.
const STALE_MS = 180000;      // 3 minutes

// Map a running browser process to the id its extension reports in heartbeats.
const WIN_ID = {
  'chrome.exe': 'chrome', 'msedge.exe': 'edge', 'brave.exe': 'brave',
  'vivaldi.exe': 'vivaldi', 'opera.exe': 'opera', 'opera_gx.exe': 'opera',
  'chromium.exe': 'chrome', 'firefox.exe': 'firefox'
};
const MAC_ID = {
  'google chrome': 'chrome', 'microsoft edge': 'edge', 'brave browser': 'brave',
  'vivaldi': 'vivaldi', 'opera': 'opera', 'chromium': 'chrome', 'firefox': 'firefox'
};
function idOf(b) {
  const k = String(b).toLowerCase();
  return (process.platform === 'win32' ? WIN_ID : MAC_ID)[k] || k;
}
// Browser ids that have proven the extension can run there (so re-closing fast is safe).
const seenFreshIds = new Set();

// Trickster (the antidetect browser) is held to the SAME rule as Chrome: it may
// run only while the StrictBlocker extension is actually live inside it. Its UA
// is spoofed per profile, so the extension can't tag its own beats reliably -
// instead Trickster's tamper monitor, which already verifies the extension is
// installed+enabled every ~1.5s, posts /heartbeat?b=trickster while it's present.
// If the extension is removed, those beats stop and we close Trickster.
// SAFE TRANSITION: we only ever close Trickster once we've seen at least one
// 'trickster' beat (proving this tag-aware Trickster is in use). An older
// Trickster that never beats is left alone, exactly as before - so this can't
// kill existing antidetect profiles mid-session.
const TRICKSTER = process.platform === 'win32' ? ['trickster.exe'] : ['Trickster'];

// Protectable = Chromium-based browsers that CAN run the companion extension
// (so they're left alone while the extension is alive). Unprotectable = can't
// run it, so they're closed whenever web blocking is active.
const BROWSERS = process.platform === 'win32'
  ? {
      protectable: ['chrome.exe', 'msedge.exe', 'brave.exe', 'vivaldi.exe',
        'opera.exe', 'opera_gx.exe', 'chromium.exe', 'firefox.exe'],
      unprotectable: ['librewolf.exe', 'waterfox.exe', 'tor.exe', 'iexplore.exe']
    }
  : {
      protectable: ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Vivaldi', 'Opera', 'Chromium', 'firefox'],
      unprotectable: ['LibreWolf', 'Waterfox', 'Tor Browser', 'Safari']
    };

// "Virtual" browsers: anti-detect / multi-profile / portable browsers whose whole
// purpose is to run outside normal policy, so they'd sail past the allow-list.
// Closed whenever web blocking is active (same gate as the unprotectable list).
// Trickster is deliberately NOT here - it bundles and enforces the companion
// extension itself, so it stays in sync and must never be closed.
const VIRTUAL_BROWSERS = process.platform === 'win32'
  ? [
      'orbita.exe',                 // GoLogin
      'adspower.exe', 'adspower_global.exe', 'sunbrowser.exe', // AdsPower
      'dolphin_anty.exe', 'dolphinanty.exe',                   // Dolphin Anty
      'mimic.exe', 'stealthfox.exe',                           // Multilogin
      'incogniton.exe',             // Incogniton
      'octo_browser.exe', 'octobrowser.exe',                   // Octo Browser
      'kameleo.exe', 'kameleo.cli.exe',                        // Kameleo
      'undetectable.exe',           // Undetectable
      'morelogin.exe',              // MoreLogin
      'lalicat.exe',                // Lalicat
      'vmlogin.exe',                // VMLogin
      'mullvadbrowser.exe',         // Mullvad Browser
      'epic.exe',                   // Epic Privacy Browser
      'maxthon.exe', 'slimjet.exe', 'centbrowser.exe', 'iron.exe',
      'dragon.exe', 'palemoon.exe', 'basilisk.exe',
      'chromeportable.exe', 'googlechromeportable.exe', 'firefoxportable.exe'
    ]
  : [
      'Orbita', 'AdsPower', 'SunBrowser', 'Dolphin Anty', 'Mimic', 'Stealthfox',
      'Incogniton', 'Octo Browser', 'Kameleo', 'Undetectable', 'MoreLogin',
      'Mullvad Browser', 'Epic', 'Maxthon', 'Pale Moon', 'Basilisk'
    ];

// Virtual machines and Android emulators: each runs a whole second computer or
// phone with its own browser that nothing here can see into. Closed whenever web
// blocking is active, like the virtual browsers.
const VIRTUAL_MACHINES = process.platform === 'win32'
  ? [
      'virtualbox.exe', 'virtualboxvm.exe', 'vboxheadless.exe', 'vboxsds.exe',   // VirtualBox
      'vmware.exe', 'vmplayer.exe', 'vmware-vmx.exe',                            // VMware
      'windowssandbox.exe', 'windowssandboxclient.exe', 'windowssandboxremotesession.exe', // Windows Sandbox
      'vmconnect.exe',                                                           // Hyper-V
      'qemu-system-x86_64.exe', 'qemu-system-aarch64.exe', 'qemu-system-i386.exe', // QEMU, Android Studio emulator
      'hd-player.exe', 'bluestacks.exe', 'bluestacksappplayer.exe',              // BlueStacks
      'nox.exe', 'noxvmhandle.exe',                                              // Nox
      'dnplayer.exe', 'ldplayer.exe',                                            // LDPlayer
      'memu.exe', 'memuheadless.exe',                                            // MEmu
      'mumuplayer.exe', 'mumuvmmheadless.exe'                                    // MuMu
    ]
  : [
      'VirtualBox VM', 'VirtualBoxVM', 'VBoxHeadless', 'vmware-vmx', 'VMware Fusion',
      'prl_vm_app', 'Parallels Desktop', 'UTM', 'qemu-system-x86_64', 'qemu-system-aarch64',
      'BlueStacks'
    ];

// Web blocking is "active" (so browsers can bypass and must be watched) when the
// allow-list is on, OR any currently-active block list has websites.
function enforcementActive(cfg) {
  if (cfg.strictBrowserEnforcement === false) return false;
  if (cfg.webFilter && cfg.webFilter.enabled) return true;
  return (cfg.lists || []).some(l => listActive(l) && (l.websites || []).length > 0);
}

// Adult filter = family-safe DNS set through browser policies, which only
// Chrome, Edge, Brave and Firefox honour. Every OTHER browser would skip the
// filter, so while the adult filter is on they're closed on sight - whether or
// not the companion extension is installed. (VMs/emulators are left alone
// here: they're dev tools, and the web allow-list already covers them.)
const DNS_UNCOVERED = process.platform === 'win32'
  ? ['opera.exe', 'opera_gx.exe', 'vivaldi.exe', 'chromium.exe']
  : ['Opera', 'Vivaldi', 'Chromium', 'Safari'];

async function adultSweep() {
  let running;
  try { running = await apps.listProcesses(); } catch { return; }
  const isRunning = (name) => running.includes(String(name).toLowerCase());
  for (const b of [...DNS_UNCOVERED, ...BROWSERS.unprotectable, ...VIRTUAL_BROWSERS]) {
    if (isRunning(b)) apps.killByName(b, 'adult filter: browser without family DNS');
  }
  try {
    const known = [...BROWSERS.protectable, ...BROWSERS.unprotectable, ...VIRTUAL_BROWSERS, ...TRICKSTER, ...DNS_UNCOVERED];
    for (const b of await browserdetect.findUnknownBrowsers(known)) apps.killByName(b.name, 'unknown browser (' + b.engine + ' engine) at ' + b.path);
  } catch {}
}

const firstSeen = new Map(); // browser name -> first time we saw it running while protected-but-stale

// "Install the extension" window: after a browser is closed for not having the
// extension, the user can ask for a few minutes in that browser to install it.
// Kept short and rationed so it can't be used as a way around the blocking.
const INSTALL_WINDOW_MS = 3 * 60 * 1000;
const INSTALL_EVERY_MS = 10 * 60 * 1000;
const installUntil = new Map(); // browser id -> time the window ends
const installGiven = new Map(); // browser id -> when it was last given
const INSTALL_URL = {
  firefox: 'https://addons.mozilla.org/firefox/addon/appblocker-web-filter/',
  chrome: 'https://chromewebstore.google.com/detail/ikmgldgfiabicemfehgekepejmgdblkj',
  edge: 'https://chromewebstore.google.com/detail/ikmgldgfiabicemfehgekepejmgdblkj',
  brave: 'https://chromewebstore.google.com/detail/ikmgldgfiabicemfehgekepejmgdblkj'
};
const LAUNCH = { firefox: 'firefox', chrome: 'chrome', edge: 'msedge', brave: 'brave' };
const NICE = { firefox: 'Firefox', chrome: 'Chrome', edge: 'Edge', brave: 'Brave', vivaldi: 'Vivaldi', opera: 'Opera' };
let onClosed = null; // main.js: (browserId, niceName, canInstall) => void

function setOnClosed(fn) { onClosed = fn; }

// Don't close these browsers for a few minutes (used while the user loads the
// extension by hand). Same rationing as allowInstall while a lock is on.
function holdOff(ids, locked) {
  const now = Date.now();
  for (const id of ids) {
    const last = installGiven.get(id) || 0;
    if (locked && now - last < INSTALL_EVERY_MS) continue;
    installGiven.set(id, now);
    installUntil.set(id, now + INSTALL_WINDOW_MS);
  }
}

// Opens that browser on the extension's install page and holds off closing it
// for a few minutes. Returns { ok, wait } (wait = ms until it can be used again).
// No limit while Strict Mode is off. While a lock is on, rationed to once per
// 10 minutes per browser, so it can't be used to browse around the lock.
function allowInstall(id, locked) {
  const now = Date.now();
  const last = installGiven.get(id) || 0;
  if (locked && now - last < INSTALL_EVERY_MS) return { ok: false, wait: INSTALL_EVERY_MS - (now - last) };
  if (!INSTALL_URL[id]) return { ok: false, wait: 0 };
  installGiven.set(id, now);
  installUntil.set(id, now + INSTALL_WINDOW_MS);
  const url = INSTALL_URL[id];
  const { execFile } = require('child_process');
  if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', LAUNCH[id], url], { windowsHide: true }, () => {});
  } else {
    const appName = { firefox: 'Firefox', chrome: 'Google Chrome', edge: 'Microsoft Edge', brave: 'Brave Browser' }[id];
    execFile('open', ['-a', appName, url], () => {});
  }
  return { ok: true, wait: 0 };
}

let timer = null;

function start(store) {
  stop();
  tick(store);
  timer = setInterval(() => tick(store), 4000);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

async function tick(store) {
  const cfg = store.get();
  // "Require the StrictBlocker extension in every browser": enforce all the
  // time (not only while website blocking is on), and don't wait for the
  // extension to have connected once - a browser that can't run it is closed.
  const requireExt = !!cfg.requireExtension;
  if (!enforcementActive(cfg) && !requireExt) {
    firstSeen.clear();
    if (cfg.adultFilter && cfg.strictBrowserEnforcement !== false) await adultSweep();
    return;
  }
  // Web filter on AND adult filter on: also close what the DNS can't cover.
  if (cfg.adultFilter) await adultSweep();
  // Don't close anything until the extension has connected at least once -
  // otherwise, if auto-install is blocked by the browser, you'd be trapped in a
  // loop with no way to load it. Once it's proven to work here, enforce hard.
  if (!cfg.extEverConnected && !requireExt) { firstSeen.clear(); return; }

  let running;
  try { running = await apps.listProcesses(); } catch { return; }
  const isRunning = (name) => running.includes(String(name).toLowerCase());
  const now = Date.now();

  // Browsers we can't protect: close whenever the filter is on.
  for (const b of BROWSERS.unprotectable) {
    if (isRunning(b)) apps.killByName(b, 'browser that can not run the extension');
  }

  // Virtual / anti-detect / portable browsers: same treatment - close on sight
  // while web blocking is active, so they can't be used to skip the allow-list.
  for (const b of VIRTUAL_BROWSERS) {
    if (isRunning(b)) apps.killByName(b, 'virtual / anti-detect browser');
  }

  // Virtual machines / Android emulators: a second computer or phone with its own browser.
  // (Only while website blocking is on - not for "require extension" alone,
  // which shouldn't close dev tools like the Android emulator.)
  if (enforcementActive(cfg)) for (const v of VIRTUAL_MACHINES) {
    if (isRunning(v)) apps.killByName(v, 'virtual machine');
  }

  // Browsers we've never heard of, or known ones renamed: found by the engine
  // inside them rather than their name, and closed like the virtual browsers.
  try {
    const known = [...BROWSERS.protectable, ...BROWSERS.unprotectable, ...VIRTUAL_BROWSERS, ...TRICKSTER];
    for (const b of await browserdetect.findUnknownBrowsers(known)) apps.killByName(b.name, 'unknown browser (' + b.engine + ' engine) at ' + b.path);
  } catch { /* detection is best-effort; the name lists above still apply */ }

  // Can the extension tell us WHICH browser it's in? Older/published builds send
  // untagged heartbeats, so we only have the global "is any extension alive" signal.
  // In that case we must NOT single out a browser for closing (we'd close one that
  // actually has the extension). Only use per-browser closing once beats are tagged.
  const taggedBeats = Object.keys(extserver.beatAges()).length > 0;
  const globalFresh = extserver.isFresh(STALE_MS);

  // Protectable browsers: a browser whose extension is live is left alone; one
  // whose beats went stale (extension removed/disabled) is closed. On relaunch the
  // force-install policy puts the extension back.
  for (const b of BROWSERS.protectable) {
    if (!isRunning(b)) { firstSeen.delete(b); continue; }
    const id = idOf(b);
    const protectedNow = taggedBeats ? extserver.isFreshFor(id, STALE_MS) : globalFresh;
    if (protectedNow) {
      seenFreshIds.add(id);
      firstSeen.delete(b);
      continue;
    }
    if (!firstSeen.has(b)) firstSeen.set(b, now);
    if ((installUntil.get(id) || 0) > now) continue; // user is installing the extension right now
    const grace = seenFreshIds.has(id) ? QUICK_GRACE_MS : GRACE_MS;
    if (now - firstSeen.get(b) < grace) continue;
    if (id === 'firefox' && await tricksterlink.closeOtherFirefox()) continue; // keeps Trickster 3's own windows
    apps.killByName(b, 'browser without the StrictBlocker extension');
    firstSeen.delete(b);
    try { if (onClosed) onClosed(id, NICE[id] || b, !!INSTALL_URL[id]); } catch {}
  }

  // Trickster: same rule as Chrome, via its self-reported 'trickster' beats.
  const tricksterFresh = extserver.isFreshFor('trickster', STALE_MS);
  if (tricksterFresh) seenFreshIds.add('trickster');
  for (const b of TRICKSTER) {
    if (!isRunning(b)) { firstSeen.delete(b); continue; }
    if (tricksterFresh) { firstSeen.delete(b); continue; }
    // Not reporting right now. Only enforce once we've EVER seen a 'trickster'
    // beat - otherwise leave an older, non-reporting Trickster alone.
    if (!seenFreshIds.has('trickster')) { firstSeen.delete(b); continue; }
    if (!firstSeen.has(b)) firstSeen.set(b, now);
    if (now - firstSeen.get(b) >= QUICK_GRACE_MS) apps.killByName(b, 'Trickster without extension');
  }
}

// Browsers the web allow-list closes whenever it's active: ones that can't run
// the companion extension, plus anti-detect / portable browsers. Lower-cased
// tokens, for matching against the running-process list.
function closableBrowserNames() {
  return [...BROWSERS.unprotectable, ...VIRTUAL_BROWSERS, ...VIRTUAL_MACHINES].map(s => s.toLowerCase());
}

module.exports = { start, stop, closableBrowserNames, setOnClosed, allowInstall, holdOff };
