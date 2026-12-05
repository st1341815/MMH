package com.mmh.app.data.remote

import com.mmh.app.data.local.TokenProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

/**
 * One reachability check against `/api/health`.
 *
 * Deliberately separate from [com.mmh.app.di.NetworkModule]'s client: that one
 * carries a 15s connect timeout and two interceptors, which would turn a
 * "fast fail" probe into a 15-second stall — exactly the wait the router is
 * trying to avoid.
 */
sealed class ProbeResult {
    data class Ok(val latencyMs: Long, val version: String?) : ProbeResult()
    data class Fail(val reason: String, val latencyMs: Long = -1L) : ProbeResult()

    val isOk: Boolean get() = this is Ok
}

@Singleton
class ServerProbe @Inject constructor() {

    private val client = OkHttpClient.Builder()
        .connectTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(READ_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .callTimeout(CALL_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        // Fast failure is the whole point: an unreachable LAN address usually
        // drops packets instead of refusing them, so the timeout IS the delay.
        .retryOnConnectionFailure(false)
        .build()

    private val okPattern = Regex("\"ok\"\\s*:\\s*true")
    private val versionPattern = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"")

    suspend fun probe(profile: TokenProvider.SavedServerProfile): ProbeResult =
        withContext(Dispatchers.IO) {
            val base = profile.serverUrl.trimEnd('/')
            if (base.isBlank()) return@withContext ProbeResult.Fail("地址为空")

            // Keep the sub-path: gateway deployments (fnOS) answer only under
            // /app/mmh, so "<host>/api/health" would 404 there.
            val request = Request.Builder()
                .url("$base/api/health")
                .get()
                .build()

            val startedAt = System.nanoTime()
            try {
                client.newCall(request).execute().use { response ->
                    val latencyMs = (System.nanoTime() - startedAt) / 1_000_000
                    val body = response.body?.string().orEmpty()
                    when {
                        !response.isSuccessful ->
                            ProbeResult.Fail("HTTP ${response.code}", latencyMs)
                        // Guards against a different device that happens to own
                        // the same private IP on someone else's network.
                        !okPattern.containsMatchIn(body) ->
                            ProbeResult.Fail("不是 MMH 实例", latencyMs)
                        latencyMs > SLOW_MS ->
                            ProbeResult.Fail("响应过慢 ${latencyMs}ms", latencyMs)
                        else ->
                            ProbeResult.Ok(
                                latencyMs,
                                versionPattern.find(body)?.groupValues?.getOrNull(1)
                            )
                    }
                }
            } catch (e: IOException) {
                ProbeResult.Fail(e.message ?: "不可达")
            } catch (e: IllegalArgumentException) {
                ProbeResult.Fail("地址无效")
            }
        }

    companion object {
        const val CONNECT_TIMEOUT_MS = 700L
        const val READ_TIMEOUT_MS = 1200L
        const val CALL_TIMEOUT_MS = 1500L

        /**
         * A reachable-but-crawling LAN endpoint is worse than the WAN route, so
         * "usable" is also a latency budget, not just a TCP success.
         */
        const val SLOW_MS = 1200L
    }
}
