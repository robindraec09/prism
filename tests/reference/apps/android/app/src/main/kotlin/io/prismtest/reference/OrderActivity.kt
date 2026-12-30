package io.prismtest.reference

import android.net.Uri
import android.os.Bundle
import android.widget.TextView
import androidx.activity.ComponentActivity
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Deep-link target `prismref://order/<id>[?api=<base URL>]`, for the PRD sketch flow: a spec
 * creates an order through the reference API server (P1-47), opens this link, and checks the app
 * shows it. With `api`, the screen loads `GET <api>/orders/<id>` and shows one `key: value` line
 * per top-level JSON field in `order_body`; `order_status` says `Loaded` or `Error: …`.
 */
class OrderActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_order)
        val title = findViewById<TextView>(R.id.order_title)
        val status = findViewById<TextView>(R.id.order_status)
        val body = findViewById<TextView>(R.id.order_body)

        val link = intent.data
        val id = link?.pathSegments?.firstOrNull()
        if (id.isNullOrEmpty()) {
            status.setText(R.string.order_missing_id)
            return
        }
        title.text = getString(R.string.order_title, id)
        val api = link.getQueryParameter("api")?.trimEnd('/')
        if (api.isNullOrEmpty()) {
            status.setText(R.string.order_no_api)
            return
        }
        status.text = getString(R.string.order_loading, api)
        val url = "$api/orders/${Uri.encode(id)}"
        Thread {
            val outcome = runCatching { fetchJson(url) }
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                outcome
                    .onSuccess { json ->
                        body.text = json.keys().asSequence()
                            .joinToString("\n") { getString(R.string.order_field, it, json.opt(it)?.toString()) }
                        status.setText(R.string.order_loaded)
                    }
                    .onFailure { status.text = getString(R.string.order_error, it.message ?: it.javaClass.simpleName) }
            }
        }.start()
    }

    private fun fetchJson(url: String): JSONObject {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = TIMEOUT_MS
            connection.readTimeout = TIMEOUT_MS
            connection.setRequestProperty("Accept", "application/json")
            val code = connection.responseCode
            if (code !in 200..299) throw IllegalStateException("HTTP $code")
            return JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
        } finally {
            connection.disconnect()
        }
    }

    private companion object {
        const val TIMEOUT_MS = 10_000
    }
}
