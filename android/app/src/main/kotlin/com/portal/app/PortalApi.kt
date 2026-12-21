package com.portal.app

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Portal answered, but with an error status. */
class HttpError(val code: Int) : RuntimeException("HTTP $code")

/** Blocking calls to Portal; use them off the main thread. */
object PortalApi {
    /** Tried in order: Tailscale, then the home network (the phone may be home with Tailscale off). */
    private val candidates = listOf(BuildConfig.PORTAL_URL, BuildConfig.PORTAL_LAN_URL).distinct()
    @Volatile private var chosen: String? = null

    private fun reachable(base: String) = runCatching {
        val c = URL("$base/health").openConnection() as HttpURLConnection
        c.connectTimeout = 2500
        c.readTimeout = 2500
        try { c.responseCode == 200 } finally { c.disconnect() }
    }.getOrDefault(false)

    /** The first address that answers; remembered until [forget]. Blocking. */
    fun base(): String = chosen ?: (candidates.firstOrNull { reachable(it) } ?: candidates.first()).also {
        if (reachable(it)) chosen = it
    }

    fun forget() { chosen = null }

    /** The first address that answers right now, or null when none does (offline). Blocking. */
    fun probe(): String? = candidates.firstOrNull { reachable(it) }?.also { chosen = it }

    fun request(path: String, method: String = "GET", body: JSONObject? = null): JSONObject {
        val c = URL("${base()}/$path").openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = 6000
            c.readTimeout = 8000
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            if (c.responseCode !in 200..299) throw HttpError(c.responseCode)
            return JSONObject(c.inputStream.bufferedReader().use { it.readText() })
        } catch (e: java.io.IOException) {
            forget()
            throw e
        } finally {
            c.disconnect()
        }
    }
}
