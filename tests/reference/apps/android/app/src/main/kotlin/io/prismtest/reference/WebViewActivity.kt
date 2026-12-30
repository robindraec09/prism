package io.prismtest.reference

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.os.Bundle
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import androidx.activity.ComponentActivity

/**
 * The hybrid screen (HYB-1): a WebView with remote debugging on, so the Android driver can find
 * it (the `webview_devtools_remote_<pid>` socket) and attach over CDP.
 *
 * It loads, in order: the `url` query parameter of a `prismref://web?url=…` link, the `url`
 * string extra of the intent, or the page bundled in `assets/web/index.html`. The reference specs
 * pass the reference web app (P1-48) on the host, for example `http://10.0.2.2:<port>/`. Any URL
 * is accepted: this is a test fixture, never installed outside a test device.
 */
class WebViewActivity : ComponentActivity() {
    // JavaScript is the point of this screen: the reference web app is a JavaScript page, and the
    // specs run scripts in it over CDP. No JavaScript interface is added, so page scripts cannot
    // reach app code.
    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WebView.setWebContentsDebuggingEnabled(true)
        setContentView(R.layout.activity_webview)
        val status = findViewById<TextView>(R.id.webview_status)
        val url = intent.data?.getQueryParameter(EXTRA_URL)
            ?: intent.getStringExtra(EXTRA_URL)
            ?: BUNDLED_PAGE
        findViewById<WebView>(R.id.webview).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView, pageUrl: String, favicon: Bitmap?) {
                    status.text = getString(R.string.webview_loading, pageUrl)
                }

                override fun onPageFinished(view: WebView, pageUrl: String) {
                    status.text = getString(R.string.webview_loaded, pageUrl)
                }
            }
            loadUrl(url)
        }
    }

    companion object {
        const val EXTRA_URL = "url"
        const val BUNDLED_PAGE = "file:///android_asset/web/index.html"
    }
}
