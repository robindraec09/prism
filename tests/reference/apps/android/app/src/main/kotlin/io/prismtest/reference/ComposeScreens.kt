package io.prismtest.reference

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.Canvas
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import java.util.Locale
import kotlin.math.roundToInt

private const val LIST_SIZE = 200
private const val CAROUSEL_PAGES = 5
private val PAGE_COLORS = listOf(Color(0xFFE57373), Color(0xFF81C784), Color(0xFF64B5F6), Color(0xFFFFD54F), Color(0xFFBA68C8))

/** Compose form: name, email, a terms checkbox and Submit, mirroring the View form. */
@Composable
internal fun FormScreen() {
    var name by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var terms by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text("Name") },
            singleLine = true,
            modifier = Modifier
                .fillMaxWidth()
                .testTag("compose_form_name"),
        )
        OutlinedTextField(
            value = email,
            onValueChange = { email = it },
            label = { Text("Email") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
            modifier = Modifier
                .fillMaxWidth()
                .testTag("compose_form_email"),
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            Checkbox(
                checked = terms,
                onCheckedChange = { terms = it },
                modifier = Modifier.testTag("compose_form_terms"),
            )
            Text("I accept the terms")
        }
        Button(
            onClick = {
                result = when {
                    name.isBlank() -> "Name is required"
                    !terms -> "Accept the terms to continue"
                    else -> "Submitted: ${name.trim()} <${email.trim()}>"
                }
            },
            modifier = Modifier
                .fillMaxWidth()
                .testTag("compose_form_submit"),
        ) {
            Text("Submit")
        }
        Text(result, modifier = Modifier.testTag("compose_form_result"))
    }
}

/** Compose list of 200 rows (`compose_list_item_1` to `compose_list_item_200`), lazily composed. */
@Composable
internal fun ListScreen() {
    var selected by remember { mutableStateOf("Nothing selected") }
    Column {
        Text(selected, modifier = Modifier.testTag("compose_list_selected"))
        LazyColumn(
            Modifier
                .fillMaxSize()
                .testTag("compose_list"),
        ) {
            items((1..LIST_SIZE).toList()) { n ->
                Text(
                    "Item $n",
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { selected = "Selected: Item $n" }
                        .padding(vertical = 14.dp)
                        .testTag("compose_list_item_$n"),
                )
            }
        }
    }
}

/** Horizontal pager of 5 pages; `compose_carousel_page` says which page is showing. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun CarouselScreen() {
    val pager = rememberPagerState { CAROUSEL_PAGES }
    Column {
        Text(
            "Page ${pager.currentPage + 1} of $CAROUSEL_PAGES",
            modifier = Modifier.testTag("compose_carousel_page"),
        )
        HorizontalPager(
            state = pager,
            modifier = Modifier
                .fillMaxWidth()
                .height(240.dp)
                .testTag("compose_carousel"),
        ) { page ->
            Box(
                Modifier
                    .fillMaxSize()
                    .padding(8.dp)
                    .background(PAGE_COLORS[page])
                    .testTag("compose_carousel_slide_${page + 1}"),
                contentAlignment = Alignment.Center,
            ) {
                Text("Slide ${page + 1}")
            }
        }
    }
}

/** A box with a long-press dropdown menu: Copy, Rename, Delete. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun LongPressScreen() {
    var expanded by remember { mutableStateOf(false) }
    var chosen by remember { mutableStateOf("No action chosen") }
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Box {
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(96.dp)
                    .background(Color(0xFFE0E0E0))
                    .combinedClickable(onClick = {}, onLongClick = { expanded = true })
                    .testTag("compose_long_press_target"),
                contentAlignment = Alignment.Center,
            ) {
                Text("Long-press me")
            }
            DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                listOf("Copy", "Rename", "Delete").forEach { action ->
                    DropdownMenuItem(
                        text = { Text(action) },
                        onClick = {
                            chosen = "Chose: $action"
                            expanded = false
                        },
                        modifier = Modifier.testTag("compose_menu_${action.lowercase(Locale.US)}"),
                    )
                }
            }
        }
        Text(chosen, modifier = Modifier.testTag("compose_long_press_result"))
    }
}

/**
 * Drag `compose_drag_item` onto `compose_drop_target`. When the drag ends, `compose_drag_status`
 * says `Dropped` if the item's centre is inside the target, else `Not dropped`.
 */
@Composable
internal fun DragScreen() {
    var offset by remember { mutableStateOf(Offset.Zero) }
    var itemBounds by remember { mutableStateOf(Rect.Zero) }
    var targetBounds by remember { mutableStateOf(Rect.Zero) }
    var status by remember { mutableStateOf("Not dropped") }
    Column {
        Text(status, modifier = Modifier.testTag("compose_drag_status"))
        Box(Modifier.fillMaxSize()) {
            Box(
                Modifier
                    .align(Alignment.BottomCenter)
                    .padding(32.dp)
                    .size(160.dp)
                    .border(2.dp, Color.DarkGray)
                    .onGloballyPositioned { targetBounds = it.boundsInRoot() }
                    .testTag("compose_drop_target"),
                contentAlignment = Alignment.Center,
            ) {
                Text("Drop here")
            }
            Box(
                Modifier
                    .offset { IntOffset(offset.x.roundToInt(), offset.y.roundToInt()) }
                    .padding(16.dp)
                    .size(96.dp)
                    .background(Color(0xFF3F51B5))
                    .onGloballyPositioned { itemBounds = it.boundsInRoot() }
                    .pointerInput(Unit) {
                        detectDragGestures(
                            onDragStart = { status = "Dragging" },
                            onDragEnd = {
                                status = if (targetBounds.contains(itemBounds.center)) "Dropped" else "Not dropped"
                            },
                            onDragCancel = { status = "Not dropped" },
                        ) { change, amount ->
                            change.consume()
                            offset += amount
                        }
                    }
                    .testTag("compose_drag_item"),
                contentAlignment = Alignment.Center,
            ) {
                Text("Drag me", color = Color.White)
            }
        }
    }
}

/** An image that pinch gestures scale from 0.5x to 5x; `compose_zoom_scale` shows the scale. */
@Composable
internal fun ZoomScreen() {
    var scale by remember { mutableFloatStateOf(1f) }
    val transform = rememberTransformableState { zoomChange, _, _ ->
        scale = (scale * zoomChange).coerceIn(MIN_ZOOM, MAX_ZOOM)
    }
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Text(
            String.format(Locale.US, "Zoom %.2fx", scale),
            modifier = Modifier.testTag("compose_zoom_scale"),
        )
        Box(
            Modifier
                .fillMaxWidth()
                .height(360.dp)
                .transformable(transform)
                .testTag("compose_zoom_area"),
            contentAlignment = Alignment.Center,
        ) {
            Canvas(
                Modifier
                    .size(160.dp)
                    .graphicsLayer(scaleX = scale, scaleY = scale)
                    .semantics { contentDescription = "Zoomable image" }
                    .testTag("compose_zoom_image"),
            ) {
                val cell = size.width / CHECKER_CELLS
                for (row in 0 until CHECKER_CELLS) {
                    for (col in 0 until CHECKER_CELLS) {
                        drawRect(
                            color = if ((row + col) % 2 == 0) Color(0xFF3F51B5) else Color(0xFFFFC107),
                            topLeft = Offset(col * cell, row * cell),
                            size = androidx.compose.ui.geometry.Size(cell, cell),
                        )
                    }
                }
            }
        }
    }
}

private const val MIN_ZOOM = 0.5f
private const val MAX_ZOOM = 5f
private const val CHECKER_CELLS = 8
