package com.example.appblocker

import android.content.Context

// The set of things Strict Mode locks down, matching AppBlock's
// "Select options" screen. Two of these (recent apps / split screen)
// are stored for UI parity but are NOT enforced - see MainActivity's
// StrictOptionsActivity comments for why.
object StrictOptionsStore {

    private const val PREFS_NAME = "app_blocker_prefs"

    private const val KEY_LOCK_BLOCKINGS_IN_APP = "opt_lock_blockings_in_app"
    private const val KEY_DISABLE_UNINSTALL = "opt_disable_uninstall"
    private const val KEY_BLOCK_DEVICE_SETTINGS = "opt_block_device_settings"
    private const val KEY_BLOCK_RECENT_APPS = "opt_block_recent_apps" // UI only, not enforced
    private const val KEY_BLOCK_SPLIT_SCREEN = "opt_block_split_screen" // UI only, not enforced
    private const val KEY_BLOCK_REINSTALLED_APPS = "opt_block_reinstalled_apps"
    private const val KEY_ALLOW_SELF_UPDATE = "opt_allow_self_update_in_strict"
    private const val KEY_SELF_UPDATE_AT = "self_update_started_at"

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isLockBlockingsInApp(context: Context) = prefs(context).getBoolean(KEY_LOCK_BLOCKINGS_IN_APP, false)
    fun setLockBlockingsInApp(context: Context, value: Boolean) =
        prefs(context).edit().putBoolean(KEY_LOCK_BLOCKINGS_IN_APP, value).apply()

    fun isDisableUninstall(context: Context) = prefs(context).getBoolean(KEY_DISABLE_UNINSTALL, true)
    fun setDisableUninstall(context: Context, value: Boolean) =
        prefs(context).edit().putBoolean(KEY_DISABLE_UNINSTALL, value).apply()

    fun isBlockDeviceSettings(context: Context) = prefs(context).getBoolean(KEY_BLOCK_DEVICE_SETTINGS, true)
    fun setBlockDeviceSettings(context: Context, value: Boolean) =
        prefs(context).edit().putBoolean(KEY_BLOCK_DEVICE_SETTINGS, value).apply()

    fun isBlockRecentApps(context: Context) = prefs(context).getBoolean(KEY_BLOCK_RECENT_APPS, true)
    fun setBlockRecentApps(context: Context, value: Boolean) =
        prefs(context).edit().putBoolean(KEY_BLOCK_RECENT_APPS, value).apply()

    fun isBlockSplitScreen(context: Context) = prefs(context).getBoolean(KEY_BLOCK_SPLIT_SCREEN, true)
    fun setBlockSplitScreen(context: Context, value: Boolean) =
        prefs(context).edit().putBoolean(KEY_BLOCK_SPLIT_SCREEN, value).apply()

    fun isBlockReinstalledApps(context: Context) = prefs(context).getBoolean(KEY_BLOCK_REINSTALLED_APPS, true)
    fun setBlockReinstalledApps(context: Context, value: Boolean) =
        prefs(context).edit().putBoolean(KEY_BLOCK_REINSTALLED_APPS, value).apply()

    // OPT-IN loosening: let StrictBlocker's own in-app updater install official
    // updates while Strict Mode is on (Strict Mode stays on through the update).
    // Off by default. Can only be switched ON while Strict Mode is off.
    // On by default. Existing installs that had it off get it switched on once,
    // the first time this runs while Strict Mode is OFF (never during a lock).
    fun isAllowSelfUpdate(context: Context): Boolean {
        val p = prefs(context)
        if (!p.getBoolean("self_update_default_on_v1", false) && !StrictModeStore.isActive(context)) {
            p.edit().putBoolean(KEY_ALLOW_SELF_UPDATE, true).putBoolean("self_update_default_on_v1", true).apply()
            return true
        }
        return p.getBoolean(KEY_ALLOW_SELF_UPDATE, true)
    }
    fun setAllowSelfUpdate(context: Context, value: Boolean) =
        prefs(context).edit().putBoolean(KEY_ALLOW_SELF_UPDATE, value).apply()

    // The installer screen is only let through for a short time after the in-app
    // updater itself opened it - never for an APK opened from anywhere else.
    fun markSelfUpdateStarted(context: Context) =
        prefs(context).edit().putLong(KEY_SELF_UPDATE_AT, System.currentTimeMillis()).apply()
    fun selfUpdateInProgress(context: Context): Boolean {
        val at = prefs(context).getLong(KEY_SELF_UPDATE_AT, 0L)
        return isAllowSelfUpdate(context) && at > 0 && System.currentTimeMillis() - at in 0..(3 * 60 * 1000L)
    }
}
