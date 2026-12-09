package com.example.appblocker.cloud

import android.content.Context
import com.example.appblocker.AdultBlockStore
import com.example.appblocker.AppSettings
import com.example.appblocker.DeviceOwner
import com.example.appblocker.StrictModeStore
import com.example.appblocker.StrictOptionsStore
import com.example.appblocker.StrictScheduleStore
import com.example.appblocker.TimeRange
import com.example.appblocker.UnlockMethod
import com.example.appblocker.UnlockMethodStore
import com.example.appblocker.VirtualBrowserStore
import com.example.appblocker.WeeklyWindowStore
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Settings + Strict Mode sync (the `synced_settings` row). Pure translation
 * between this phone's prefs and the shared cloud shape, plus the safety rules
 * for applying a remote change:
 *
 *  - Anything that makes the device STRICTER is always applied (Strict on,
 *    a longer timer, a protection switched on, fewer breaks...).
 *  - Anything that would WEAKEN a device that is in Strict Mode is refused,
 *    unless this device would let you do the same thing locally right now
 *    (e.g. "Strict off" is accepted once the timer has run out here too and
 *    the weekly window, if on, is open).
 *
 * The `strict` / `weeklyWindow` / `adultFilter` sections use the SAME shape as
 * the desktop app, so a phone and a PC on one account share one Strict Mode.
 */
object SettingsSync {

    const val STRICT = "strict"
    const val WEEKLY = "weeklyWindow"
    const val ADULT = "adultFilter"
    const val ANDROID = "android"
    val SECTIONS = listOf(STRICT, WEEKLY, ADULT, ANDROID)

    // ---------------------------------------------------------------- snapshot

    fun snapshot(c: Context, section: String): JsonObject = when (section) {
        STRICT -> strict(c)
        WEEKLY -> weekly(c)
        ADULT -> buildJsonObject { put("enabled", AdultBlockStore.isEnabled(c)) }
        else -> android(c)
    }

    private fun methodKey(m: UnlockMethod) = when (m) {
        UnlockMethod.TIMER -> "timer"
        UnlockMethod.FOLLOW_SCHEDULES -> "schedule"
        UnlockMethod.CHARGER -> "charger"
        UnlockMethod.COOLDOWN -> "cooldown"
        UnlockMethod.PIN_CODE -> "password"   // same SHA-256 hash as desktop
    }

    private fun methodFromKey(k: String): UnlockMethod? = when (k) {
        "timer" -> UnlockMethod.TIMER
        "schedule" -> UnlockMethod.FOLLOW_SCHEDULES
        "charger" -> UnlockMethod.CHARGER
        "cooldown" -> UnlockMethod.COOLDOWN
        "password" -> UnlockMethod.PIN_CODE
        else -> null
    }

    private fun strict(c: Context): JsonObject {
        val on = StrictModeStore.isActive(c)
        return buildJsonObject {
            put("enabled", on)
            put("activatedAt", if (on) UnlockMethodStore.getActivatedAt(c) else 0L)
            put("methods", buildJsonArray {
                UnlockMethodStore.getSelectedMethods(c).map(::methodKey).sorted().forEach { add(JsonPrimitive(it)) }
            })
            put("timerMinutes", UnlockMethodStore.getTimerMinutes(c))
            put("cooldownSeconds", UnlockMethodStore.getCooldownSeconds(c))
            put("passwordHash", UnlockMethodStore.pinHash(c))
            put("ranges", buildJsonArray { StrictScheduleStore.getRanges(c).forEach { add(rangeOut(it)) } })
        }
    }

    private fun weekly(c: Context) = buildJsonObject {
        put("enabled", WeeklyWindowStore.isEnabled(c))
        put("day", WeeklyWindowStore.day(c))
        put("start", WeeklyWindowStore.start(c))
        put("minutes", WeeklyWindowStore.minutes(c))
    }

    private fun android(c: Context) = buildJsonObject {
        put("lockBlockingsInApp", StrictOptionsStore.isLockBlockingsInApp(c))
        put("disableUninstall", StrictOptionsStore.isDisableUninstall(c))
        put("blockDeviceSettings", StrictOptionsStore.isBlockDeviceSettings(c))
        put("blockRecentApps", StrictOptionsStore.isBlockRecentApps(c))
        put("blockSplitScreen", StrictOptionsStore.isBlockSplitScreen(c))
        put("blockReinstalledApps", StrictOptionsStore.isBlockReinstalledApps(c))
        put("blockVirtualBrowsers", VirtualBrowserStore.isEnabled(c))
        put("blockUnsupportedBrowsers", AdultBlockStore.blockUnsupportedBrowsers(c))
        put("blockMessage", AppSettings.blockMessage(c))
        put("breakMinutes", AppSettings.breakMinutes(c))
        put("breaksPerDay", AppSettings.breaksPerDay(c))
        put("startupLockSeconds", AppSettings.startupLockSeconds(c))
    }

    // Android TimeRange (Calendar days 1..7, minutes) <-> shared (0..6, "HH:MM").
    private fun hhmm(m: Int) = "%02d:%02d".format(m / 60, m % 60)
    private fun mins(s: String?): Int {
        val p = (s ?: "0:0").split(":")
        return (p.getOrNull(0)?.toIntOrNull() ?: 0) * 60 + (p.getOrNull(1)?.toIntOrNull() ?: 0)
    }
    private fun rangeOut(r: TimeRange) = buildJsonObject {
        put("days", buildJsonArray { r.days.sorted().forEach { add(JsonPrimitive(it - 1)) } })
        put("start", hhmm(r.startMinutes))
        put("end", hhmm(r.endMinutes))
    }
    private fun rangeIn(o: JsonObject) = TimeRange(
        days = (o["days"] as? JsonArray)?.mapNotNull { it.jsonPrimitive.intOrNull?.plus(1) }?.toSet() ?: emptySet(),
        startMinutes = mins(o.str("start")),
        endMinutes = mins(o.str("end"))
    )

    // ---------------------------------------------------------------- apply

    /** Result of applying one remote section. */
    enum class Outcome { APPLIED, UNCHANGED, REFUSED }

    fun apply(c: Context, section: String, remote: JsonObject): Outcome {
        val before = snapshot(c, section)
        val refused = when (section) {
            STRICT -> applyStrict(c, remote)
            WEEKLY -> applyWeekly(c, remote)
            ADULT -> applyAdult(c, remote)
            ANDROID -> applyAndroid(c, remote)
            else -> false
        }
        val after = snapshot(c, section)
        return when {
            refused -> Outcome.REFUSED
            after != before -> Outcome.APPLIED
            else -> Outcome.UNCHANGED
        }
    }

    /** True when this device could turn Strict Mode off by itself right now
     *  (ignoring PIN / cooldown / charger, which the other device already met). */
    private fun localUnlockAllowed(c: Context): Boolean {
        if (WeeklyWindowStore.isEnabled(c) && !WeeklyWindowStore.within(c)) return false
        val methods = UnlockMethodStore.getSelectedMethods(c)
        if (UnlockMethod.TIMER in methods && System.currentTimeMillis() < timerEnd(c)) return false
        if (UnlockMethod.FOLLOW_SCHEDULES in methods &&
            StrictScheduleStore.hasSchedule(c) && StrictScheduleStore.isWithinSchedule(c)) return false
        return true
    }

    private fun timerEnd(c: Context): Long =
        UnlockMethodStore.getActivatedAt(c) + UnlockMethodStore.getTimerMinutes(c) * 60_000L

    /** Returns true if the change was refused (would weaken a locked device). */
    private fun applyStrict(c: Context, r: JsonObject): Boolean {
        val localOn = StrictModeStore.isActive(c)
        val remoteOn = r.bool("enabled") ?: return false
        val remoteAt = r.long("activatedAt") ?: 0L
        val remoteMethods = (r["methods"] as? JsonArray)
            ?.mapNotNull { it.jsonPrimitive.contentOrNull?.let(::methodFromKey) }?.toSet()

        fun copyConfig() {
            remoteMethods?.let { UnlockMethodStore.setSelectedMethods(c, it) }
            r.int("timerMinutes")?.let { UnlockMethodStore.setTimerMinutes(c, it.coerceAtLeast(1)) }
            r.int("cooldownSeconds")?.let { UnlockMethodStore.setCooldownSeconds(c, it.coerceAtLeast(0)) }
            r.str("passwordHash")?.let { UnlockMethodStore.setPinHash(c, it) }
            (r["ranges"] as? JsonArray)?.let { arr ->
                StrictScheduleStore.setRanges(c, arr.mapNotNull { (it as? JsonObject)?.let(::rangeIn) })
            }
        }

        return when {
            // Off here, on there -> lock this device too, same timer + methods.
            !localOn && remoteOn -> {
                copyConfig()
                UnlockMethodStore.setActivatedAt(c, if (remoteAt > 0) remoteAt else System.currentTimeMillis())
                StrictModeStore.setActive(c, true)
                DeviceOwner.sync(c)
                false
            }
            // Both off -> just take the newer unlock configuration.
            !localOn && !remoteOn -> { copyConfig(); false }
            // Both on -> methods stay frozen; only a LONGER timer is taken.
            localOn && remoteOn -> {
                val rTimer = r.int("timerMinutes") ?: 0
                val remoteEnd = remoteAt + rTimer * 60_000L
                val hasTimer = remoteMethods?.contains(UnlockMethod.TIMER) == true &&
                    UnlockMethod.TIMER in UnlockMethodStore.getSelectedMethods(c)
                if (hasTimer && remoteAt > 0 && remoteEnd > timerEnd(c)) {
                    UnlockMethodStore.setActivatedAt(c, remoteAt)
                    UnlockMethodStore.setTimerMinutes(c, rTimer)
                    false
                } else hasTimer && remoteEnd < timerEnd(c)  // ours runs longer -> push it back
            }
            // On here, off there -> only if this device could unlock right now too.
            else -> {
                if (!localUnlockAllowed(c)) return true
                StrictModeStore.setActive(c, false)
                UnlockMethodStore.clearCooldown(c)
                DeviceOwner.sync(c)
                copyConfig()
                false
            }
        }
    }

    private fun applyWeekly(c: Context, r: JsonObject): Boolean {
        // Same rule as the Strict tab: only editable while unlocked or inside the window.
        if (StrictModeStore.isActive(c) && WeeklyWindowStore.isEnabled(c) && !WeeklyWindowStore.within(c)) return true
        WeeklyWindowStore.set(
            c,
            r.bool("enabled") ?: WeeklyWindowStore.isEnabled(c),
            r.int("day") ?: WeeklyWindowStore.day(c),
            r.str("start") ?: WeeklyWindowStore.start(c),
            r.int("minutes") ?: WeeklyWindowStore.minutes(c)
        )
        return false
    }

    private fun applyAdult(c: Context, r: JsonObject): Boolean {
        val on = r.bool("enabled") ?: return false
        if (!on && AdultBlockStore.isEnabled(c) && StrictModeStore.isActive(c)) return true
        if (on != AdultBlockStore.isEnabled(c)) AdultBlockStore.setEnabled(c, on)
        return false
    }

    private fun applyAndroid(c: Context, r: JsonObject): Boolean {
        val locked = StrictModeStore.isActive(c)
        var refusedAny = false

        // A protection switch: while locked it may only be turned ON.
        fun flag(key: String, cur: Boolean, set: (Boolean) -> Unit) {
            val v = r.bool(key) ?: return
            if (v == cur) return
            if (locked && !v) { refusedAny = true; return }
            set(v)
        }
        flag("lockBlockingsInApp", StrictOptionsStore.isLockBlockingsInApp(c)) { StrictOptionsStore.setLockBlockingsInApp(c, it) }
        flag("disableUninstall", StrictOptionsStore.isDisableUninstall(c)) { StrictOptionsStore.setDisableUninstall(c, it) }
        flag("blockDeviceSettings", StrictOptionsStore.isBlockDeviceSettings(c)) { StrictOptionsStore.setBlockDeviceSettings(c, it) }
        flag("blockRecentApps", StrictOptionsStore.isBlockRecentApps(c)) { StrictOptionsStore.setBlockRecentApps(c, it) }
        flag("blockSplitScreen", StrictOptionsStore.isBlockSplitScreen(c)) { StrictOptionsStore.setBlockSplitScreen(c, it) }
        flag("blockReinstalledApps", StrictOptionsStore.isBlockReinstalledApps(c)) { StrictOptionsStore.setBlockReinstalledApps(c, it) }
        flag("blockVirtualBrowsers", VirtualBrowserStore.isEnabled(c)) { VirtualBrowserStore.setEnabled(c, it) }
        flag("blockUnsupportedBrowsers", AdultBlockStore.blockUnsupportedBrowsers(c)) { AdultBlockStore.setBlockUnsupportedBrowsers(c, it) }

        r.str("blockMessage")?.let { if (it != AppSettings.blockMessage(c)) AppSettings.setBlockMessage(c, it) }

        // Numbers: while locked, breaks may only get shorter/fewer, startup lock only longer.
        fun num(key: String, cur: Int, stricterIfLower: Boolean, set: (Int) -> Unit) {
            val v = r.int(key) ?: return
            if (v == cur) return
            val stricter = if (stricterIfLower) v < cur else v > cur
            if (locked && !stricter) { refusedAny = true; return }
            set(v)
        }
        num("breakMinutes", AppSettings.breakMinutes(c), true) { AppSettings.setBreakMinutes(c, it) }
        num("breaksPerDay", AppSettings.breaksPerDay(c), true) { AppSettings.setBreaksPerDay(c, it) }
        num("startupLockSeconds", AppSettings.startupLockSeconds(c), false) { AppSettings.setStartupLockSeconds(c, it) }

        if (locked) DeviceOwner.sync(c)
        return refusedAny
    }

    /** The section without its `_at` / `_by` / `_pushback` metadata. */
    fun strip(o: JsonObject): JsonObject = JsonObject(o.filterKeys { !it.startsWith("_") })

    // ---------------------------------------------------------------- json helpers
    private fun JsonObject.prim(k: String): JsonPrimitive? = this[k] as? JsonPrimitive
    private fun JsonObject.bool(k: String) = prim(k)?.booleanOrNull
    private fun JsonObject.int(k: String) = prim(k)?.intOrNull
    private fun JsonObject.long(k: String) = prim(k)?.longOrNull
    private fun JsonObject.str(k: String) = prim(k)?.contentOrNull
}
