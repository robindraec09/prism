package io.prismtest.reference

import android.content.Intent
import android.os.Bundle
import android.widget.Button
import androidx.activity.ComponentActivity

/** Home screen (View): one button per screen, plus the crash button (CORE-8 crash handling). */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        open(R.id.nav_form, FormActivity::class.java)
        open(R.id.nav_list, ListActivity::class.java)
        open(R.id.nav_long_press, LongPressActivity::class.java)
        open(R.id.nav_permission, PermissionActivity::class.java)
        open(R.id.nav_webview, WebViewActivity::class.java)
        open(R.id.nav_compose, ComposeActivity::class.java)
        findViewById<Button>(R.id.crash_button).setOnClickListener {
            // Deliberate: the reference specs check how Prism reports an app that crashes.
            throw IllegalStateException(getString(R.string.crash_message))
        }
    }

    private fun open(buttonId: Int, activity: Class<*>) {
        findViewById<Button>(buttonId).setOnClickListener {
            startActivity(Intent(this, activity))
        }
    }
}
