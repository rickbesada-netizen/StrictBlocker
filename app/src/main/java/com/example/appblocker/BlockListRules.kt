package com.example.appblocker

/**
 * "Does this change make a block list weaker?" Used by the list editor (add-only
 * while Strict Mode is on) and by cloud sync (a locked device still accepts
 * changes from other devices that only ADD blocking).
 */
object BlockListRules {

    /** True if `now` blocks anything less than `before` did. */
    fun weakens(before: BlockList, now: BlockList): Boolean {
        if (before.allowMode != now.allowMode) return true
        // In block mode, dropping an app/site/keyword weakens it. In allow mode,
        // the app set is an allow-list, so ADDING an app weakens it - guard both.
        val appsWeakened = if (before.allowMode) !before.apps.containsAll(now.apps)
        else !now.apps.containsAll(before.apps)
        if (appsWeakened) return true
        if (!now.websites.containsAll(before.websites)) return true
        if (!now.keywords.containsAll(before.keywords)) return true
        if (before.blockNotifications && !now.blockNotifications) return true
        // A limit that got larger, or was added where there was none, is weaker.
        if (limitWeaker(before.usageLimitMinutes, now.usageLimitMinutes)) return true
        if (limitWeaker(before.launchLimit, now.launchLimit)) return true
        // Schedule: every previously-blocked (day,minute) must still be blocked.
        if (scheduleWeaker(before, now)) return true
        return false
    }

    // 0 = no limit = strictest. Larger limit = weaker. Adding a limit where
    // there was none is weaker.
    private fun limitWeaker(before: Int, now: Int): Boolean = when {
        before == 0 && now == 0 -> false
        before == 0 && now > 0 -> true
        now == 0 -> false
        else -> now > before
    }

    private fun scheduleWeaker(before: BlockList, now: BlockList): Boolean {
        if (!before.scheduleEnabled) {
            // Was always-on; now scheduled means some times are no longer blocked.
            return now.scheduleEnabled
        }
        if (!now.scheduleEnabled) return false // now always-on = stricter
        // Sample every day/half-hour the old config blocked; all must still block.
        val cal = java.util.Calendar.getInstance()
        for (dow in 1..7) {
            for (mins in 0 until 1440 step 30) {
                cal.set(java.util.Calendar.DAY_OF_WEEK, dow)
                cal.set(java.util.Calendar.HOUR_OF_DAY, mins / 60)
                cal.set(java.util.Calendar.MINUTE, mins % 60)
                cal.set(java.util.Calendar.SECOND, 0)
                if (before.isWithinSchedule(cal) && !now.isWithinSchedule(cal)) return true
            }
        }
        return false
    }

    /**
     * Merge lists from another device into a LOCKED device's lists: take each
     * remote change unless it weakens the local list; keep local lists the
     * remote deleted; add new remote lists. Returns the merged lists.
     */
    fun mergeStricter(local: List<BlockList>, remote: List<BlockList>): List<BlockList> {
        val remoteById = remote.associateBy { it.id }
        val out = local.map { l ->
            val r = remoteById[l.id] ?: return@map l
            if (weakens(l, r) || (l.enabled && !r.enabled)) l else r
        }.toMutableList()
        val localIds = local.map { it.id }.toSet()
        remote.filter { it.id !in localIds }.forEach { out.add(it) }
        return out
    }
}
