package com.portal.app

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Blocking calls to Portal; use them off the main thread. */
object PortalApi {
    fun request(path: String, method: String = "GET", body: JSONObject? = null): JSONObject {
        val c = URL("${BuildConfig.PORTAL_URL}/$path").openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = 6000
            c.readTimeout = 8000
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            check(c.responseCode in 200..299) { "HTTP ${c.responseCode}" }
            return JSONObject(c.inputStream.bufferedReader().use { it.readText() })
        } finally {
            c.disconnect()
        }
    }
}
