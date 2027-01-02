// Settings + Strict Mode sync (the `synced_settings` row), shared with the phone.
//
// Sections (each patched on its own, so a phone and a PC never overwrite each
// other's parts):
//   strict       - central Strict Mode: on/off, activatedAt, methods, timer,
//                  cooldown, password hash, schedule ranges (same shape as Android)
//   weeklyWindow - the weekly unlock window
//   adultFilter  - adult-site filter on/off
//   desktop      - PC-only settings (browser enforcement, app allow-list)
//
// Safety rules for a remote change (mirrors Android SettingsSync.kt):
//   - anything STRICTER is always applied (Strict on, longer timer, filter on...);
//   - anything that would WEAKEN this PC while Strict Mode is on is refused,
//     unless this PC could do the same thing itself right now (e.g. "Strict off"
//     is accepted once the timer has run out here too and the weekly window, if
//     enabled, is open). Refused sections are pushed back so the stricter state
//     wins everywhere.
const lock = require('../shared/lock');
const weekly = require('../shared/weekly');

// desktopLists: the PC's block lists in their OWN slot (the phone has
// "androidLists"), so neither can overwrite the other's lists.
const SECTIONS = ['desktopLists', 'strict', 'weeklyWindow', 'adultFilter', 'desktop'];

// main.js supplies how lists are read and merged (it owns that logic).
let listsHooks = null;
function setListsHooks(h) { listsHooks = h; }

// Stable JSON (sorted keys) so key order from Postgres doesn't look like a change.
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).filter(k => !k.startsWith('_')).sort()
      .map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

function cleanRanges(ranges) {
  return (ranges || []).map(r => ({
    days: (r.days || []).map(Number).filter(d => d >= 0 && d <= 6).sort((a, b) => a - b),
    start: String(r.start || '00:00'), end: String(r.end || '00:00')
  }));
}

function snapshot(s, section) {
  if (section === 'desktopLists') return listsHooks ? listsHooks.snapshot(s) : {};
  if (section === 'strict') {
    const st = lock.normalize(s.strict);
    return {
      enabled: !!st.enabled,
      activatedAt: st.enabled ? (st.activatedAt || 0) : 0,
      methods: [...(st.methods || [])].sort(),
      timerMinutes: Number(st.waitMinutes) || 0,
      cooldownSeconds: Number(st.cooldownSeconds) || 0,
      passwordHash: st.passwordHash || '',
      ranges: cleanRanges(st.ranges)
    };
  }
  if (section === 'weeklyWindow') {
    const w = s.weeklyWindow || {};
    return { enabled: !!w.enabled, day: Number(w.day) || 0, start: w.start || '03:00', minutes: Math.max(1, Number(w.minutes) || 1) };
  }
  if (section === 'adultFilter') return { enabled: !!s.adultFilter, strict: lockOut(s.adultStrict) };
  const af = s.appFilter || {};
  return {
    strictBrowserEnforcement: s.strictBrowserEnforcement !== false,
    strictAllowUpdates: !!s.strictAllowUpdates,
    allowListInstallers: !!s.allowListInstallers,
    extensionEnabled: s.extensionEnabled !== false,
    requireExtension: !!s.requireExtension,
    strictCoolingOff: !!s.strictCoolingOff,
    autoUpdate: s.autoUpdate !== false,
    launchOnStartup: s.launchOnStartup !== false,
    appFilter: { enabled: !!af.enabled, allowedApps: [...(af.allowedApps || [])].sort() }
  };
}

// A lock (per-list or the adult filter's own) in the shape that syncs.
function lockOut(l) {
  const st = lock.normalize(l);
  return {
    enabled: !!st.enabled, activatedAt: st.enabled ? (st.activatedAt || 0) : 0,
    methods: [...(st.methods || [])].sort(), timerMinutes: Number(st.waitMinutes) || 0,
    cooldownSeconds: Number(st.cooldownSeconds) || 0, passwordHash: st.passwordHash || '',
    ranges: cleanRanges(st.ranges)
  };
}
// Merge a remote lock into a local one. Turning ON always syncs; turning OFF
// only when this PC could unlock it itself right now. Returns { lock, refused }.
function mergeLock(s, local, r) {
  const st = lock.normalize(local);
  if (!r || typeof r !== 'object') return { lock: st, refused: false };
  const cfg = (x) => Object.assign(x, {
    methods: Array.isArray(r.methods) ? r.methods.map(String) : x.methods,
    waitMinutes: r.timerMinutes != null ? Math.max(0, Number(r.timerMinutes) || 0) : x.waitMinutes,
    cooldownSeconds: r.cooldownSeconds != null ? Math.max(0, Number(r.cooldownSeconds) || 0) : x.cooldownSeconds,
    passwordHash: typeof r.passwordHash === 'string' ? r.passwordHash : x.passwordHash,
    ranges: Array.isArray(r.ranges) ? cleanRanges(r.ranges) : x.ranges
  });
  if (!st.enabled && r.enabled) { cfg(st); st.enabled = true; st.activatedAt = Number(r.activatedAt) || Date.now(); st.cooldownStartedAt = 0; return { lock: st, refused: false }; }
  if (!st.enabled && !r.enabled) { cfg(st); return { lock: st, refused: false }; }
  if (st.enabled && r.enabled) {
    const localEnd = (st.activatedAt || 0) + (st.waitMinutes || 0) * 60000;
    const remoteEnd = (Number(r.activatedAt) || 0) + (Number(r.timerMinutes) || 0) * 60000;
    if (remoteEnd > localEnd && (st.methods || []).includes('timer')) { st.activatedAt = Number(r.activatedAt) || st.activatedAt; st.waitMinutes = Number(r.timerMinutes) || 0; }
    return { lock: st, refused: false };
  }
  if (!localUnlockAllowed(s, Date.now(), st)) return { lock: st, refused: true };
  st.enabled = false; st.activatedAt = 0; st.cooldownStartedAt = 0; cfg(st);
  return { lock: st, refused: false };
}

function weeklyClosed(s) {
  const w = s.weeklyWindow;
  return !!(w && w.enabled && !weekly.withinWeeklyWindow(w));
}

// Could this PC turn this lock off by itself right now? (Password / cooldown
// / charger were already satisfied on the device that unlocked.)
function localUnlockAllowed(s, now = Date.now(), which) {
  if (weeklyClosed(s)) return false;
  const st = lock.normalize(which || s.strict);
  const m = st.methods || [];
  if (m.includes('timer') && now < (st.activatedAt || 0) + (st.waitMinutes || 0) * 60000) return false;
  if (m.includes('schedule') && (st.ranges || []).length && lock.withinOwnSchedule(st, new Date(now))) return false;
  return true;
}

// Apply one remote section to `s` (mutated). Returns 'applied' | 'unchanged' | 'refused'.
function apply(s, section, r, opts = {}) {
  const before = canon(snapshot(s, section));
  let refused = false;
  const locked = lock.isOn(s.strict);

  if (section === 'desktopLists') {
    if (!listsHooks) return 'unchanged';
    // Locked: only stricter changes. Unlocked: the ACCOUNT is the source of
    // truth, so this PC takes exactly what it has (first sign-in included).
    listsHooks.merge(s, r, listsHooks.anyLock(s) ? 'stricter' : 'replace');
    const after = canon(snapshot(s, section));
    if (after !== canon(r)) return 'refused';   // ours differs (stricter/combined): push it back
    return after === before ? 'unchanged' : 'applied';
  }

  if (section === 'strict') {
    const st = lock.normalize(s.strict);
    const copyConfig = (x) => Object.assign(x, {
      methods: Array.isArray(r.methods) ? r.methods.map(String) : x.methods,
      waitMinutes: r.timerMinutes != null ? Math.max(0, Number(r.timerMinutes) || 0) : x.waitMinutes,
      cooldownSeconds: r.cooldownSeconds != null ? Math.max(0, Number(r.cooldownSeconds) || 0) : x.cooldownSeconds,
      passwordHash: typeof r.passwordHash === 'string' ? r.passwordHash : x.passwordHash,
      ranges: Array.isArray(r.ranges) ? cleanRanges(r.ranges) : x.ranges
    });
    const remoteOn = !!r.enabled;
    const remoteAt = Number(r.activatedAt) || 0;
    if (!st.enabled && remoteOn) {
      copyConfig(st);
      st.enabled = true; st.activatedAt = remoteAt || Date.now(); st.cooldownStartedAt = 0;
    } else if (!st.enabled && !remoteOn) {
      copyConfig(st);
    } else if (st.enabled && remoteOn) {
      // Methods stay frozen while locked; only a LONGER timer is taken.
      const hasTimer = (st.methods || []).includes('timer') && (r.methods || []).includes('timer');
      const localEnd = (st.activatedAt || 0) + (st.waitMinutes || 0) * 60000;
      const remoteEnd = remoteAt + (Number(r.timerMinutes) || 0) * 60000;
      if (hasTimer && remoteAt && remoteEnd > localEnd) { st.activatedAt = remoteAt; st.waitMinutes = Number(r.timerMinutes) || 0; }
      else if (hasTimer && remoteEnd < localEnd) refused = true;
    } else { // on here, off there
      if (!localUnlockAllowed(s)) refused = true;
      else { st.enabled = false; st.activatedAt = 0; st.cooldownStartedAt = 0; copyConfig(st); }
    }
    if (!refused) s.strict = st;
  } else if (section === 'weeklyWindow') {
    if (locked && weeklyClosed(s)) refused = true;
    else s.weeklyWindow = {
      enabled: !!r.enabled, day: Math.max(0, Math.min(6, Number(r.day) || 0)),
      start: r.start || '03:00', minutes: Math.max(1, Number(r.minutes) || 1)
    };
  } else if (section === 'adultFilter') {
    // The filter's own lock first: if it comes off here too, so may the filter.
    if (r.strict) {
      const m = mergeLock(s, s.adultStrict, r.strict);
      s.adultStrict = m.lock;
      if (m.refused) refused = true;
    }
    const adultLocked = locked || lock.isOn(s.adultStrict);
    if (!r.enabled && s.adultFilter && adultLocked) refused = true;
    else s.adultFilter = !!r.enabled;
  } else if (section === 'desktop') {
    // A locked PC takes looser settings only when it could unlock itself right
    // now (e.g. its schedule's unlock time) - the same bar as Strict Mode itself.
    const holdBack = locked && !localUnlockAllowed(s);
    if (typeof r.strictBrowserEnforcement === 'boolean') {
      if (holdBack && !r.strictBrowserEnforcement && s.strictBrowserEnforcement !== false) refused = true;
      else s.strictBrowserEnforcement = r.strictBrowserEnforcement;
    }
    // Loosening switches: a locked PC only accepts them being turned OFF.
    for (const k of ['strictAllowUpdates', 'allowListInstallers']) {
      if (typeof r[k] !== 'boolean' || r[k] === !!s[k]) continue;
      if (holdBack && r[k]) refused = true; else s[k] = r[k];
    }
    // Protection switches: a locked PC only accepts them being turned ON.
    for (const k of ['extensionEnabled', 'requireExtension', 'strictCoolingOff', 'launchOnStartup']) {
      const cur = (k === 'extensionEnabled' || k === 'launchOnStartup') ? s[k] !== false : !!s[k];
      if (typeof r[k] !== 'boolean' || r[k] === cur) continue;
      if (holdBack && !r[k]) refused = true; else s[k] = r[k];
    }
    if (typeof r.autoUpdate === 'boolean') s.autoUpdate = r.autoUpdate;
    if (r.appFilter) {
      const cur = s.appFilter || { enabled: false, allowedApps: [] };
      const next = { enabled: !!r.appFilter.enabled, allowedApps: r.appFilter.allowedApps || [] };
      // While locked an allow-list may only switch on or shrink (shrinking = stricter).
      const weaker = (cur.enabled && !next.enabled) ||
        (next.enabled && next.allowedApps.some(a => !(cur.allowedApps || []).includes(a)) && cur.enabled);
      if (holdBack && weaker) refused = true;
      else s.appFilter = next;
    }
  }
  if (refused) return 'refused';
  return canon(snapshot(s, section)) === before ? 'unchanged' : 'applied';
}

// Tracks what we last sent/applied per section, and builds outgoing patches.
function createTracker() {
  const lastSent = {};   // section -> canon string
  const lastSeenAt = {}; // section -> _at handled
  const pending = new Set(); // sections this PC couldn't take yet (it's locked)
  return {
    hasPending() { return pending.size > 0; },
    reset() { for (const k of Object.keys(lastSent)) delete lastSent[k]; for (const k of Object.keys(lastSeenAt)) delete lastSeenAt[k]; },
    // Sections changed locally since last send (plus forced push-backs).
    buildPatch(s, deviceId, pushBack = []) {
      const now = Date.now();
      const patch = {}, sent = {};
      for (const sec of SECTIONS) {
        const snap = snapshot(s, sec);
        const c = canon(snap);
        if (lastSent[sec] === c && !pushBack.includes(sec)) continue;
        // Never upload EMPTY lists from a PC that has never synced them (it
        // would wipe the account copy for every device).
        if (sec === 'desktopLists' && !(s.syncedSections && s.syncedSections[sec]) && !((snap.lists || []).length)) continue;
        sent[sec] = c;
        patch[sec] = Object.assign({}, snap, { _at: now, _by: deviceId || '', _pushback: pushBack.includes(sec) });
      }
      return Object.keys(patch).length ? { patch, commit: () => { Object.assign(lastSent, sent); for (const k of Object.keys(sent)) { lastSeenAt[k] = now; (s.syncedSections || (s.syncedSections = {}))[k] = true; } } } : null;
    },
    // Apply a remote row's data to `s` (mutated). Returns { changed, pushBack }.
    applyRemote(s, data, deviceId) {
      let changed = false;
      const pushBack = [];
      for (const sec of SECTIONS) {
        const r = data && data[sec];
        if (!r || typeof r !== 'object') continue;
        if (r._by && r._by === deviceId) { if (!lastSent[sec]) lastSent[sec] = canon(r); continue; }
        const at = Number(r._at) || 0;
        if (at && at <= (lastSeenAt[sec] || 0) && !pending.has(sec)) continue;
        const prevSeen = lastSeenAt[sec] || 0;
        lastSeenAt[sec] = at;
        let res = 'unchanged';
        const first = !(s.syncedSections && s.syncedSections[sec]);
        try { res = apply(s, sec, r, { first }); } catch (e) {}
        (s.syncedSections || (s.syncedSections = {}))[sec] = true;
        // A locked PC that can't take a looser setting yet KEEPS its own (it
        // stays locked), but no longer pushes it back over everyone else: a PC
        // that was off for weeks mustn't undo changes made while it was away.
        // It takes the account's version by itself once its own lock allows.
        if (res === 'refused') { pending.add(sec); lastSeenAt[sec] = prevSeen; }
        else { pending.delete(sec); lastSent[sec] = canon(snapshot(s, sec)); }
        if (res === 'applied') changed = true;
        if (first) changed = true;   // persist the first-sync flag
      }
      return { changed, pushBack };
    }
  };
}

module.exports = { lockOut, mergeLock, SECTIONS, snapshot, apply, canon, localUnlockAllowed, createTracker, setListsHooks };
