# Account sign-in + multi-device sync (new)

Your existing AppBlocker is unchanged — every feature still works fully
**on-device with no account**. Signing in only *adds* sync. It uses the **same
Supabase account as the desktop app**.

## What it adds
- **Account tab:** it's in **Profile → Account & sync** (top card). Tap it to
  **Sign in** or **Create account** (same email/password as the desktop app).
- **Block-list sync:** whenever you add, edit, enable/disable or delete a block
  list, it's pushed to the cloud and pulled onto your other signed-in devices
  automatically (live, via Supabase realtime).
- **Remote control:** under **Your devices**, every other device shows
  **Strict on** and **Lock all** buttons. "Strict on" arms Strict Mode on that
  device; "Lock all" turns every block list on *and* arms Strict Mode.
- **Locked devices stay locked:** while a device is in Strict Mode it ignores
  any remote change that would weaken it.

## Settings + Strict Mode sync (Dec 2026)
When you're signed in, **Profile → Account & sync → "Sync settings & Strict
Mode"** (on by default; the desktop app has the same switch under Account &
sync) keeps these the same on every device on the account, phone *and* PC:

- **Strict Mode** on/off, plus its unlock setup: timer length and start time
  (so the timer runs out at the same moment everywhere), PIN/password,
  cooldown, and the follow-schedule ranges
- the **weekly unlock window**
- the **porn / adult filter** on/off
- phone settings: the Strict options (uninstall lock, device settings, recent
  apps, split screen, reinstalled apps), block virtual browsers, block
  unsupported browsers, block-screen message, break length, breaks per day,
  startup lock time
- PC settings: browser enforcement and the app allow-list

**Rules that keep it strict:**
- Anything *stricter* always syncs: Strict on, a longer timer, a protection
  switched on, fewer or shorter breaks.
- Anything that would *weaken* a device that's in Strict Mode is refused. The
  one exception is "Strict off", which a locked device accepts only if it could
  turn Strict off itself right then: its timer has run out, it's outside its
  schedule, and the weekly window (if on) is open. PIN, cooldown and charger
  only count as met because the other device already checked them.
- When a device refuses a change, it sends its own stricter state back, so the
  strictest state ends up on every device.

Needs the `synced_settings` table + `merge_synced_settings` function. Run the
bottom section of `desktop/supabase/schema.sql` once in Supabase → SQL Editor.
Each device patches only the sections it changed, so phone and PC don't
overwrite each other (unlike the older `configs` row).

## Export to USB (desktop → Export tab)
Puts the StrictBlocker installer, all settings, and a one-time sign-in to your
account on a stick. On another PC: run `StrictBlocker-Setup.exe` from the stick,
open StrictBlocker with the stick still in, and it signs in to the same account
and loads everything. From then on the two PCs stay in sync through the account.

- Asks for your password once, to make a SEPARATE sign-in for the stick (copying
  this PC's own sign-in would log this PC out).
- On the new PC, StrictBlocker asks once ("Set it up" / "Not now"), then signs
  in, loads everything, and runs **admin lockdown**: the Windows account becomes
  Standard and a sealed admin account is created with the SAME admin password
  as the exporting PC (or a new one, shown once, if that PC had no lockdown).
  It asks first because lockdown changes the Windows account.
- The stick's sign-in and admin password work once; the PC that uses them deletes them. Export again
  for each new PC. Treat a freshly exported stick like a key until it's used.

## Per-platform list slots + "Sync now" (Dec 2026)
- Block lists now live in `synced_settings` too: `androidLists` (phones) and
  `desktopLists` (PCs), each patched on its own, so a PC saving its lists can no
  longer overwrite the phones' copy (the old shared `configs` row is ignored once
  the new slot exists; old app versions still use it).
- The ACCOUNT is the source of truth: when a device signs in (or gets a change)
  it takes exactly what the account has, unless it's in Strict Mode (then only
  stricter changes). A device never uploads EMPTY lists it has never synced, so a
  new phone or PC can't wipe the account copy.
- Each Android phone now gets its own device identity (model + short id).
  Before, two phones of the same model shared one, and ignored each other.
- Account & sync has **Send this device's blocks & Strict Mode to my account**
  and **Get them from my account** buttons on both apps.

## USB stick sync (desktop, no account needed)
Desktop app → Account & sync → **USB stick sync** → *Set up a USB stick…* and
pick the stick. That creates a `StrictBlocker Sync` folder on it, filled with
this PC's settings. Plug that stick into any other PC running StrictBlocker and
it syncs within a few seconds: block lists, allowed sites, adult filter, Strict
Mode (timer, password, schedule), weekly window and app allow-list. Leaving the
stick in keeps syncing as you change things.

- The newest change wins. A PC that has never synced takes the stick's settings.
- Same safety rules as cloud sync: a PC in Strict Mode is never weakened by the
  stick, and its stricter settings are written onto the stick instead.
- The phone doesn't use the stick. Sign in to sync it with your PCs.
- The stick holds the hashed Strict password, so keep it somewhere safe.
- Code: `desktop/src/main/usbSync.js`.

## How it's built (for reference)
- `cloud/CloudSync.kt` — sign in/up/out, device registration, push/pull of the
  block-lists JSON blob, and realtime subscriptions for configs + commands.
- `cloud/CloudModels.kt` — the `configs` / `devices` / `commands` / `synced_settings` row shapes.
- `cloud/SettingsSync.kt` — prefs ⇄ shared settings shape + the "never weaken a locked device" rules
  (desktop twin: `desktop/src/main/settingsSync.js`).
- `AppBlockerApp.kt` — initialises the cloud layer once at process start.
- `BlockListStore` now pushes on every save and can apply a remote list set.
- Only devices running **this** app sync with each other (configs are tagged
  `source: "android"`), so a differently-shaped config can't overwrite yours.

## Toolchain
Bumped to Kotlin 2.0.20 / AGP 8.6.1 / Gradle 8.9 (needed by supabase-kt 3.0.3 +
ktor 3). The GitHub Actions workflow uses Gradle 8.9 and Java 17. Nothing else
about the build changed — same `com.example.appblocker` id, same debug keystore,
same `assembleDebug` → `AppBlocker.apk` release flow.

## Note on sharing one account with the desktop app
All your devices share one cloud config row per account, so the most recent
edit wins. If you run the desktop app and this app on the same account and want
them to sync block lists too (not just phones), tell me and I'll align the two
config formats.
