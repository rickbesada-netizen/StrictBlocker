package com.example.appblocker

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.ZipFile

// Finds apps by WHAT THEY CONTAIN, not by name or by how they register.
//
// An anti-detect or "private" browser can avoid declaring itself a browser to
// Android and pick an innocent name, so the other checks miss it. But to show
// web pages it has to ship a browser engine, and app cloners / virtual phones
// have to ship the sandbox that runs the hidden second copy of other apps.
// Both are native libraries inside the APK, which any app may read:
//   - Firefox engine (GeckoView): libxul.so / libmozglue.so
//   - Chromium engine: libchrome.so / libmonochrome*.so / libchromium*.so
//     (ordinary apps use Android's shared WebView instead and ship none of these)
//   - App-cloner / virtual-phone sandboxes: libva++.so (VirtualApp),
//     libsandhook*.so, libvmos*.so
// Results are cached per package and app version.
object BrowserEngineDetector {

    private val ENGINE_LIB = Regex(
        """^lib/[^/]+/(libxul\.so|libmozglue\.so|libgeckoview.*\.so|libchrome\.so|libmonochrome.*\.so|libchromium.*\.so)$"""
    )
    private val SANDBOX_LIB = Regex(
        """^lib/[^/]+/(libva\+\+\.so|libvirtualapp.*\.so|libsandhook.*\.so|libvmos.*\.so|libv\+\+\.so)$"""
    )

    enum class Kind { BROWSER_ENGINE, APP_SANDBOX }

    private val cache = ConcurrentHashMap<String, Pair<Long, Kind?>>()

    fun detect(context: Context, pkg: String): Kind? {
        val pm = context.packageManager
        val (info, version) = try {
            val pi = pm.getPackageInfo(pkg, 0)
            pi.applicationInfo to pi.lastUpdateTime
        } catch (e: PackageManager.NameNotFoundException) {
            return null
        }
        if (info == null) return null
        // Apps that came with the phone (system browser, WebView itself) aren't loopholes.
        if (info.flags and ApplicationInfo.FLAG_SYSTEM != 0 &&
            info.flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP == 0) return null
        cache[pkg]?.let { (v, kind) -> if (v == version) return kind }
        val kind = scan(info)
        cache[pkg] = version to kind
        return kind
    }

    private fun scan(info: ApplicationInfo): Kind? {
        val apks = listOfNotNull(info.sourceDir) + (info.splitSourceDirs?.toList() ?: emptyList())
        var found: Kind? = null
        for (apk in apks) {
            try {
                ZipFile(apk).use { zip ->
                    val entries = zip.entries()
                    while (entries.hasMoreElements()) {
                        val name = entries.nextElement().name
                        if (!name.startsWith("lib/")) continue
                        if (SANDBOX_LIB.matches(name)) return Kind.APP_SANDBOX
                        if (ENGINE_LIB.matches(name)) found = Kind.BROWSER_ENGINE
                    }
                }
            } catch (e: Exception) {
                // Can't read it: leave the decision to the other checks.
            }
        }
        // Libraries can also be unpacked next to the app instead of left in the APK.
        if (found == null) {
            val dir = info.nativeLibraryDir?.let { java.io.File(it) }
            val libs = dir?.list()?.toList() ?: emptyList()
            for (lib in libs) {
                if (SANDBOX_LIB.matches("lib/x/$lib")) return Kind.APP_SANDBOX
                if (ENGINE_LIB.matches("lib/x/$lib")) found = Kind.BROWSER_ENGINE
            }
        }
        return found
    }
}
