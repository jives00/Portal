package com.portal.app

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/** The same flow as Quest: ask the server for the latest release, download the APK, open the installer. */
object Updater {
    data class Release(val tag: String, val apkUrl: String)

    /** The release to install, or null when this is it (or it's a local "dev" build). Blocking. */
    fun check(): Release? {
        if (BuildConfig.BUILD_TAG == "dev") return null
        return runCatching {
            val json = PortalApi.request("api/app/version")
            Release(json.getString("tag"), json.getString("apkUrl")).takeIf { it.tag != BuildConfig.BUILD_TAG }
        }.getOrNull()
    }

    /** Blocking; reports whole percentages as they pass. */
    fun download(context: Context, release: Release, progress: (Int) -> Unit): File {
        val file = File(context.cacheDir, "updates").apply { mkdirs() }.resolve("portal.apk")
        val c = URL(release.apkUrl).openConnection() as HttpURLConnection
        c.connectTimeout = 10_000
        c.readTimeout = 30_000
        try {
            check(c.responseCode == 200) { "HTTP ${c.responseCode}" }
            val total = c.contentLengthLong
            var read = 0L
            var shown = -1
            c.inputStream.use { input ->
                file.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        output.write(buffer, 0, n)
                        read += n
                        val percent = if (total > 0) (read * 100 / total).toInt() else 0
                        if (percent != shown) { shown = percent; progress(percent) }
                    }
                }
            }
            check(total <= 0 || read == total) { "Download cut off" }
        } finally {
            c.disconnect()
        }
        return file
    }

    fun install(context: Context, file: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", file)
        context.startActivity(
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}
