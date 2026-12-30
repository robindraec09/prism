package io.prismtest.reference

import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.RadioGroup
import android.widget.Switch
import android.widget.TextView
import androidx.activity.ComponentActivity

/**
 * View form: two text fields, a radio group, a switch and a checkbox. Submit shows either an
 * error (`form_error`) or a summary of every value (`form_result`), so a spec can check what
 * typing, clearing and toggling did.
 */
class FormActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_form)
        val name = findViewById<EditText>(R.id.form_name)
        val email = findViewById<EditText>(R.id.form_email)
        val plan = findViewById<RadioGroup>(R.id.form_plan)
        val newsletter = findViewById<Switch>(R.id.form_newsletter)
        val terms = findViewById<CheckBox>(R.id.form_terms)
        val error = findViewById<TextView>(R.id.form_error)
        val result = findViewById<TextView>(R.id.form_result)

        findViewById<Button>(R.id.form_submit).setOnClickListener {
            val problem = when {
                name.text.isBlank() -> getString(R.string.form_error_name)
                !terms.isChecked -> getString(R.string.form_error_terms)
                else -> null
            }
            if (problem != null) {
                error.text = problem
                error.visibility = View.VISIBLE
                result.visibility = View.GONE
                return@setOnClickListener
            }
            val planName = getString(
                if (plan.checkedRadioButtonId == R.id.form_plan_pro) R.string.form_plan_pro else R.string.form_plan_basic,
            )
            result.text = getString(
                R.string.form_result,
                name.text.toString().trim(),
                email.text.toString().trim(),
                planName,
                getString(if (newsletter.isChecked) R.string.yes else R.string.no),
            )
            error.visibility = View.GONE
            result.visibility = View.VISIBLE
        }
    }
}
