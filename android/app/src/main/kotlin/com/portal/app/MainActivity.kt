package com.portal.app

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.window.OnBackInvokedDispatcher
import kotlin.concurrent.thread

/** Portal's own pages in one WebView, switched by native bottom tabs (the page hides its switcher). */
class MainActivity : Activity() {
    private class Tab(val view: String, val label: String, val icon: Int)

    private val tabs = listOf(
        Tab("home", "Home", R.drawable.tab_home),
        Tab("todo", "ToDo", R.drawable.tab_todo),
        Tab("cameras", "Cam", R.drawable.tab_cam),
        Tab("devdash", "DevDash", R.drawable.tab_devdash),
    )
    private val buttons = mutableListOf<TextView>()
    private lateinit var web: WebView
    private lateinit var content: FrameLayout
    private lateinit var bar: LinearLayout
    private lateinit var offline: View
    private lateinit var offlineText: TextView
    private lateinit var retryButton: Button
    private var base = BuildConfig.PORTAL_URL
    private lateinit var banner: TextView
    private var release: Updater.Release? = null
    private var downloading = false
    private var failed = false
    private var fullscreen: View? = null
    private var fullscreenDone: WebChromeClient.CustomViewCallback? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this).apply {
            setBackgroundColor(getColor(R.color.bg))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            // How the page knows to hide its switcher and use the phone's own list order.
            settings.userAgentString = "${settings.userAgentString} PortalApp"
            webViewClient = client
            webChromeClient = chrome
        }
        offline = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(getColor(R.color.bg))
            addView(TextView(context).apply {
                offlineText = this
                text = "Connecting to Portal…"
                textSize = 16f
                setTextColor(getColor(R.color.ink))
                setPadding(dp(24), 0, dp(24), dp(16))
                gravity = Gravity.CENTER
            })
            addView(Button(context).apply { retryButton = this; text = "Retry"; visibility = View.GONE; setOnClickListener { retry() } }, ViewGroup.LayoutParams(-2, -2))
        }
        banner = TextView(this).apply {
            setBackgroundColor(getColor(R.color.accent))
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            setPadding(dp(12), dp(10), dp(12), dp(10))
            visibility = View.GONE
            setOnClickListener { update() }
        }
        content = FrameLayout(this).apply {
            addView(web, -1, -1)
            addView(offline, -1, -1)
        }
        bar = LinearLayout(this).apply { tabs.forEach { addView(tabButton(it), LinearLayout.LayoutParams(0, dp(58), 1f)) } }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(banner, -1, -2)
            addView(content, LinearLayout.LayoutParams(-1, 0, 1f))
            addView(bar, -1, -2)
        }
        root.fitSystemBars()
        setContentView(root)

        onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) {
            when {
                fullscreen != null -> chrome.onHideCustomView()
                web.canGoBack() -> web.goBack()
                else -> moveTaskToBack(true)
            }
        }
        open(intent.getStringExtra(EXTRA_VIEW) ?: "home")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.getStringExtra(EXTRA_VIEW)?.let { open(it) }
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        followAddress()
        if (!downloading) thread {
            val found = Updater.check()
            runOnUiThread { if (!downloading) offer(found) }
        }
    }

    override fun onPause() {
        super.onPause()
        web.onPause()
        // Whatever was changed in the app shows on the widget straight away.
        val app = applicationContext
        // The page's change may still be on its way to the server, so look again a little later.
        thread {
            for (wait in longArrayOf(0, 2500, 6000)) {
                Thread.sleep(wait)
                if (TodoRepo.refresh(app)) TodoWidget.drawAll(app)
            }
        }
    }

    override fun onDestroy() {
        web.destroy()
        super.onDestroy()
    }

    private fun tabButton(tab: Tab) = TextView(this).apply {
        text = tab.label
        textSize = 11f
        gravity = Gravity.CENTER
        setPadding(0, dp(8), 0, dp(6))
        setCompoundDrawablesRelativeWithIntrinsicBounds(0, tab.icon, 0, 0)
        setOnClickListener { open(tab.view) }
        buttons.add(this)
    }

    private fun mark(view: String) = tabs.forEachIndexed { i, tab ->
        val color = getColor(if (tab.view == view) R.color.accent else R.color.ink2)
        buttons[i].setTextColor(color)
        buttons[i].compoundDrawableTintList = ColorStateList.valueOf(color)
    }

    private fun urlFor(view: String) = "$base/" + if (view == "home") "" else "#$view"

    private fun viewOf(url: String?): String {
        val hash = url?.let { Uri.parse(it).fragment }
        return tabs.firstOrNull { it.view == hash }?.view ?: "home"
    }

    private fun open(view: String) {
        mark(view)
        val url = urlFor(view)
        val current = web.url
        when {
            current == null || failed -> load(view)
            // A hash change inside the loaded page, so tabs switch without reloading.
            viewOf(current) != view -> web.evaluateJavascript("location.hash = '${if (view == "home") "" else view}'", null)
        }
    }

    /** Finds a reachable address (Tailscale, then the LAN) before loading, so a dead one fails in seconds. */
    private fun load(view: String) {
        failed = false
        offlineText.text = "Connecting to Portal…"
        retryButton.visibility = View.GONE
        offline.visibility = View.VISIBLE
        thread {
            PortalApi.forget()
            val found = PortalApi.probe()
            val prefs = getSharedPreferences("portal", MODE_PRIVATE)
            // Out of reach: open the saved copy of the page (and its stored ToDo list and queue) from the
            // address that was last used, so changes can still be made and sync when Portal answers.
            val address = found ?: prefs.getString("lastBase", null) ?: PortalApi.base()
            if (found != null) prefs.edit().putString("lastBase", found).apply()
            runOnUiThread {
                base = address
                web.settings.cacheMode = if (found != null) WebSettings.LOAD_DEFAULT else WebSettings.LOAD_CACHE_ELSE_NETWORK
                web.loadUrl(urlFor(view))
            }
        }
    }

    /**
     * The loaded page talks to the address it came from. If that address stopped answering (Tailscale
     * switched off at home) and another one works, reload from the one that works, or ToDo changes
     * would sit unsent. A page holding unsent changes is left alone: they live in that address's storage.
     */
    private fun followAddress() {
        val loaded = web.url?.let { Uri.parse(it) } ?: return
        if (failed) return
        thread {
            PortalApi.forget()
            val found = PortalApi.probe() ?: return@thread // out of reach: stay on the page already open
            val now = Uri.parse(found)
            if (now.host == loaded.host && now.port == loaded.port) return@thread
            runOnUiThread {
                web.evaluateJavascript("(document.getElementById('todoMeta')||{}).textContent||''") { pending ->
                    if (pending == "\"\"" || pending == "null") load(viewOf(web.url))
                }
            }
        }
    }

    private fun retry() =load(viewOf(web.url))

    private val client = object : WebViewClient() {
        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) = mark(viewOf(url))

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val portal = Uri.parse(base)
            if (request.url.host == portal.host && request.url.port == portal.port) return false
            // Dock links, scores and the other apps open in the browser.
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
            return true
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (!failed) offline.visibility = View.GONE
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            failed = true
            // Not even a saved copy of the page: nothing to show until Portal answers once.
            offlineText.text = "Can't reach Portal. Is Tailscale on?"
            retryButton.visibility = View.VISIBLE
            offline.visibility = View.VISIBLE
        }
    }

    /** Full-screen video on the Cameras tab. */
    private val chrome = object : WebChromeClient() {
        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            fullscreen = view
            fullscreenDone = callback
            content.addView(view, -1, -1)
            bar.visibility = View.GONE
        }

        override fun onHideCustomView() {
            fullscreen?.let { content.removeView(it) }
            fullscreen = null
            bar.visibility = View.VISIBLE
            fullscreenDone?.onCustomViewHidden()
            fullscreenDone = null
        }
    }

    private fun offer(found: Updater.Release?) {
        release = found
        banner.visibility = if (found == null) View.GONE else View.VISIBLE
        banner.text = "Update available, tap to install"
    }

    private fun update() {
        val r = release ?: return
        if (downloading) return
        downloading = true
        banner.text = "Downloading…"
        thread {
            val file = runCatching { Updater.download(this, r) { p -> runOnUiThread { banner.text = "Downloading… $p%" } } }
            runOnUiThread {
                downloading = false
                file.onSuccess {
                    banner.text = "Downloaded, tap to install"
                    runCatching { Updater.install(this, it) }
                }.onFailure { banner.text = "Download failed, tap to retry" }
            }
        }
    }

    companion object {
        private const val EXTRA_VIEW = "view"

        fun intentFor(context: Context, view: String): Intent = Intent(context, MainActivity::class.java)
            .putExtra(EXTRA_VIEW, view)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
}
