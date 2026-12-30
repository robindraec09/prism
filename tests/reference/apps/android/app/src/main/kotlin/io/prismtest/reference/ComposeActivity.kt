package io.prismtest.reference

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp

/** The Compose screens. Each has a route name, used by `prismref://compose/<route>` and the `screen` extra. */
enum class ComposeScreen(val route: String, val title: String) {
    Home("home", "Compose screens"),
    Form("form", "Compose form"),
    List("list", "Compose list"),
    Carousel("carousel", "Swipe carousel"),
    LongPress("long-press", "Compose long-press menu"),
    Drag("drag", "Drag and drop"),
    Zoom("zoom", "Pinch to zoom"),
    ;

    companion object {
        fun fromRoute(route: String?): ComposeScreen = entries.firstOrNull { it.route == route } ?: Home
    }
}

/**
 * Compose screens in one activity, without a navigation library: a home list of buttons, and
 * Back returns to it. `testTagsAsResourceId` exposes every `Modifier.testTag` as the node's
 * resource-id, so UiAutomator, and so Prism, sees the same test IDs as the View screens.
 */
class ComposeActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val start = ComposeScreen.fromRoute(
            intent.data?.pathSegments?.firstOrNull() ?: intent.getStringExtra(EXTRA_SCREEN),
        )
        setContent {
            MaterialTheme {
                ComposeApp(start)
            }
        }
    }

    companion object {
        const val EXTRA_SCREEN = "screen"
    }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun ComposeApp(start: ComposeScreen) {
    var screen by rememberSaveable { mutableStateOf(start) }
    BackHandler(enabled = screen != ComposeScreen.Home) { screen = ComposeScreen.Home }
    Surface(
        Modifier
            .fillMaxSize()
            .semantics { testTagsAsResourceId = true },
    ) {
        Column(
            Modifier
                .safeDrawingPadding()
                .padding(16.dp),
        ) {
            Text(
                screen.title,
                style = MaterialTheme.typography.headlineSmall,
                modifier = Modifier
                    .padding(bottom = 16.dp)
                    .testTag("compose_title"),
            )
            when (screen) {
                ComposeScreen.Home -> ComposeHome(onOpen = { screen = it })
                ComposeScreen.Form -> FormScreen()
                ComposeScreen.List -> ListScreen()
                ComposeScreen.Carousel -> CarouselScreen()
                ComposeScreen.LongPress -> LongPressScreen()
                ComposeScreen.Drag -> DragScreen()
                ComposeScreen.Zoom -> ZoomScreen()
            }
        }
    }
}

@Composable
private fun ComposeHome(onOpen: (ComposeScreen) -> Unit) {
    Column {
        ComposeScreen.entries.filter { it != ComposeScreen.Home }.forEach { target ->
            Button(
                onClick = { onOpen(target) },
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("compose_nav_${target.route}"),
            ) {
                Text(target.title)
            }
        }
    }
}
