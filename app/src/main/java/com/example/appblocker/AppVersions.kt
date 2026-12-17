package com.example.appblocker

import android.content.Context

// Ordinary updates keep an app's package name, so ticked apps stay ticked. Some apps
// come out as a NEW package instead ("Trickster" -> "Trickster 3"). An "allow only"
// list treats that as the same app only when the maker's signing key AND the name
// (ignoring a version number on the end) both match an app that was ticked.
object AppVersions {

    private const val PREFS_NAME = "app_identities"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    // "Trickster 3" -> "trickster", "My App v2.1" -> "myapp"
    fun baseName(label: String): String =
        AppCatalog.simplify(label.trim().replace(Regex("""\s+v?\d+(\.\d+)*$""", RegexOption.IGNORE_CASE), ""))

    private fun identity(context: Context, pkg: String): String? {
        if (!AppCatalog.isInstalled(context, pkg)) return null
        val name = baseName(AppCatalog.label(context, pkg)).ifEmpty { return null }
        return TricksterLink.signerOf(context, pkg)?.let { "$it|$name" }
    }

    // Saved so the match still works after the old version has been uninstalled.
    fun remember(context: Context, lists: List<BlockList>) {
        val edit = prefs(context).edit()
        for (pkg in lists.filter { it.allowMode }.flatMap { it.apps }.toSet()) {
            identity(context, pkg)?.let { edit.putString(pkg, it) }
        }
        edit.apply()
    }

    fun isNewVersionOfAny(context: Context, pkg: String, allowed: Set<String>): Boolean {
        // Trickster's versions have different keys, but a linked one is already verified.
        if (allowed.any { it in TricksterLink.PACKAGES } && TricksterLink.isLinked(context, pkg)) return true
        val mine = identity(context, pkg) ?: return false
        return allowed.any { (identity(context, it) ?: prefs(context).getString(it, null)) == mine }
    }
}
