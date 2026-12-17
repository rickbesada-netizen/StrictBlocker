package com.example.appblocker

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Bundle

// Lets the linked Trickster ask "may this page open?". The answer comes from the
// same BlockEngine as every other browser, so lists, schedules, keywords, breaks
// and the adult filter all apply. Read-only, and it answers nobody else.
class FilterProvider : ContentProvider() {

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        val context = context ?: return null
        val caller = callingPackage ?: return null // Android checks this name against the caller
        if (method != "check" || !TricksterLink.isLinked(context, caller)) return null
        val address = arg?.substringAfter("://") ?: return null
        val host = WebsiteUtils.normalizeDomain(address)
        val decision = host?.let { BlockEngine.decisionForAddress(context, it, address) }
        return Bundle().apply {
            putBoolean("blocked", decision != null)
            putString("title", decision?.title)
            putString("detail", listOfNotNull(decision?.subtitle, decision?.untilText).joinToString(" · "))
        }
    }

    override fun onCreate(): Boolean = true
    override fun query(uri: Uri, projection: Array<String>?, selection: String?, args: Array<String>?, sort: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, args: Array<String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<String>?): Int = 0
}
