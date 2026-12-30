package io.prismtest.reference

import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.ListView
import android.widget.TextView
import androidx.activity.ComponentActivity

/** View list of [ITEM_COUNT] rows ("Item 1" to "Item 200"); tapping a row shows it in `list_selected`. */
class ListActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_list)
        val items = (1..ITEM_COUNT).map { getString(R.string.list_item, it) }
        val selected = findViewById<TextView>(R.id.list_selected)
        findViewById<ListView>(R.id.list).apply {
            adapter = ArrayAdapter(this@ListActivity, android.R.layout.simple_list_item_1, items)
            setOnItemClickListener { _, _, position, _ ->
                selected.text = getString(R.string.list_selected, items[position])
            }
        }
    }

    companion object {
        const val ITEM_COUNT = 200
    }
}
