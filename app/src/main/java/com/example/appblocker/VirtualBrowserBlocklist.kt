package com.example.appblocker

// Known apps used to get around blocks: app-cloners and "dual space" apps (which
// run a second, unmonitored copy of a browser), virtual-machine / sandbox apps
// (a whole second Android inside an app), and anti-detect / privacy browsers that
// deliberately hide what they're doing. Obscure everyday browsers don't need to
// be listed here - the service already blocks any "known browser" whose address
// bar it can't read when this option is on; this list is for the loophole apps
// that aren't recognised as browsers at all.
object VirtualBrowserBlocklist {

    val PACKAGES: Set<String> = setOf(
        // App cloners / dual-space / parallel apps
        "com.lbe.parallel.intl", "com.lbe.parallel",
        "com.ludashi.dualspace",
        "com.excelliance.dualaccount", "com.excelliance.multiaccount",
        "com.jiubang.commerce.gomultiple",
        "com.by.chaos",
        "com.applisto.appcloner", "com.applisto.appcloner.pro",
        "com.cloneapp.parallelspace.dualspace",
        "com.polestar.super.clone", "com.polestar.multiaccount", "com.polestar.domultiple",
        "com.trigtech.privateme",
        "com.ehawk.antivirus.applock.wifi",
        "multi.parallel.dualspace.cloner",
        "com.parallel.space.lite",
        "com.dualspace.multispace.android",
        "com.oasisfeng.island",
        "com.catchingnow.icebox",
        // Virtual machine / sandbox apps (a second Android inside an app)
        "com.vmos.pro", "com.vmos.glb", "com.vmos.mobile",
        "com.x8zs.sandbox", "com.x8zs",
        "com.vphone.launcher",
        "com.redfinger.fosapp",
        "win.lioil.vbox", "win.lioil.vbox.pro",
        "com.lody.virtual", "io.va.exposed", "com.limbo.emu.main",
        // Trickster's own phone app: opens profiles in its own engine where the
        // StrictBlocker extension can't run
        "com.trickster.mobile",
        // Anti-detect / privacy / "hidden" browsers
        "org.torproject.torbrowser", "org.torproject.torbrowser_alpha",
        "com.cloudmosa.puffinFree", "com.cloudmosa.puffinIncognito",
        "com.jio.web",
        "fast.explorer.web.browser",
        "com.ucturbo",
        "secret.browser.incognito",
        "com.incognito.web.browser.anonymous.browsing",
        "com.privacybrowser.secure",
    )

    fun contains(pkg: String): Boolean = pkg in PACKAGES
}
