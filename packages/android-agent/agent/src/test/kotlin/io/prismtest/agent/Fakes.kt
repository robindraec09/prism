package io.prismtest.agent

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Polls [condition] until it holds or [timeoutMs] passes; fails the test on timeout. */
fun waitUntil(what: String, timeoutMs: Long = 5000, condition: () -> Boolean) {
    val deadline = System.nanoTime() + timeoutMs * 1_000_000
    while (!condition()) {
        if (System.nanoTime() > deadline) throw AssertionError("Timed out after $timeoutMs ms waiting for: $what")
        Thread.onSpinWait()
        Thread.yield()
    }
}

/**
 * A view node. Fields that tests change to simulate a UI update are `var`. [alive] = false makes
 * [refresh] fail, as for a removed view. Parent links and [windowId] are set by the parent and by
 * [FakeWindow].
 */
class FakeNode(
    override val className: String? = "android.view.View",
    override val packageName: String? = "com.example.shop",
    override var text: String? = null,
    override var contentDescription: String? = null,
    override val hintText: String? = null,
    override val tooltipText: String? = null,
    override val showingHintText: Boolean = false,
    override var viewId: String? = null,
    override val labeledByText: String? = null,
    override var boundsPx: IntRect = IntRect(0, 0, 1080, 2400),
    override var visibleToUser: Boolean = true,
    override var enabled: Boolean = true,
    override val focused: Boolean = false,
    override val selected: Boolean = false,
    override val checkable: Boolean = false,
    override val checked: Boolean = false,
    override val scrollable: Boolean = false,
    override val password: Boolean = false,
    override val editable: Boolean = false,
    override val clickable: Boolean = false,
    override val longClickable: Boolean = false,
    override val focusable: Boolean = false,
    override val heading: Boolean = false,
    override var drawingOrder: Int = 0,
    override val actions: List<String> = emptyList(),
    override val roleDescription: String? = null,
    override val collectionInfo: CollectionInfo? = null,
    override val collectionItemInfo: CollectionItemInfo? = null,
    override val rangeInfo: RangeInfo? = null,
    children: List<FakeNode> = emptyList(),
) : A11yNode {
    var alive = true
    var refreshCount = 0
    override var parent: FakeNode? = null
    override var windowId: Int = -1
        set(value) {
            field = value
            children.forEach { it.windowId = value }
        }

    var children: List<FakeNode> = emptyList()
        set(value) {
            field = value
            value.forEach {
                it.parent = this
                it.windowId = windowId
            }
        }

    init {
        this.children = children
    }

    override val childCount: Int get() = children.size

    override fun child(index: Int): A11yNode? = children.getOrNull(index)

    override fun refresh(): Boolean {
        refreshCount++
        return alive
    }

    override fun isSameNode(other: A11yNode): Boolean = other === this
}

class FakeWindow(
    override val id: Int = 1,
    override val layer: Int = 0,
    override val kind: WindowKind = WindowKind.APPLICATION,
    override val title: String? = "Shop",
    override val boundsPx: IntRect = IntRect(0, 0, 1080, 2400),
    override val displayId: Int = 0,
    override val focused: Boolean = true,
    override val root: A11yNode? = null,
) : A11yWindow {
    init {
        (root as? FakeNode)?.windowId = id
    }
}

class FakeDevice(
    var windowList: List<A11yWindow> = emptyList(),
    val screenInfo: ScreenInfo = ScreenInfo(1080, 2400, 3f, 0),
) : DeviceBackend {
    val taps = mutableListOf<Triple<Float, Float, Long>>()
    var idleResult = true
    /** Counted down when a tap starts. Replace it before each tap you want to observe. */
    @Volatile var tapStarted = CountDownLatch(1)

    /** When set, a tap blocks until this latch opens (at most 10 s): a deterministic slow device. */
    @Volatile var tapGate: CountDownLatch? = null
    var changeDuringCapture = false

    /** Sleeps requested through [sleepMs] (the stableMs interval); none really sleep. */
    val sleeps = mutableListOf<Long>()

    /** Runs during [sleepMs]: lets a test move or change nodes between two bounds samples. */
    var onSleep: (() -> Unit)? = null
    private var uptime = 1000L
    private var lastChange = 0L

    override fun deviceInfo() = DeviceInfo("14", 34, "sdk_gphone64_x86_64", true, "en-US", "UTC")

    override fun screen() = screenInfo

    override fun windows(): List<A11yWindow> {
        uptime += 5
        if (changeDuringCapture) lastChange = uptime
        return windowList
    }

    override fun lastContentChangeMs() = lastChange

    override fun uptimeMs() = uptime

    override fun waitForIdle(quietMs: Long, maxWaitMs: Long) = idleResult

    override fun tap(xPx: Float, yPx: Float, downMs: Long) {
        tapStarted.countDown()
        tapGate?.await(10, TimeUnit.SECONDS)
        taps.add(Triple(xPx, yPx, downMs))
    }

    override fun sleepMs(ms: Long) {
        sleeps.add(ms)
        uptime += ms
        onSleep?.invoke()
    }
}

class SilentLog : AgentLog {
    override fun info(msg: String) {}

    override fun warn(msg: String, t: Throwable?) {}
}

/** Login screen from protocol.md 12.2, at 1080 x 2400 px, density 3. */
fun loginScreen(): FakeDevice {
    val email = FakeNode(
        className = "android.widget.EditText", text = "ada@example.com", hintText = "Email",
        viewId = "com.example.shop:id/email", editable = true, clickable = true, focusable = true,
        boundsPx = IntRect(48, 900, 1032, 1068),
    )
    val password = FakeNode(
        className = "android.widget.EditText", text = "hunter2", hintText = "Password",
        viewId = "com.example.shop:id/password", editable = true, password = true, focused = true,
        boundsPx = IntRect(48, 1116, 1032, 1284),
    )
    val signIn = FakeNode(
        className = "android.widget.Button", text = "Sign in", viewId = "com.example.shop:id/sign_in",
        clickable = true, actions = listOf("click"), boundsPx = IntRect(48, 1500, 1032, 1644),
    )
    val frame = FakeNode(className = "android.widget.FrameLayout", children = listOf(email, password, signIn))
    return FakeDevice(listOf(FakeWindow(id = 12, root = frame)))
}

@Suppress("UNCHECKED_CAST")
fun Any?.obj(): Map<String, Any?> = this as Map<String, Any?>

@Suppress("UNCHECKED_CAST")
fun Any?.list(): List<Any?> = this as List<Any?>

fun Map<String, Any?>.kids(): List<Map<String, Any?>> = this["children"].list().map { it.obj() }

/** All nodes of a normalised tree in pre-order. */
fun flatten(root: Map<String, Any?>): List<Map<String, Any?>> = listOf(root) + root.kids().flatMap { flatten(it) }

/** The view at [path] (child indices) under the root view of window [window] (default: the first). */
fun FakeDevice.view(vararg path: Int, window: Int = 0): FakeNode {
    var n = windowList[window].root as FakeNode
    for (i in path) n = n.children[i]
    return n
}

/**
 * A screen for the checks: a scrollable list with one visible row (a clickable row holding a
 * text) and one row scrolled out of view, and a "Pay" button inside a card. 1080 x 2400 px,
 * density 3. View paths: list = (0), row 1 = (0, 0), its text = (0, 0, 0), row 2 = (0, 1),
 * card = (1), pay = (1, 0).
 */
fun checksScreen(): FakeDevice {
    val text1 = FakeNode(className = "android.widget.TextView", text = "Order #1041", boundsPx = IntRect(48, 330, 600, 390))
    val row1 = FakeNode(
        className = "android.widget.LinearLayout", viewId = "com.example.shop:id/order_row", clickable = true,
        boundsPx = IntRect(0, 300, 1080, 450), children = listOf(text1),
    )
    val text2 = FakeNode(className = "android.widget.TextView", text = "Order #1057", boundsPx = IntRect(48, 1200, 600, 1200), visibleToUser = false)
    val row2 = FakeNode(
        className = "android.widget.LinearLayout", viewId = "com.example.shop:id/order_row", clickable = true,
        boundsPx = IntRect(0, 1200, 1080, 1200), visibleToUser = false, children = listOf(text2),
    )
    val list = FakeNode(
        className = "androidx.recyclerview.widget.RecyclerView", scrollable = true, collectionInfo = CollectionInfo(2, 1),
        boundsPx = IntRect(0, 300, 1080, 1200), children = listOf(row1, row2),
    )
    val pay = FakeNode(
        className = "android.widget.Button", text = "Pay", viewId = "com.example.shop:id/pay", clickable = true,
        boundsPx = IntRect(48, 1500, 1032, 1644),
    )
    val card = FakeNode(className = "android.widget.FrameLayout", boundsPx = IntRect(0, 1400, 1080, 1800), children = listOf(pay))
    val root = FakeNode(className = "android.widget.FrameLayout", children = listOf(list, card))
    return FakeDevice(listOf(FakeWindow(id = 12, layer = 1, root = root)))
}
