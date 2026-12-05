package com.mmh.app.data.remote

import android.os.SystemClock
import com.mmh.app.data.local.TokenProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Picks which address of the current server to talk to, LAN first.
 *
 * Decision order (first match wins):
 *  1. auto-routing off        → leave the current route alone
 *  2. user pinned a route     → use exactly that one
 *  3. a LAN route answers     → LAN
 *  4. a WAN route answers     → WAN
 *  5. nothing answers         → report offline, keep the last good route so
 *                               the cached UI still opens
 *
 * Switching inside one server group never touches credentials (see
 * [TokenProvider.activateEndpoint]): MMH's session cookie is stateless and
 * carries no host, so one login covers both addresses.
 */
@Singleton
class ConnectionRouter @Inject constructor(
    private val tokenProvider: TokenProvider,
    private val serverProbe: ServerProbe,
    private val networkMonitor: NetworkMonitor
) {

    data class RouteState(
        val checking: Boolean = false,
        val routeId: String = "",
        val routeLabel: String = "",
        val routeUrl: String = "",
        val offline: Boolean = false,
        val message: String? = null
    )

    sealed class RouteEvent {
        data class Switched(val label: String, val url: String) : RouteEvent()
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mutex = Mutex()

    private val _state = MutableStateFlow(RouteState())
    val state: StateFlow<RouteState> = _state.asStateFlow()

    private val _events = MutableSharedFlow<RouteEvent>(extraBufferCapacity = 4)
    val events: SharedFlow<RouteEvent> = _events.asSharedFlow()

    private var startedJob: Job? = null
    private var lastProbeAt = 0L
    private var lanBlockedUntil = 0L

    /** Idempotent: safe to call from Application.onCreate(). */
    fun start() {
        if (startedJob != null) return
        startedJob = scope.launch {
            ensureRoute(REASON_START)
            networkMonitor.changes().collect { ensureRoute(REASON_NETWORK) }
        }
    }

    /** User-initiated re-check (settings page / toolbar action). */
    fun refresh() {
        scope.launch { ensureRoute(REASON_MANUAL) }
    }

    private suspend fun ensureRoute(reason: String) = mutex.withLock {
        val now = SystemClock.elapsedRealtime()

        // WiFi flaps fire several callbacks in a row; one decision per window.
        if (reason == REASON_NETWORK && now - lastProbeAt < NETWORK_DEBOUNCE_MS) return@withLock
        lastProbeAt = now

        // A network change invalidates any earlier "LAN is unreachable" verdict.
        if (reason == REASON_NETWORK) lanBlockedUntil = 0L

        if (!tokenProvider.isAutoRouteEnabled()) {
            publishActive("自动切换已关闭")
            return@withLock
        }

        val pinnedId = tokenProvider.getManualRouteId()
        if (pinnedId.isNotBlank()) {
            val pinned = tokenProvider.getProfile(pinnedId)
            if (pinned != null) {
                tokenProvider.activateEndpoint(pinned.id)
                publish(pinned, labelOf(pinned), message = "已锁定${labelOf(pinned)}", checking = false)
                return@withLock
            }
            // Pinned route was deleted — drop the lock and fall through.
            tokenProvider.setManualRouteId("")
        }

        val active = tokenProvider.getActiveProfile()
        if (active == null || tokenProvider.getServerUrl().isBlank()) {
            _state.value = RouteState(offline = true, message = "未配置服务器")
            return@withLock
        }

        val groupProfiles = if (active.groupKey.isNotBlank()) {
            tokenProvider.getGroupProfiles(active.groupKey)
        } else {
            listOf(active)
        }

        val lanRoutes = groupProfiles.filter { it.role == TokenProvider.ROLE_LAN }
        val wanRoutes = groupProfiles.filter { it.role == TokenProvider.ROLE_WAN }
        val manualRoutes = groupProfiles.filter {
            it.role != TokenProvider.ROLE_LAN && it.role != TokenProvider.ROLE_WAN
        }

        _state.value = _state.value.copy(checking = true, message = null)

        // 1) LAN first — unless we just proved it unreachable (backoff).
        if (lanRoutes.isNotEmpty() && now >= lanBlockedUntil) {
            for (route in lanRoutes) {
                if (serverProbe.probe(route).isOk) {
                    switchTo(route, LABEL_LAN)
                    return@withLock
                }
            }
            // Do not burn 1.5s on every launch while away from home.
            lanBlockedUntil = now + LAN_BLOCK_MS
        }

        // 2) WAN.
        for (route in wanRoutes) {
            if (serverProbe.probe(route).isOk) {
                switchTo(route, LABEL_WAN)
                return@withLock
            }
        }

        // 3) Standalone / manual entries: whatever is configured, in order.
        for (route in manualRoutes) {
            if (serverProbe.probe(route).isOk) {
                switchTo(route, labelOf(route))
                return@withLock
            }
        }

        // 4) Nothing answered. Keep the last route so cached data still opens.
        _state.value = RouteState(
            checking = false,
            routeId = active.id,
            routeLabel = labelOf(active),
            routeUrl = active.serverUrl,
            offline = true,
            message = "无法连接服务器，正在使用缓存"
        )
    }

    private fun switchTo(route: TokenProvider.SavedServerProfile, label: String) {
        val previousId = tokenProvider.getActiveServerId()
        tokenProvider.activateEndpoint(route.id)
        publish(route, label, message = null, checking = false)
        if (previousId.isBlank() || previousId != route.id) {
            _events.tryEmit(RouteEvent.Switched(label, route.serverUrl))
        }
    }

    private fun publish(
        route: TokenProvider.SavedServerProfile,
        label: String,
        message: String?,
        checking: Boolean
    ) {
        _state.value = RouteState(
            checking = checking,
            routeId = route.id,
            routeLabel = label,
            routeUrl = route.serverUrl,
            offline = false,
            message = message
        )
    }

    private fun publishActive(message: String?) {
        val active = tokenProvider.getActiveProfile()
        _state.value = RouteState(
            checking = false,
            routeId = active?.id.orEmpty(),
            routeLabel = active?.let(::labelOf).orEmpty(),
            routeUrl = active?.serverUrl.orEmpty(),
            offline = active == null,
            message = message
        )
    }

    private fun labelOf(route: TokenProvider.SavedServerProfile): String = when (route.role) {
        TokenProvider.ROLE_LAN -> LABEL_LAN
        TokenProvider.ROLE_WAN -> LABEL_WAN
        else -> LABEL_STANDALONE
    }

    companion object {
        private const val REASON_START = "start"
        private const val REASON_NETWORK = "network"
        private const val REASON_MANUAL = "manual"

        private const val NETWORK_DEBOUNCE_MS = 3_000L
        private const val LAN_BLOCK_MS = 60_000L

        const val LABEL_LAN = "内网"
        const val LABEL_WAN = "外网"
        const val LABEL_STANDALONE = "直连"
    }
}
