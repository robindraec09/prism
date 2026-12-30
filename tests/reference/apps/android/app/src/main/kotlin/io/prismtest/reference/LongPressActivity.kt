package io.prismtest.reference

import android.os.Bundle
import android.view.ContextMenu
import android.view.MenuItem
import android.view.View
import android.widget.TextView
import androidx.activity.ComponentActivity

/** A button with a context menu (long press): Copy, Rename, Delete. The choice shows in `long_press_result`. */
class LongPressActivity : ComponentActivity() {
    private lateinit var result: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_long_press)
        result = findViewById(R.id.long_press_result)
        registerForContextMenu(findViewById(R.id.long_press_target))
    }

    override fun onCreateContextMenu(menu: ContextMenu, v: View, menuInfo: ContextMenu.ContextMenuInfo?) {
        super.onCreateContextMenu(menu, v, menuInfo)
        menu.setHeaderTitle(R.string.long_press_menu_title)
        menu.add(0, R.string.menu_copy, 0, R.string.menu_copy)
        menu.add(0, R.string.menu_rename, 1, R.string.menu_rename)
        menu.add(0, R.string.menu_delete, 2, R.string.menu_delete)
    }

    override fun onContextItemSelected(item: MenuItem): Boolean {
        result.text = getString(R.string.long_press_chosen, item.title)
        return true
    }
}
