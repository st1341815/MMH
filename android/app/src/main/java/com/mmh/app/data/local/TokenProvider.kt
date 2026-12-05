package com.mmh.app.data.local

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKeys
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import java.util.UUID

/**
 * Encrypted storage for server connection and login state.
 *
 * 存储方式：
 * - host: 服务器主机名/IP（如 192.168.1.100）
 * - port: 端口号（如 3000），空字符串表示使用默认端口
 * - protocol: "http:" 或 "https:"
 * - 完整 URL 由 getServerUrl() 动态拼接，不再让用户手输冒号
 */
@Singleton
class TokenProvider @Inject constructor(
    @ApplicationContext context: Context
) {
    @Serializable
    data class SavedServerProfile(
        val id: String,
        val protocol: String = "http:",
        val host: String = "",
        val port: String = "",
        // Root-hosted deployments leave this empty. Only the fnOS unified
        // gateway serves MMH under a declared prefix (/app/mmh), and the app
        // must keep that path as part of the connection instead of dropping it
        // — see AuthInterceptor, which joins it exactly once per request.
        val path: String = "",
        val username: String = "",
        val householdId: String = "",
        val householdName: String = "",
        // ── Multi-route (LAN-first) support ──
        // Several entries can describe the SAME server reached by different
        // addresses: one LAN endpoint (http://192.168.x.x:7777) and one WAN
        // endpoint (https://example.com). They share a groupKey, and because
        // MMH's session is a stateless signed cookie (no host, no domain, no
        // CookieJar on the client side), one login covers both routes — which
        // is why switching inside a group must never drop the session.
        //
        // An empty groupKey means "standalone server": every standalone entry
        // stays isolated from the others, exactly like before this change.
        val groupKey: String = "",
        // "lan" | "wan" | "manual". Only "lan" entries are probed first; the
        // router falls back to "wan" and never touches "manual" ones.
        val role: String = "manual",
        val priority: Int = 0
    ) {
        val serverUrl: String
            get() = if (host.isBlank()) {
                ""
            } else {
                val authority = if (port.isNotBlank()) "${protocol}//${host}:${port}" else "${protocol}//${host}"
                val suffix = if (path.isNotBlank()) "/${path.trim('/')}" else ""
                "$authority$suffix"
            }
    }

    private val masterKeyAlias = MasterKeys.getOrCreate(MasterKeys.AES256_GCM_SPEC)
    private val json = Json { ignoreUnknownKeys = true }

    private val prefs: SharedPreferences = EncryptedSharedPreferences.create(
        PREFS_NAME,
        masterKeyAlias,
        context,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
    )

    var isConnectedState by mutableStateOf(
        getServerUrl().isNotBlank() && isAuthenticated()
    )
        private set

    var colorSchemeState by mutableStateOf(getColorScheme())
        private set

    var savedServersState by mutableStateOf(getSavedServers())
        private set

    // ── Server connection parts (split for Chinese keyboard friendliness) ──

    /** e.g. "192.168.1.100" or "myserver.local" */
    fun getHost(): String = prefs.getString(KEY_HOST, "") ?: ""

    fun setHost(host: String) {
        prefs.edit().putString(KEY_HOST, host).apply()
        isConnectedState = getServerUrl().isNotBlank() && isAuthenticated()
        syncCurrentServerProfile()
    }

    /** e.g. "3000". Empty string = use default (no port in URL) */
    fun getPort(): String = prefs.getString(KEY_PORT, "") ?: ""

    fun setPort(port: String) {
        prefs.edit().putString(KEY_PORT, port).apply()
        isConnectedState = getServerUrl().isNotBlank() && isAuthenticated()
        syncCurrentServerProfile()
    }

    /** e.g. "app/mmh". Empty string = the server hosts MMH at its origin root. */
    fun getPath(): String = prefs.getString(KEY_PATH, "") ?: ""

    fun setPath(path: String) {
        prefs.edit().putString(KEY_PATH, normalizeServerPath(path)).apply()
        isConnectedState = getServerUrl().isNotBlank() && isAuthenticated()
        syncCurrentServerProfile()
    }

    /**
     * Normalize a user-entered sub-path to "segment/segment" (no leading or
     * trailing slash) so it can be joined with exactly one "/" downstream and
     * can never produce a doubled prefix such as /app/mmh/app/mmh.
     */
    private fun normalizeServerPath(raw: String): String {
        val trimmed = raw.trim().trim('/').trim()
        return trimmed.split('/').filter { it.isNotBlank() }.joinToString("/")
    }

    /** "http:" or "https:" */
    fun getProtocol(): String = prefs.getString(KEY_PROTOCOL, "http:") ?: "http:"

    fun setProtocol(protocol: String) {
        prefs.edit().putString(KEY_PROTOCOL, protocol).apply()
        syncCurrentServerProfile()
    }

    // ── Composite server URL ──

    /** Full server URL, assembled from parts, e.g. "http://192.168.1.100:3000/app/mmh" */
    fun getServerUrl(): String {
        val host = getHost()
        if (host.isBlank()) return getLegacyServerUrl()
        val protocol = getProtocol()
        val port = getPort()
        val authority = if (port.isNotBlank()) "${protocol}//${host}:${port}" else "${protocol}//${host}"
        val path = getPath()
        val suffix = if (path.isNotBlank()) "/${path.trim('/')}" else ""
        return "$authority$suffix"
    }

    /** Legacy: fallback to old KEY_SERVER_URL for backward compatibility */
    private fun getLegacyServerUrl(): String {
        val legacy = prefs.getString(KEY_SERVER_URL, "") ?: ""
        if (legacy.isNotBlank()) {
            // Migrate: parse and save as parts, clear legacy
            try {
                val u = java.net.URI(legacy)
                prefs.edit()
                    .putString(KEY_PROTOCOL, u.scheme + ":")
                    .putString(KEY_HOST, u.host ?: "")
                    .putString(KEY_PORT, if (u.port > 0) u.port.toString() else "")
                    .putString(KEY_PATH, normalizeServerPath(u.path ?: ""))
                    .remove(KEY_SERVER_URL)
                    .apply()
                return legacy.trimEnd('/')
            } catch (_: Exception) {
                // Use as-is if parsing fails
            }
        }
        return ""
    }

    fun setServerUrl(url: String) {
        // Decompose and save as parts
        try {
            val u = java.net.URI(url)
            // Editing the address by hand invalidates whatever session belonged
            // to this route group: the new host may be an entirely different
            // server, so its cookie must not be replayed there.
            val group = currentGroupKey()
            prefs.edit()
                .putString(KEY_PROTOCOL, u.scheme + ":")
                .putString(KEY_HOST, u.host ?: "")
                .putString(KEY_PORT, if (u.port > 0) u.port.toString() else "")
                .putString(KEY_PATH, normalizeServerPath(u.path ?: ""))
                .putString(KEY_USERNAME, "")  // Clear username on server change
                .putBoolean(authKey(group), false)
                .putBoolean(KEY_AUTHENTICATED, false)
                .putString(cookieKey(group), "")
                .apply()
        } catch (_: Exception) {
            // If URL parsing fails, store as legacy
            prefs.edit().putString(KEY_SERVER_URL, url).apply()
        }
        isConnectedState = url.isNotBlank() && isAuthenticated()
        syncCurrentServerProfile()
    }

    // ── Login State ──

    fun getUsername(): String = prefs.getString(KEY_USERNAME, "") ?: ""

    fun setUsername(username: String) {
        prefs.edit().putString(KEY_USERNAME, username).apply()
        syncCurrentServerProfile()
    }

    fun setAuthenticated(authenticated: Boolean) {
        val groupKey = currentGroupKey()
        prefs.edit()
            .putBoolean(authKey(groupKey), authenticated)
            // Mirror into the legacy key so older code paths and migrations
            // keep seeing a sane value; reads go through the group key first.
            .putBoolean(KEY_AUTHENTICATED, authenticated)
            .apply()
        isConnectedState = getServerUrl().isNotBlank() && authenticated
    }

    /** True when the current route group has a live session. */
    fun isAuthenticated(): Boolean = isAuthenticatedFor(currentGroupKey())

    fun isAuthenticatedFor(groupKey: String): Boolean {
        if (prefs.contains(authKey(groupKey))) return prefs.getBoolean(authKey(groupKey), false)
        // No group-scoped record yet (fresh install / pre-upgrade data): fall
        // back to the legacy single flag, but only for the standalone group.
        return groupKey.isBlank() && prefs.getBoolean(KEY_AUTHENTICATED, false)
    }

    /**
     * Session cookie for the ACTIVE route group.
     *
     * Scoped per group on purpose: a standalone server keeps the legacy single
     * slot (so existing installs carry over untouched), while members of a
     * shared group read one slot together — that shared slot is what makes a
     * LAN↔WAN switch stay logged in.
     */
    fun getSessionCookie(): String = getSessionCookieFor(currentGroupKey())

    fun getSessionCookieFor(groupKey: String): String {
        val scoped = prefs.getString(cookieKey(groupKey), "") ?: ""
        if (scoped.isNotBlank()) return scoped
        return if (groupKey.isBlank()) prefs.getString(KEY_SESSION_COOKIE, "") ?: "" else ""
    }

    fun setSessionCookie(cookie: String) {
        prefs.edit().putString(cookieKey(currentGroupKey()), cookie).apply()
    }

    // ── Household ──

    fun getHouseholdId(): String = prefs.getString(KEY_HOUSEHOLD_ID, "") ?: ""

    fun setHouseholdId(id: String) {
        prefs.edit().putString(KEY_HOUSEHOLD_ID, id).apply()
        syncCurrentServerProfile()
    }

    fun getHouseholdName(): String = prefs.getString(KEY_HOUSEHOLD_NAME, "") ?: ""

    fun setHouseholdName(name: String) {
        prefs.edit().putString(KEY_HOUSEHOLD_NAME, name).apply()
        syncCurrentServerProfile()
    }

    fun getActiveServerId(): String = prefs.getString(KEY_ACTIVE_SERVER_ID, "") ?: ""

    fun getSavedServers(): List<SavedServerProfile> {
        val raw = prefs.getString(KEY_SERVER_PROFILES, "") ?: ""
        if (raw.isBlank()) return emptyList()
        return try {
            json.decodeFromString<List<SavedServerProfile>>(raw)
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun addServer(protocol: String = "http:", host: String = "", port: String = "", path: String = ""): String {
        val id = UUID.randomUUID().toString()
        val list = getSavedServers().toMutableList()
        list.add(
            SavedServerProfile(
                id = id,
                protocol = protocol,
                host = host,
                port = port,
                path = path
            )
        )
        saveServerProfiles(list, activeId = id)
        applyServerProfile(list.last())
        return id
    }

    fun updateServerProfile(id: String, protocol: String, host: String, port: String, path: String = "") {
        val updated = getSavedServers().map {
            if (it.id == id) {
                it.copy(
                    protocol = protocol,
                    host = host.trim(),
                    port = port.trim(),
                    path = normalizeServerPath(path)
                )
            } else it
        }
        saveServerProfiles(updated, activeId = id)
        updated.firstOrNull { it.id == id }?.let { applyServerProfile(it, keepAuthState = false) }
    }

    fun deleteServerProfile(id: String) {
        val removed = getProfile(id)
        val remaining = getSavedServers().filterNot { it.id == id }
        val nextActiveId = when {
            remaining.isEmpty() -> ""
            getActiveServerId() == id -> remaining.first().id
            else -> getActiveServerId()
        }
        saveServerProfiles(remaining, activeId = nextActiveId)
        if (remaining.isEmpty()) {
            prefs.edit()
                .putString(KEY_PROTOCOL, "http:")
                .putString(KEY_HOST, "")
                .putString(KEY_PORT, "")
                .putString(KEY_PATH, "")
                .putString(KEY_USERNAME, "")
                .putString(KEY_HOUSEHOLD_ID, "")
                .putString(KEY_HOUSEHOLD_NAME, "")
                .putBoolean(KEY_AUTHENTICATED, false)
                .putString(KEY_SESSION_COOKIE, "")
                .apply()
            isConnectedState = false
        } else {
            remaining.firstOrNull { it.id == nextActiveId }?.let { applyServerProfile(it, keepAuthState = false) }
        }

        if (removed != null && removed.groupKey.isNotBlank() &&
            remaining.none { it.groupKey == removed.groupKey }
        ) {
            // Last route of the group is gone — drop its scoped credentials so
            // a group created later cannot inherit them by accident.
            prefs.edit()
                .remove(cookieKey(removed.groupKey))
                .remove(authKey(removed.groupKey))
                .apply()
        }
    }

    fun selectServerProfile(id: String) {
        getSavedServers().firstOrNull { it.id == id }?.let {
            saveServerProfiles(getSavedServers(), activeId = id)
            applyServerProfile(it, keepAuthState = false)
        }
    }

    // ── App Preferences ──

    fun getColorScheme(): String = prefs.getString(KEY_COLOR_SCHEME, "red_up_green_down")
        ?: "red_up_green_down"

    fun setColorScheme(colorScheme: String) {
        val normalized = when (colorScheme) {
            "green_up_red_down" -> "green_up_red_down"
            else -> "red_up_green_down"
        }
        prefs.edit().putString(KEY_COLOR_SCHEME, normalized).apply()
        colorSchemeState = normalized
    }

    // ── Connection Status ──

    val isConnected: Boolean
        get() = getServerUrl().isNotBlank() && isAuthenticated()

    /** Get the base URL (with trailing slash) for Retrofit */
    fun getBaseUrl(): String {
        val url = getServerUrl().trimEnd('/')
        return if (url.isNotBlank()) "$url/" else ""
    }

    /** Clear all stored credentials (logout) */
    fun clear() {
        prefs.edit().clear().apply()
        isConnectedState = false
        colorSchemeState = getColorScheme()
        savedServersState = emptyList()
    }

    /** Logout current account but keep server config and app-side preferences. */
    fun logout() {
        val protocol = getProtocol()
        val host = getHost()
        val port = getPort()
        val path = getPath()
        val username = getUsername()
        val colorScheme = getColorScheme()

        prefs.edit().clear().apply()
        prefs.edit()
            .putString(KEY_PROTOCOL, protocol)
            .putString(KEY_HOST, host)
            .putString(KEY_PORT, port)
            .putString(KEY_PATH, path)
            .putString(KEY_USERNAME, username)
            .putString(KEY_COLOR_SCHEME, colorScheme)
            .putBoolean(KEY_AUTHENTICATED, false)
            .putString(KEY_SESSION_COOKIE, "")
            .putString(KEY_HOUSEHOLD_ID, "")
            .putString(KEY_HOUSEHOLD_NAME, "")
            .apply()
        isConnectedState = false
        colorSchemeState = colorScheme
        syncCurrentServerProfile()
    }

    private fun syncCurrentServerProfile() {
        val host = getHost().trim()
        val port = getPort().trim()
        val path = getPath().trim()
        val protocol = getProtocol()
        val username = getUsername()
        val householdId = getHouseholdId()
        val householdName = getHouseholdName()

        val currentId = getActiveServerId()
        val list = getSavedServers().toMutableList()

        if (host.isBlank()) {
            savedServersState = list
            return
        }

        val targetId = when {
            currentId.isNotBlank() -> currentId
            else -> UUID.randomUUID().toString()
        }

        // Route metadata (group/role/priority) is owned by the route editor,
        // not by the connection fields, so carry it over instead of resetting.
        val previous = list.firstOrNull { it.id == targetId }

        val updatedProfile = SavedServerProfile(
            id = targetId,
            protocol = protocol,
            host = host,
            port = port,
            path = path,
            username = username,
            householdId = householdId,
            householdName = householdName,
            groupKey = previous?.groupKey.orEmpty(),
            role = previous?.role ?: ROLE_MANUAL,
            priority = previous?.priority ?: 0
        )

        val index = list.indexOfFirst { it.id == targetId }
        if (index >= 0) list[index] = updatedProfile else list.add(updatedProfile)
        saveServerProfiles(list, activeId = targetId)
    }

    private fun saveServerProfiles(profiles: List<SavedServerProfile>, activeId: String = getActiveServerId()) {
        prefs.edit()
            .putString(KEY_SERVER_PROFILES, json.encodeToString(profiles))
            .putString(KEY_ACTIVE_SERVER_ID, activeId)
            .apply()
        savedServersState = profiles
    }

    private fun applyServerProfile(profile: SavedServerProfile, keepAuthState: Boolean = false) {
        val targetGroup = profile.groupKey
        // Switching between two addresses of the SAME server keeps the session
        // (one stateless cookie covers both). Switching to a different server —
        // including another standalone entry — must not leak a cookie across.
        val sameGroup = keepAuthState &&
            targetGroup.isNotBlank() &&
            targetGroup == currentGroupKey()

        prefs.edit()
            .putString(KEY_ACTIVE_SERVER_ID, profile.id)
            .putString(KEY_PROTOCOL, profile.protocol)
            .putString(KEY_HOST, profile.host)
            .putString(KEY_PORT, profile.port)
            .putString(KEY_PATH, normalizeServerPath(profile.path))
            .putString(KEY_USERNAME, profile.username)
            .putString(KEY_HOUSEHOLD_ID, profile.householdId)
            .putString(KEY_HOUSEHOLD_NAME, profile.householdName)
            .apply()

        if (!sameGroup) {
            // Cross-server switch: forget this server's credentials. A group
            // that was logged in earlier keeps its own slot untouched, so
            // coming back to it does not force a re-login.
            prefs.edit()
                .putBoolean(authKey(targetGroup), false)
                .putString(cookieKey(targetGroup), "")
                .putBoolean(KEY_AUTHENTICATED, false)
                .apply()
        }

        isConnectedState = getServerUrl().isNotBlank() && isAuthenticatedFor(targetGroup)
    }

    // ── Route groups: one server, several addresses ──

    /** groupKey of the route currently in use. Empty = standalone server. */
    fun currentGroupKey(): String {
        val activeId = getActiveServerId()
        return getSavedServers().firstOrNull { it.id == activeId }?.groupKey.orEmpty()
    }

    private fun cookieKey(groupKey: String): String =
        if (groupKey.isBlank()) KEY_SESSION_COOKIE else "$KEY_SESSION_COOKIE$GROUP_SEP$groupKey"

    private fun authKey(groupKey: String): String =
        if (groupKey.isBlank()) KEY_AUTH_SOLO else "$KEY_AUTHENTICATED$GROUP_SEP$groupKey"

    fun getProfile(id: String): SavedServerProfile? =
        getSavedServers().firstOrNull { it.id == id }

    fun getActiveProfile(): SavedServerProfile? = getProfile(getActiveServerId())

    fun getGroupProfiles(groupKey: String): List<SavedServerProfile> =
        if (groupKey.isBlank()) {
            emptyList()
        } else {
            getSavedServers()
                .filter { it.groupKey == groupKey }
                .sortedWith(compareBy({ routeOrder(it.role) }, { it.priority }))
        }

    fun newGroupKey(): String = UUID.randomUUID().toString()

    /**
     * Declare that [id] belongs to [groupKey] as a [role] route. Passing a blank
     * groupKey detaches it again (back to a standalone server).
     *
     * When a standalone entry joins a group for the first time its session is
     * copied into the group slot: the user already logged in on this machine,
     * and declaring "these two addresses are the same server" must not throw
     * that session away.
     */
    fun setRouteGroup(id: String, groupKey: String, role: String = ROLE_MANUAL) {
        val previous = getProfile(id) ?: return
        val normalizedGroup = groupKey.trim()
        val list = getSavedServers().map {
            if (it.id == id) it.copy(groupKey = normalizedGroup, role = role) else it
        }
        saveServerProfiles(list, activeId = getActiveServerId())

        if (previous.groupKey.isBlank() && normalizedGroup.isNotBlank()) {
            val standaloneCookie = getSessionCookieFor("")
            if (standaloneCookie.isNotBlank() && getSessionCookieFor(normalizedGroup).isBlank()) {
                prefs.edit()
                    .putString(cookieKey(normalizedGroup), standaloneCookie)
                    .putBoolean(authKey(normalizedGroup), isAuthenticatedFor(""))
                    .apply()
            }
        }
        if (id == getActiveServerId()) {
            isConnectedState = getServerUrl().isNotBlank() && isAuthenticatedFor(normalizedGroup)
        }
    }

    fun setRouteRole(id: String, role: String) {
        val list = getSavedServers().map {
            if (it.id == id) it.copy(role = role) else it
        }
        saveServerProfiles(list, activeId = getActiveServerId())
    }

    /**
     * Point the app at another address of the server WITHOUT touching
     * credentials. This is what the auto-router calls, and the reason a
     * LAN↔WAN switch never shows a login screen: MMH's session is a stateless
     * signed cookie that carries no host, so the same value is valid on both
     * endpoints of one server.
     */
    @Synchronized
    fun activateEndpoint(id: String): Boolean {
        val target = getProfile(id) ?: return false
        prefs.edit()
            .putString(KEY_ACTIVE_SERVER_ID, target.id)
            .putString(KEY_PROTOCOL, target.protocol)
            .putString(KEY_HOST, target.host)
            .putString(KEY_PORT, target.port)
            .putString(KEY_PATH, normalizeServerPath(target.path))
            .putString(KEY_USERNAME, target.username)
            .putString(KEY_HOUSEHOLD_ID, target.householdId)
            .putString(KEY_HOUSEHOLD_NAME, target.householdName)
            .apply()
        isConnectedState = getServerUrl().isNotBlank() && isAuthenticatedFor(target.groupKey)
        return isConnectedState
    }

    // ── Auto-route preferences ──

    fun isAutoRouteEnabled(): Boolean = prefs.getBoolean(KEY_AUTO_ROUTE, true)

    fun setAutoRouteEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_AUTO_ROUTE, enabled).apply()
    }

    /** Endpoint pinned by the user; empty = no lock, the router decides. */
    fun getManualRouteId(): String = prefs.getString(KEY_MANUAL_ROUTE_ID, "") ?: ""

    fun setManualRouteId(id: String) {
        prefs.edit().putString(KEY_MANUAL_ROUTE_ID, id.trim()).apply()
    }

    private fun routeOrder(role: String): Int = when (role) {
        ROLE_LAN -> 0
        ROLE_WAN -> 1
        else -> 2
    }

    companion object {
        private const val PREFS_NAME = "mmh_secure_prefs"
        // Legacy (kept for backward compatibility migration)
        private const val KEY_SERVER_URL = "server_url"
        // New split keys
        private const val KEY_PROTOCOL = "server_protocol"
        private const val KEY_HOST = "server_host"
        private const val KEY_PORT = "server_port"
        // Optional sub-path for gateway-hosted deployments (fnOS serves MMH
        // under /app/mmh). Empty for Docker / Synology / Windows, which serve
        // from the origin root.
        private const val KEY_PATH = "server_path"
        private const val KEY_ACTIVE_SERVER_ID = "active_server_id"
        private const val KEY_SERVER_PROFILES = "server_profiles"
        // Auth keys
        private const val KEY_USERNAME = "username"
        private const val KEY_AUTHENTICATED = "authenticated"
        private const val KEY_AUTH_SOLO = "auth_solo"
        private const val KEY_SESSION_COOKIE = "session_cookie"
        private const val KEY_HOUSEHOLD_ID = "household_id"
        private const val KEY_HOUSEHOLD_NAME = "household_name"
        private const val KEY_COLOR_SCHEME = "color_scheme"
        // Route grouping keys
        private const val KEY_AUTO_ROUTE = "auto_route_enabled"
        private const val KEY_MANUAL_ROUTE_ID = "manual_route_id"
        // Keeps group-scoped preference names from colliding with the legacy
        // single-slot keys above ("session_cookie_g_<uuid>").
        private const val GROUP_SEP = "_g_"

        const val ROLE_LAN = "lan"
        const val ROLE_WAN = "wan"
        const val ROLE_MANUAL = "manual"
    }
}
