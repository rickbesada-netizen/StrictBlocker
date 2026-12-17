package com.example.appblocker

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import java.security.MessageDigest

// Trickster 2 and 3 ship their own browser engine, so StrictBlocker can't read their
// address bar. A linked Trickster runs THROUGH StrictBlocker instead: it is a version
// that asks FilterProvider about every page, signed with the same key as the copy that
// was linked while Strict Mode was off. An unlinked Trickster 3 stays blocked.
object TricksterLink {

    const val TRICKSTER_3 = "com.trickster.browser"
    val PACKAGES = setOf(TRICKSTER_3, "com.trickster.mobile")
    private const val DECLARES_LINK = "com.strictblocker.FILTER_LINK"
    private const val PREFS_NAME = "app_blocker_prefs"
    private const val KEY_SIGNER = "trickster_signer_"

    fun isLinked(context: Context, pkg: String): Boolean {
        if (pkg !in PACKAGES || !asksBeforeEveryPage(context, pkg)) return false
        val signer = signerOf(context, pkg) ?: return false
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.getString(KEY_SIGNER + pkg, null)?.let { return it == signer }
        // First link allows a new browser, which loosens blocking, so never during Strict Mode.
        if (StrictModeStore.isActive(context)) return false
        prefs.edit().putString(KEY_SIGNER + pkg, signer).apply()
        return true
    }

    private fun asksBeforeEveryPage(context: Context, pkg: String): Boolean = try {
        val info = context.packageManager.getApplicationInfo(pkg, PackageManager.GET_META_DATA)
        (info.metaData?.getInt(DECLARES_LINK, 0) ?: 0) >= 1
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    fun signerOf(context: Context, pkg: String): String? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return null // no reliable signer before Android 9
        val signers = try {
            context.packageManager.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES)
                .signingInfo?.apkContentsSigners
        } catch (e: PackageManager.NameNotFoundException) {
            null
        } ?: return null
        val only = signers.singleOrNull() ?: return null
        return MessageDigest.getInstance("SHA-256").digest(only.toByteArray()).joinToString("") { "%02x".format(it) }
    }
}
