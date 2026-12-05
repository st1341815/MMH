package com.mmh.app.ui.settings

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.mmh.app.data.local.TokenProvider
import com.mmh.app.data.remote.ConnectionRouter
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import javax.inject.Inject

/**
 * UI state for settings screen.
 */
data class SettingsUiState(
    val activeServerId: String = "",
    val serverUrl: String = "",
    val host: String = "",
    val port: String = "",
    val protocol: String = "http:",
    val isAuthenticated: Boolean = false,
    val username: String = "",
    val householdName: String = "",
    val householdId: String = "",
    val colorScheme: String = "red_up_green_down",
    val catalog: SettingsCatalog = fallbackSettingsCatalog(),
    val savedServers: List<TokenProvider.SavedServerProfile> = emptyList(),
    // LAN-first routing
    val autoRouteEnabled: Boolean = true,
    val manualRouteId: String = "",
    val routeLabel: String = "",
    val routeChecking: Boolean = false,
    val routeOffline: Boolean = false,
    val routeMessage: String? = null
)

@HiltViewModel
class SettingsViewModel @Inject constructor(
    @ApplicationContext private val context: Context,
    private val tokenProvider: TokenProvider,
    private val connectionRouter: ConnectionRouter
) : ViewModel() {

    private val _uiState = MutableStateFlow(SettingsUiState())
    val uiState: StateFlow<SettingsUiState> = _uiState.asStateFlow()

    init {
        refresh()
        viewModelScope.launch {
            connectionRouter.state.collect { route ->
                _uiState.value = _uiState.value.copy(
                    routeLabel = route.routeLabel,
                    routeChecking = route.checking,
                    routeOffline = route.offline,
                    routeMessage = route.message
                )
            }
        }
    }

    private val catalogJson = Json { ignoreUnknownKeys = true }

    private fun refresh() {
        _uiState.value = SettingsUiState(
            activeServerId = tokenProvider.getActiveServerId(),
            serverUrl = tokenProvider.getServerUrl(),
            host = tokenProvider.getHost(),
            port = tokenProvider.getPort(),
            protocol = tokenProvider.getProtocol(),
            isAuthenticated = tokenProvider.isConnected,
            username = tokenProvider.getUsername(),
            householdName = tokenProvider.getHouseholdName(),
            householdId = tokenProvider.getHouseholdId(),
            colorScheme = tokenProvider.getColorScheme(),
            catalog = loadCatalog(),
            savedServers = tokenProvider.getSavedServers(),
            autoRouteEnabled = tokenProvider.isAutoRouteEnabled(),
            manualRouteId = tokenProvider.getManualRouteId(),
            routeLabel = connectionRouter.state.value.routeLabel,
            routeChecking = connectionRouter.state.value.checking,
            routeOffline = connectionRouter.state.value.offline,
            routeMessage = connectionRouter.state.value.message
        )
    }

    private fun loadCatalog(): SettingsCatalog =
        runCatching {
            context.assets.open("catalog.json").bufferedReader().use { reader ->
                catalogJson.decodeFromString<SettingsCatalog>(reader.readText())
            }
        }.getOrElse { fallbackSettingsCatalog() }

    fun updateServer(serverId: String, protocol: String, host: String, port: String, path: String = "") {
        viewModelScope.launch {
            if (serverId.isNotBlank()) {
                tokenProvider.updateServerProfile(serverId, protocol, host, port, path)
            }
            refresh()
        }
    }

    fun addServer(): String {
        val id = tokenProvider.addServer()
        refresh()
        return id
    }

    fun deleteServer(id: String) {
        viewModelScope.launch {
            tokenProvider.deleteServerProfile(id)
            refresh()
        }
    }

    fun selectServer(id: String) {
        viewModelScope.launch {
            // Picking a saved address by hand is still a route switch, so it
            // goes through activateEndpoint: same group keeps the session, a
            // different server reads its own slot. Selecting also releases any
            // pin, otherwise the router would drag the user straight back.
            tokenProvider.activateEndpoint(id)
            tokenProvider.setManualRouteId("")
            refresh()
        }
    }

    fun disconnect() {
        viewModelScope.launch {
            tokenProvider.logout()
            refresh()
        }
    }

    fun updateColorScheme(colorScheme: String) {
        viewModelScope.launch {
            tokenProvider.setColorScheme(colorScheme)
            refresh()
        }
    }

    // ── LAN-first routing ──

    fun setAutoRouteEnabled(enabled: Boolean) {
        viewModelScope.launch {
            tokenProvider.setAutoRouteEnabled(enabled)
            if (enabled) connectionRouter.refresh()
            refresh()
        }
    }

    /**
     * Tag a saved address as the LAN or WAN route of its server.
     *
     * An address that is not in a group yet joins the only group that already
     * exists (the common one-server-two-addresses case) or starts a new one, so
     * "mark the LAN one, then mark the WAN one" is all the user has to do.
     */
    fun setRouteRole(serverId: String, role: String) {
        viewModelScope.launch {
            val server = tokenProvider.getProfile(serverId) ?: return@launch
            if (role == TokenProvider.ROLE_MANUAL) {
                tokenProvider.setRouteGroup(serverId, "", TokenProvider.ROLE_MANUAL)
            } else {
                val groupKey = if (server.groupKey.isNotBlank()) {
                    server.groupKey
                } else {
                    tokenProvider.getSavedServers()
                        .filter { it.id != serverId && it.groupKey.isNotBlank() }
                        .map { it.groupKey }
                        .distinct()
                        .singleOrNull()
                        ?: tokenProvider.newGroupKey()
                }
                tokenProvider.setRouteGroup(serverId, groupKey, role)
            }
            // Role changes change the decision: re-resolve right away.
            connectionRouter.refresh()
            refresh()
        }
    }

    /** Pin one route and stop auto-switching until the user releases it. */
    fun pinRoute(serverId: String) {
        viewModelScope.launch {
            tokenProvider.setManualRouteId(serverId)
            val pinned = tokenProvider.getProfile(serverId)
            if (pinned != null) {
                tokenProvider.activateEndpoint(pinned.id)
            }
            refresh()
        }
    }

    fun clearRoutePin() {
        viewModelScope.launch {
            tokenProvider.setManualRouteId("")
            connectionRouter.refresh()
            refresh()
        }
    }

    fun reprobeRoutes() {
        connectionRouter.refresh()
    }
}
