package com.example.appblocker

import android.content.Context

// Decides whether an app should be blocked as a "virtual browser" loophole.
// Returns a BlockDecision to show, or null to allow. Only acts when the
// standalone "Block virtual browsers" switch is on.
object VirtualBrowserGuard {

    fun decision(context: Context, pkg: String): BlockDecision? {
        if (!VirtualBrowserStore.isEnabled(context)) return null
        if (pkg == context.packageName) return null

        // Never touch Samsung Internet / Chrome / Firefox etc. - those are the
        // supported browsers website blocking already covers.
        if (BrowserUrlReader.isSupportedBrowser(pkg)) return null

        // Trickster is fine while every page in it is checked by StrictBlocker.
        if (TricksterLink.isLinked(context, pkg)) return null
        if (pkg == TricksterLink.TRICKSTER_3) return BlockDecision(
            title = "Trickster isn't connected",
            subtitle = "Update Trickster, then open it once while Strict Mode is off. " +
                "After that it stays allowed, with your blocks working inside it."
        )

        val isLoophole =
            VirtualBrowserBlocklist.contains(pkg) ||
                // Ships its own browser engine or an app-cloner sandbox, whatever
                // it's called and however it registers (anti-detect browsers,
                // renamed browsers, "dual space" apps, virtual phones).
                BrowserEngineDetector.detect(context, pkg) != null ||
                // ANY browser we can't read/verify is a bypass risk while this
                // option is on - including obscure / store-downloaded browsers
                // discovered dynamically, not just ones in our static lists.
                BrowserUrlReader.isWebBrowser(context, pkg) ||
                // "All-in-one" webview wrapper apps (a grid of Google/TikTok/etc.
                // loaded in an in-app WebView) don't register as real browsers, so
                // the checks above miss them. Catch them by name instead.
                looksLikeBrowserByName(context, pkg)

        if (!isLoophole) return null

        return BlockDecision(
            title = "${AppCatalog.label(context, pkg)} is blocked",
            subtitle = "Virtual and unverifiable browsers are blocked so they can't be " +
                "used to get around your blocks. Use Chrome, Firefox, Samsung Internet or Edge."
        )
    }

    // Label / package keywords that mark an app as a browser or in-app web
    // wrapper even when it doesn't declare itself a browser to the system.
    private val NAME_HINTS = listOf(
        "browser", "webview", "web view", "web explorer", "web surf", "surf web",
        "incognito", "private browsing", "anonymous browser", "proxy browser",
        "web browser", "all in one browser", "app browser"
    )

    private fun looksLikeBrowserByName(context: Context, pkg: String): Boolean {
        val label = try {
            AppCatalog.label(context, pkg).lowercase()
        } catch (e: Exception) {
            ""
        }
        val p = pkg.lowercase()
        // Package is checked without spaces (e.g. "appbrowser", "webbrowser").
        return NAME_HINTS.any { hint ->
            label.contains(hint) || p.contains(hint.replace(" ", ""))
        }
    }
}
