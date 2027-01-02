package com.example.appblocker.cloud

import android.content.Context
import android.os.Build
import com.example.appblocker.BlockListStore
import com.example.appblocker.StrictModeStore
import io.github.jan.supabase.SupabaseClient
import io.github.jan.supabase.auth.Auth
import io.github.jan.supabase.auth.auth
import io.github.jan.supabase.auth.providers.builtin.Email
import io.github.jan.supabase.createSupabaseClient
import io.github.jan.supabase.postgrest.Postgrest
import io.github.jan.supabase.postgrest.from
import io.github.jan.supabase.postgrest.postgrest
import io.github.jan.supabase.postgrest.query.filter.FilterOperator
import io.github.jan.supabase.realtime.PostgresAction
import io.github.jan.supabase.realtime.Realtime
import io.github.jan.supabase.realtime.channel
import io.github.jan.supabase.realtime.postgresChangeFlow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/**
 * Account sign-in + multi-device sync, on the SAME Supabase account as the
 * desktop app. Everything the app does on-device works with no account; signing
 * in adds: block lists sync across devices, and receiving remote
 * "Strict on" / "Lock all" commands from your other devices.
 *
 * Block lists are the single source of truth (BlockListStore's JSON blob); we
 * push that blob up on every local change and apply it down on remote changes.
 *
 * Settings + Strict Mode sync (toggle: "Sync settings & Strict Mode", on by
 * default): Strict Mode on/off, its timer / PIN / cooldown / schedule, the
 * weekly unlock window, the adult filter and the phone's other settings live in
 * the `synced_settings` row, shared with the desktop app. See SettingsSync for
 * the "never weaken a locked device" rules.
 */
object CloudSync {
    // Same project as desktop. Public client values (safe to embed).
    private const val URL = "https://witygsuyvkxhmhbjtxnu.supabase.co"
    private const val ANON =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndpdHlnc3V5dmt4aG1oYmp0eG51Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE1ODUyMzEsImV4cCI6MjEwNzE2MTIzMX0.1dDJxkHTHAJPsw1OzbrnleeAIZ-Q-nWdSyad84mwaEA"

    lateinit var client: SupabaseClient
        private set

    private val scope = CoroutineScope(Dispatchers.IO)
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private lateinit var appContext: Context
    private lateinit var prefs: android.content.SharedPreferences
    private var deviceId: String? = null
    @Volatile private var applyingRemote = false

    // ---- settings sync state ----
    private const val KEY_SYNC_SETTINGS = "sync_settings"
    private val lastSent = java.util.concurrent.ConcurrentHashMap<String, JsonObject>()
    // `_at` of the newest version of each section we've already handled, so an
    // update to ONE section doesn't make us re-apply stale copies of the others.
    private val lastSeenAt = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private var settingsPushJob: Job? = null
    // Held strongly: SharedPreferences only keeps a weak reference to listeners.
    private val settingsListener =
        android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> scheduleSettingsPush() }

    /** Called (on a background thread) after remote settings changed this device. */
    @Volatile var onRemoteSettingsApplied: (() -> Unit)? = null

    // Sections this phone has synced at least once (persisted). Until then a
    // section is combined, not replaced (see SettingsSync.apply).
    private fun syncedOnce(sec: String) = prefs.getStringSet("synced_sections", emptySet())!!.contains(sec)
    private fun markSynced(secs: Collection<String>) {
        if (secs.isEmpty()) return
        val cur = prefs.getStringSet("synced_sections", emptySet())!!.toMutableSet()
        if (cur.addAll(secs)) prefs.edit().putStringSet("synced_sections", cur).apply()
    }
    // Once the account has the new per-platform list slot, the old shared
    // "configs" row (which PCs and phones overwrote) is no longer applied.
    private val newListsSeen get() = prefs.getBoolean("new_lists_seen", false)

    /** "Sync settings & Strict Mode" switch (Profile -> Account & sync). Default on. */
    var settingsSyncEnabled: Boolean
        get() = ::prefs.isInitialized && prefs.getBoolean(KEY_SYNC_SETTINGS, true)
        set(value) {
            prefs.edit().putBoolean(KEY_SYNC_SETTINGS, value).apply()
            lastSent.clear(); lastSeenAt.clear()
            if (value && isSignedIn) scope.launch { pullSettings(); pushSettings() }
        }

    fun init(context: Context) {
        appContext = context.applicationContext
        prefs = appContext.getSharedPreferences("appblocker_cloud", Context.MODE_PRIVATE)
        deviceId = prefs.getString("device_id", null)
        client = createSupabaseClient(URL, ANON) {
            install(Auth)
            install(Postgrest)
            install(Realtime)
        }
        appContext.getSharedPreferences("app_blocker_prefs", Context.MODE_PRIVATE)
            .registerOnSharedPreferenceChangeListener(settingsListener)
        scope.launch { if (isSignedIn) onSignedIn() }
    }

    val isSignedIn: Boolean get() = ::client.isInitialized && client.auth.currentUserOrNull() != null
    val email: String? get() = client.auth.currentUserOrNull()?.email
    private val uid: String? get() = client.auth.currentUserOrNull()?.id
    fun thisDeviceId(): String? = deviceId

    suspend fun signIn(email: String, password: String): Result<Unit> = runCatching {
        client.auth.signInWith(Email) { this.email = email; this.password = password }
        onSignedIn()
    }

    suspend fun signUp(email: String, password: String): Result<Unit> = runCatching {
        client.auth.signUpWith(Email) { this.email = email; this.password = password }
        if (isSignedIn) onSignedIn()
    }

    suspend fun signOut(): Result<Unit> = runCatching { client.auth.signOut(); lastSent.clear(); lastSeenAt.clear() }

    private suspend fun onSignedIn() {
        registerDevice()
        pullConfig()
        // No blind push of the lists here: a brand-new (empty) phone would
        // overwrite the account copy. Settings sync pulls first, combines on
        // the first sync, and only then pushes.
        if (settingsSyncEnabled) { pullSettings(); pushSettings() }
        subscribe()
    }

    private suspend fun registerDevice() {
        val user = uid ?: return
        // Unique per phone: model + a short id from this install's ANDROID_ID.
        // Before, two phones of the SAME model shared one device row, so each
        // treated the other's changes as its own echo and nothing synced.
        val shortId = runCatching {
            android.provider.Settings.Secure.getString(appContext.contentResolver, android.provider.Settings.Secure.ANDROID_ID)
        }.getOrNull()?.takeLast(4)?.uppercase() ?: ""
        val name = (Build.MODEL ?: "Android phone") + if (shortId.isNotEmpty()) " · $shortId" else ""
        if (prefs.getString("device_name_v2", null) != name) {
            // Registered under the old shared name (or never): get our own row.
            deviceId = null
            prefs.edit().remove("device_id").putString("device_name_v2", name).apply()
            lastSent.clear(); lastSeenAt.clear()
        }
        if (deviceId != null) {
            runCatching {
                client.from("devices").update(buildJsonObject { put("last_seen", nowIso()) }) {
                    filter { eq("id", deviceId!!) }
                }
            }
            return
        }
        // No saved id. Reuse an existing row for this same phone instead of
        // inserting a duplicate on every launch (which piled up many rows).
        val existing = runCatching {
            client.from("devices").select {
                filter { eq("user_id", user); eq("name", name); eq("platform", "android") }
            }.decodeList<DeviceRow>().firstOrNull()
        }.getOrNull()
        if (existing != null) {
            deviceId = existing.id
            prefs.edit().putString("device_id", deviceId).apply()
            runCatching {
                client.from("devices").update(buildJsonObject { put("last_seen", nowIso()) }) {
                    filter { eq("id", deviceId!!) }
                }
            }
            return
        }
        val inserted = runCatching {
            client.from("devices").insert(buildJsonObject {
                put("user_id", user); put("name", name); put("platform", "android")
            }) { select() }.decodeSingleOrNull<DeviceRow>()
        }.getOrNull()
        if (inserted?.id != null) {
            deviceId = inserted.id
            prefs.edit().putString("device_id", deviceId).apply()
        }
    }

    // ---- Config (block lists) ----

    private suspend fun pullConfig() {
        val user = uid ?: return
        val row = runCatching {
            client.from("configs").select { filter { eq("user_id", user) } }.decodeSingleOrNull<ConfigRow>()
        }.getOrNull() ?: return
        applyRemote(row)
    }

    /** Push the local block lists to the cloud. Called on every local edit. */
    fun pushLists() {
        if (!isSignedIn || applyingRemote) return
        val listsRaw = BlockListStore.rawJson(appContext)
        scope.launch {
            runCatching {
                val listsElement = json.parseToJsonElement(listsRaw)
                client.from("configs").upsert(buildJsonObject {
                    put("user_id", uid!!)
                    put("data", buildJsonObject {
                        put("lists", listsElement)
                        put("source", "android")
                    })
                    put("updated_at", nowIso())
                    deviceId?.let { put("updated_by", it) }
                })
            }
        }
    }

    private fun applyRemote(row: ConfigRow) {
        if (newListsSeen && settingsSyncEnabled) return   // the per-platform slot is used instead
        if (row.updated_by != null && row.updated_by == deviceId) return  // our own write echoed back
        val data = row.data as? JsonObject ?: return
        // Only sync between devices running THIS app (ignore other-shaped configs).
        if ((data["source"] as? JsonPrimitive)?.content != "android") return
        val lists = data["lists"] as? JsonArray ?: return
        if (StrictModeStore.isActive(appContext)) {
            // Locked: still take changes that only ADD blocking (a new list, more
            // apps/sites), never ones that weaken. If we kept anything stricter
            // than the cloud copy, the save below pushes it back up.
            val remote = runCatching {
                val arr = org.json.JSONArray(lists.toString())
                (0 until arr.length()).map { com.example.appblocker.BlockList.fromJson(arr.getJSONObject(it)) }
            }.getOrNull() ?: return
            val local = BlockListStore.getAll(appContext)
            val merged = com.example.appblocker.BlockListRules.mergeStricter(local, remote)
            if (merged != local) BlockListStore.saveMerged(appContext, merged)
            return
        }
        applyingRemote = true
        runCatching { BlockListStore.applyRemoteJson(appContext, lists.toString()) }
        applyingRemote = false
    }

    private fun subscribe() {
        val user = uid ?: return
        // Remote commands (strict_on / lock_all) from other devices.
        scope.launch {
            val ch = client.channel("cmd-$user")
            val flow = ch.postgresChangeFlow<PostgresAction.Insert>(schema = "public") {
                table = "commands"; filter("user_id", FilterOperator.EQ, user)
            }
            ch.subscribe()
            flow.collect { action ->
                val c = runCatching { json.decodeFromString<CommandRow>(action.record.toString()) }.getOrNull()
                    ?: return@collect
                if (c.target_device != null && c.target_device != deviceId) return@collect
                when (c.type) {
                    "strict_on" -> StrictModeStore.setActive(appContext, true)
                    "lock_all" -> { BlockListStore.enableAll(appContext); StrictModeStore.setActive(appContext, true) }
                }
                com.example.appblocker.DeviceOwner.sync(appContext)
                runCatching {
                    client.from("commands").update(buildJsonObject { put("consumed", true) }) {
                        filter { eq("id", c.id) }
                    }
                }
            }
        }
        // Remote settings / Strict Mode changes from another device (phone or PC).
        scope.launch {
            val ch = client.channel("set-$user")
            val flow = ch.postgresChangeFlow<PostgresAction>(schema = "public") {
                table = "synced_settings"; filter("user_id", FilterOperator.EQ, user)
            }
            ch.subscribe()
            flow.collect { action ->
                val record = when (action) {
                    is PostgresAction.Insert -> action.record
                    is PostgresAction.Update -> action.record
                    else -> null
                } ?: return@collect
                (record["data"] as? JsonObject)?.let { applySettings(it) }
            }
        }
        // Remote config changes (block lists edited on another device).
        scope.launch {
            val ch = client.channel("cfg-$user")
            val flow = ch.postgresChangeFlow<PostgresAction>(schema = "public") {
                table = "configs"; filter("user_id", FilterOperator.EQ, user)
            }
            ch.subscribe()
            flow.collect { action ->
                val record = when (action) {
                    is PostgresAction.Insert -> action.record
                    is PostgresAction.Update -> action.record
                    else -> null
                } ?: return@collect
                runCatching { json.decodeFromString<ConfigRow>(record.toString()) }.getOrNull()?.let { applyRemote(it) }
            }
        }
    }

    // ---- Settings + Strict Mode ----

    private fun scheduleSettingsPush() {
        if (!isSignedIn || !settingsSyncEnabled) return
        settingsPushJob?.cancel()
        settingsPushJob = scope.launch { delay(1500); pushSettings() }  // debounce bursts of pref writes
    }

    /** Push every section that changed since we last sent/applied it. */
    private suspend fun pushSettings(pushBack: Set<String> = emptySet()) {
        if (!isSignedIn || !settingsSyncEnabled) return
        val now = System.currentTimeMillis()
        val sent = mutableMapOf<String, JsonObject>()
        val patch = buildJsonObject {
            for (sec in SettingsSync.SECTIONS) {
                val snap = SettingsSync.snapshot(appContext, sec)
                if (lastSent[sec] == snap && sec !in pushBack) continue
                // Never upload EMPTY lists from a phone that has never synced
                // them: that would wipe the account copy for every device.
                if (sec == SettingsSync.ANDROID_LISTS && !syncedOnce(sec) &&
                    ((snap["lists"] as? kotlinx.serialization.json.JsonArray)?.isEmpty() != false)) continue
                sent[sec] = snap
                put(sec, JsonObject(snap + mapOf(
                    "_at" to JsonPrimitive(now),
                    "_by" to JsonPrimitive(deviceId ?: ""),
                    "_pushback" to JsonPrimitive(sec in pushBack)
                )))
            }
        }
        if (patch.isEmpty()) return
        runCatching {
            client.postgrest.rpc("merge_synced_settings", buildJsonObject {
                put("patch", patch)
                put("device", deviceId)
            })
        }.onSuccess {
            lastSent.putAll(sent)
            sent.keys.forEach { lastSeenAt[it] = now }
            markSynced(sent.keys)
        }
    }

    private val pendingSections = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    private var pendingRetryJob: kotlinx.coroutines.Job? = null

    private fun schedulePendingRetry() {
        if (pendingRetryJob?.isActive == true) return
        pendingRetryJob = scope.launch {
            while (pendingSections.isNotEmpty() && isSignedIn) {
                delay(60_000)
                runCatching { pullSettings() }
            }
        }
    }

    private suspend fun pullSettings() {
        val user = uid ?: return
        val row = runCatching {
            client.from("synced_settings").select { filter { eq("user_id", user) } }.decodeSingleOrNull<SettingsRow>()
        }.getOrNull() ?: return
        (row.data as? JsonObject)?.let { applySettings(it) }
    }

    private suspend fun applySettings(data: JsonObject) {
        if (!settingsSyncEnabled) return
        val pushBack = mutableSetOf<String>()
        var changed = false
        synchronized(this) {
            for (sec in SettingsSync.SECTIONS) {
                val r = data[sec] as? JsonObject ?: continue
                val content = SettingsSync.strip(r)
                val at = (r["_at"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull() ?: 0L
                if (at != 0L && at <= (lastSeenAt[sec] ?: 0L) && sec !in pendingSections) continue   // already handled
                val prevSeen = lastSeenAt[sec] ?: 0L
                lastSeenAt[sec] = at
                if ((r["_by"] as? JsonPrimitive)?.contentOrNull == deviceId) {
                    lastSent.putIfAbsent(sec, content)   // our own write echoed back
                    continue
                }
                if (sec == SettingsSync.ANDROID_LISTS) prefs.edit().putBoolean("new_lists_seen", true).apply()
                val first = !syncedOnce(sec)
                val outcome = runCatching { SettingsSync.apply(appContext, sec, content, first) }
                    .getOrDefault(SettingsSync.Outcome.UNCHANGED)
                // Locked and can't take a looser setting yet: keep ours (we stay
                // locked) but don't push it back over everyone else - a device
                // that was off for weeks mustn't undo changes made meanwhile.
                // Retried every minute until this device's own lock allows it.
                if (outcome == SettingsSync.Outcome.REFUSED) {
                    pendingSections += sec
                    lastSeenAt[sec] = prevSeen
                } else {
                    pendingSections -= sec
                    lastSent[sec] = SettingsSync.snapshot(appContext, sec)
                }
                if (outcome == SettingsSync.Outcome.APPLIED) changed = true
                markSynced(listOf(sec))
            }
        }
        if (changed) runCatching { onRemoteSettingsApplied?.invoke() }
        if (pushBack.isNotEmpty()) pushSettings(pushBack)
        if (pendingSections.isNotEmpty()) schedulePendingRetry()
    }

    /** "Send this phone's blocks & Strict Mode to my account": push every
     *  section now, as the newest version (other devices then take it, apart
     *  from anything that would weaken one that's locked). */
    suspend fun sendEverythingNow(): Boolean {
        if (!isSignedIn) return false
        if (!settingsSyncEnabled) settingsSyncEnabled = true
        lastSent.clear()
        pushSettings(SettingsSync.SECTIONS.toSet())
        return true
    }

    /** "Get blocks & Strict Mode from my account": re-read everything from the
     *  account and apply it (a locked phone still only takes stricter changes). */
    suspend fun getEverythingNow(): Boolean {
        if (!isSignedIn) return false
        if (!settingsSyncEnabled) settingsSyncEnabled = true
        lastSeenAt.clear()
        pullSettings()
        return true
    }

    suspend fun listDevices(): List<DeviceRow> = runCatching {
        val user = uid ?: return@runCatching emptyList<DeviceRow>()
        client.from("devices").select { filter { eq("user_id", user) } }.decodeList<DeviceRow>()
    }.getOrDefault(emptyList())

    suspend fun sendCommand(type: String, target: String?): Result<Unit> = runCatching {
        val user = uid ?: return@runCatching
        client.from("commands").insert(buildJsonObject {
            put("user_id", user); target?.let { put("target_device", it) }; put("type", type)
        })
    }

    private fun nowIso(): String = java.time.OffsetDateTime.now(java.time.ZoneOffset.UTC).toString()
}
