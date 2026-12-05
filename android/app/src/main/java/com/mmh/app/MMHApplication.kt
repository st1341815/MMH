package com.mmh.app

import android.app.Application
import com.mmh.app.data.remote.ConnectionRouter
import dagger.hilt.android.HiltAndroidApp
import javax.inject.Inject

/**
 * MMH Application class.
 * Entry point for Hilt dependency injection.
 */
@HiltAndroidApp
class MMHApplication : Application() {

    @Inject
    lateinit var connectionRouter: ConnectionRouter

    override fun onCreate() {
        super.onCreate()
        // Starts the LAN-first router: one resolve at launch, then one per
        // network change (WiFi up/down), so coming home switches back to LAN
        // and leaving home falls back to WAN without user action.
        connectionRouter.start()
    }
}
