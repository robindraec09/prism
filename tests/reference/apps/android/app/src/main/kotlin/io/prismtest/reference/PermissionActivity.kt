package io.prismtest.reference

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.widget.Button
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts

/**
 * Asks for READ_CONTACTS, a runtime permission with no hardware behind it, so the system
 * permission dialog appears on every emulator image. `permission_status` shows the outcome; it
 * also reflects a permission granted beforehand (`pm grant`, or install with `-g`).
 */
class PermissionActivity : ComponentActivity() {
    private lateinit var status: TextView

    private val request = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        status.setText(if (granted) R.string.permission_granted else R.string.permission_denied)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_permission)
        status = findViewById(R.id.permission_status)
        findViewById<Button>(R.id.permission_request).setOnClickListener {
            request.launch(Manifest.permission.READ_CONTACTS)
        }
    }

    override fun onResume() {
        super.onResume()
        if (checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED) {
            status.setText(R.string.permission_granted)
        }
    }
}
