package io.prismtest.agent

/** The one-shot actionability checks an action asks for (protocol.md 7.1 **Checks**, 9.2). */
data class ChecksSpec(
    val visible: Boolean = false,
    val enabled: Boolean = false,
    val onScreen: Boolean = false,
    val unobscured: Boolean = false,
    val stableMs: Long = 0,
) {
    companion object {
        val NONE = ChecksSpec()

        /** Reads `checks` (without `within`, which the caller handles). */
        fun parse(p: Params?): ChecksSpec {
            if (p == null) return NONE
            val stableMs = p.int("stableMs", min = 0) ?: 0L
            if (stableMs > MAX_STABLE_MS) {
                throw ProtocolError.invalid("checks.stableMs", "checks.stableMs is $stableMs; this agent samples bounds at most $MAX_STABLE_MS ms apart.")
            }
            return ChecksSpec(
                visible = p.bool("visible") ?: false,
                enabled = p.bool("enabled") ?: false,
                onScreen = p.bool("onScreen") ?: false,
                unobscured = p.bool("unobscured") ?: false,
                stableMs = stableMs,
            )
        }

        /**
         * Longest `stableMs` accepted. The sample is a sleep on the executor, so a larger value
         * would block every other command; auto-wait sends 0 or 50 (protocol.md 9.3).
         */
        const val MAX_STABLE_MS = 5_000L
    }
}

/** A cached node looked up again on the device (protocol.md 7.2). */
class LiveNode(
    val entry: CachedNode,
    /** The refreshed view node; null for the synthetic screen and window nodes. */
    val node: A11yNode?,
    val boundsPx: IntRect,
    val visible: Boolean,
    /** The window the node is in, from the same `getWindows()` call; null for the screen. */
    val window: A11yWindow?,
) {
    /** Live ancestors, nearest first (`getParent()` chain); views only. */
    val ancestors: List<A11yNode> by lazy {
        val out = ArrayList<A11yNode>()
        var p = node?.parent
        while (p != null && out.size < MAX_DEPTH) {
            out.add(p)
            p = p.parent
        }
        out
    }

    companion object {
        /** Guards the parent walk against a cycle in a misbehaving app's virtual hierarchy. */
        const val MAX_DEPTH = 512
    }
}

/** Where to inject, and what the action acted on. */
class PreparedAction(
    val xPx: Double,
    val yPx: Double,
    val xDip: Double,
    val yDip: Double,
    /** `actedOn` (protocol.md 7.1 ActionResult) when retargeting chose another node; else null. */
    val actedOn: Map<String, Any?>?,
    /**
     * `match` (protocol.md 7.1 ActionResult, 9.2): the node the target named, as the snapshot
     * holds it, with its path and sibling count (a `Match`, 4.2).
     */
    val match: Map<String, Any?>,
)

/**
 * Node targets: snapshot lookup, retargeting, re-resolution and the one-shot checks of
 * protocol.md 7.2 and 9.2, in the order 9.2 prescribes. Plain Kotlin over [DeviceBackend], so the
 * JVM tests cover every outcome.
 */
class NodeTargets(
    private val device: DeviceBackend,
    private val cache: SnapshotCache,
    private val instanceId: String,
) {
    /**
     * Resolves `target.node` for an action and runs [checks]. [settled] is true when the action's
     * `settle` reached idle, which satisfies `stableMs` without a second sample (7.1). [offset] is
     * the action point relative to the matched node's top-left, in DIP; null means the centre of
     * its on-screen part.
     *
     * Throws [ProtocolError] (`stale-snapshot`, `stale-node`, `not-interactable`, `invalid-request`).
     */
    fun prepare(ref: Params, offset: Pair<Double, Double>?, checks: ChecksSpec, settled: Boolean): PreparedAction {
        val (snap, match) = lookup(ref, "target.node")
        val target = retarget(snap, match)
        var windows = device.windows()
        var m = resolve(snap, match, windows)
        var t = if (target === match) m else resolve(snap, target, windows)

        // stableMs (9.2): bounds at t0 and t0 + stableMs must be equal. Sampled first, so every
        // other check below runs on the latest state; `unstable` is still reported last.
        var unstable = false
        if (checks.stableMs > 0 && !settled) {
            val m0 = m.boundsPx
            val t0 = t.boundsPx
            device.sleepMs(checks.stableMs)
            windows = device.windows()
            m = resolve(snap, match, windows)
            t = if (target === match) m else resolve(snap, target, windows)
            unstable = m.boundsPx != m0 || t.boundsPx != t0
        }

        val screen = device.screen()
        val screenRect = IntRect(0, 0, screen.widthPx, screen.heightPx)
        val subject = describe(snap, target)

        // 9.2 reason precedence: off-screen, not-visible, zero-size, disabled, keyboard-covering,
        // system-alert, obscured, unstable.
        if (checks.onScreen && isOffScreen(t, screenRect)) {
            throw notInteractable(
                "off-screen",
                "$subject is not on screen (it is scrolled out of its container or outside the screen). Scroll it into view first.",
                snap, target, t,
            )
        }
        if (checks.visible) {
            if (!t.visible) throw notInteractable("not-visible", "$subject is not visible to the user.", snap, target, t)
            if (t.boundsPx.isEmpty) throw notInteractable("zero-size", "$subject has zero size.", snap, target, t)
        }
        if (checks.enabled) {
            val disabled = when {
                t.node == null -> null
                !t.node.enabled -> t.node
                else -> t.ancestors.firstOrNull { !it.enabled }
            }
            if (disabled != null) {
                val by = if (disabled === t.node) "" else " (its ancestor ${describeLive(disabled)} is disabled)"
                throw notInteractable("disabled", "$subject is disabled$by.", snap, target, t)
            }
        }

        val (xPx, yPx) = actionPoint(m, offset, screenRect, screen.density.toDouble()) ?: throw notInteractable(
            "off-screen",
            "${describe(snap, match)} has no on-screen part to act on" +
                (if (offset != null) " at offset (${fmt(offset.first)}, ${fmt(offset.second)})" else "") + ". Scroll it into view first.",
            snap, target, t,
        )
        val density = screen.density.toDouble()
        val pointDip = linkedMapOf<String, Any?>("x" to round2(xPx / density), "y" to round2(yPx / density))

        if (checks.unobscured) checkUnobscured(snap, target, t, windows, xPx, yPx, pointDip, subject)

        if (unstable) {
            throw notInteractable(
                "unstable",
                "$subject moved during the ${checks.stableMs} ms stability check (still animating or the layout is changing).",
                snap, target, t,
            )
        }

        val actedOn = if (target === match) null else linkedMapOf<String, Any?>(
            "nodeId" to target.id,
            "role" to target.role,
            "nativeType" to target.fingerprint.nativeType,
            "path" to target.path,
        )
        return PreparedAction(xPx, yPx, round2(xPx / density), round2(yPx / density), actedOn, matchOf(snap, match))
    }

    /**
     * The `Match` for [n] (protocol.md 10.1): its snapshot node without `children` but with
     * `childCount`, its path, the number of children of its parent (1 for the root) and its
     * ancestors from the root, which action results always carry.
     */
    private fun matchOf(snap: CachedSnapshot, n: CachedNode): Map<String, Any?> {
        val node = LinkedHashMap<String, Any?>()
        for ((k, v) in n.json) if (k != "children") node[k] = v
        node["childCount"] = (n.json["children"] as? List<*>)?.size ?: 0
        val siblings = snap.parentOf(n)?.let { (it.json["children"] as? List<*>)?.size } ?: 1
        val ancestors = ArrayList<Map<String, Any?>>()
        var a = snap.parentOf(n)
        while (a != null) {
            ancestors.add(
                linkedMapOf(
                    "role" to a.role,
                    "nativeType" to a.fingerprint.nativeType,
                    "testId" to a.json["testId"],
                    "name" to a.json["name"],
                    "index" to (a.path.lastOrNull() ?: 0),
                ),
            )
            a = snap.parentOf(a)
        }
        ancestors.reverse()
        return linkedMapOf("node" to node, "path" to n.path, "siblingCount" to siblings, "ancestors" to ancestors)
    }

    // ---- lookup and re-resolution (7.2) ---------------------------------------------------------

    /** Finds the snapshot and node a NodeRef names, or answers `stale-snapshot` / `invalid-request`. */
    fun lookup(ref: Params, param: String): Pair<CachedSnapshot, CachedNode> {
        val snapshotId = ref.requireString("snapshotId")
        val nodeId = ref.requireString("nodeId")
        val prefix = snapshotId.substringBefore('.', "")
        if (!SNAPSHOT_ID.matches(snapshotId)) {
            throw ProtocolError.invalid("$param.snapshotId", "'$snapshotId' is not a snapshot ID (expected <instanceId>.s-<n>).")
        }
        if (prefix != instanceId) {
            throw ProtocolError(
                "stale-snapshot",
                "Snapshot $snapshotId comes from another agent process ($prefix); this agent is $instanceId, so the agent restarted. Take a new snapshot.",
                true,
                linkedMapOf("snapshotId" to snapshotId, "instanceId" to instanceId),
            )
        }
        val snap = cache.get(snapshotId) ?: throw ProtocolError(
            "stale-snapshot",
            "Snapshot $snapshotId is no longer cached (the agent keeps the last ${cache.retain}: ${cache.ids().joinToString().ifEmpty { "none" }}). Take a new snapshot or find the element again.",
            true,
            linkedMapOf("snapshotId" to snapshotId, "retained" to cache.ids()),
        )
        val node = snap.node(nodeId) ?: throw ProtocolError.invalid(
            "$param.nodeId",
            "Snapshot $snapshotId has no node '$nodeId' (it has n0..n${snap.nodes.size - 1}).",
        )
        return snap to node
    }

    /** The node an action's checks run on: the nearest actionable ancestor of a non-actionable node (9.2). */
    fun retarget(snap: CachedSnapshot, n: CachedNode): CachedNode {
        if (n.role !in RETARGETED_ROLES || n.clickable) return n
        var a = snap.parentOf(n)
        while (a != null) {
            if (a.role in RoleMapper.ACTIONABLE || a.clickable) return a
            a = snap.parentOf(a)
        }
        return n
    }

    /** Looks the node up again; `stale-node` if it is gone or its fingerprint changed (7.2). */
    fun resolve(snap: CachedSnapshot, e: CachedNode, windows: List<A11yWindow>): LiveNode {
        when (e.kind) {
            CachedKind.SCREEN -> {
                val s = device.screen()
                return LiveNode(e, null, IntRect(0, 0, s.widthPx, s.heightPx), true, null)
            }
            CachedKind.WINDOW -> {
                val w = windows.firstOrNull { it.id == e.windowId } ?: throw gone(snap, e, "its window closed")
                val actual = e.fingerprint.copy(name = w.title?.takeIf { it.isNotEmpty() })
                if (actual != e.fingerprint) throw changed(snap, e, actual)
                return LiveNode(e, null, w.boundsPx, !w.boundsPx.isEmpty, w)
            }
            CachedKind.VIEW -> {
                val n = e.node ?: throw IllegalStateException("view node ${e.id} has no native reference")
                if (!n.refresh()) throw gone(snap, e, "its view was removed or its window closed")
                val w = windows.firstOrNull { it.id == n.windowId } ?: throw gone(snap, e, "its window is no longer on screen")
                val actual = TreeBuilder.fingerprintOf(n, e.parentRole)
                if (actual != e.fingerprint) throw changed(snap, e, actual)
                return LiveNode(e, n, n.boundsPx, n.visibleToUser, w)
            }
        }
    }

    private fun gone(snap: CachedSnapshot, e: CachedNode, why: String) = ProtocolError(
        "stale-node",
        "Node ${e.id} from snapshot ${snap.snapshotId} no longer exists ($why). Re-find the element.",
        true,
        linkedMapOf("snapshotId" to snap.snapshotId, "nodeId" to e.id, "expected" to e.fingerprint.toJson(), "actual" to null),
    )

    private fun changed(snap: CachedSnapshot, e: CachedNode, actual: Fingerprint): ProtocolError {
        val diff = e.fingerprint.firstDifference(actual) ?: "its fingerprint changed"
        val recycled = e.fingerprint.role == actual.role && e.fingerprint.nativeType == actual.nativeType
        return ProtocolError(
            "stale-node",
            "Node ${e.id} from snapshot ${snap.snapshotId} now shows different content ($diff)" +
                (if (recycled) ", probably a recycled list row" else "") + ". Re-find the element.",
            true,
            linkedMapOf("snapshotId" to snap.snapshotId, "nodeId" to e.id, "expected" to e.fingerprint.toJson(), "actual" to actual.toJson()),
        )
    }

    // ---- checks (9.2) -------------------------------------------------------------------------

    /**
     * `off-screen`: clipped by a scrollable ancestor (Android reports such nodes as not visible to
     * the user, or with bounds outside the ancestor's), or outside the screen.
     */
    private fun isOffScreen(t: LiveNode, screenRect: IntRect): Boolean {
        val r = t.boundsPx
        if (t.node != null) {
            val scroller = t.ancestors.firstOrNull { it.scrollable }
            if (scroller != null && (!t.visible || !scroller.boundsPx.contains(r))) return true
        }
        return !r.isEmpty && !r.intersects(screenRect)
    }

    /**
     * The action point in device pixels: [offset] (DIP) from the matched node's top-left, or the
     * centre of its on-screen part. Null when that point is not on the screen.
     */
    private fun actionPoint(m: LiveNode, offset: Pair<Double, Double>?, screenRect: IntRect, density: Double): Pair<Double, Double>? {
        val b = m.boundsPx
        if (offset != null) {
            val x = b.left + offset.first * density
            val y = b.top + offset.second * density
            return if (screenRect.containsPoint(x, y)) x to y else null
        }
        val on = b.intersect(screenRect) ?: return null
        if (on.isEmpty) return null
        return (on.left + on.right) / 2.0 to (on.top + on.bottom) / 2.0
    }

    /** `keyboard-covering`, `system-alert` and `obscured` at the action point (9.2, Android column). */
    private fun checkUnobscured(
        snap: CachedSnapshot,
        target: CachedNode,
        t: LiveNode,
        windows: List<A11yWindow>,
        x: Double,
        y: Double,
        pointDip: Map<String, Any?>,
        subject: String,
    ) {
        val own = t.window ?: return // the synthetic screen node: nothing can cover "the screen"
        val at = "(${fmt(pointDip["x"] as Double)}, ${fmt(pointDip["y"] as Double)})"

        // keyboard-covering: P inside an IME window drawn above the target's window.
        val ime = windows.firstOrNull { it.kind == WindowKind.INPUT_METHOD && it.id != own.id && it.layer > own.layer && it.boundsPx.containsPoint(x, y) }
        if (ime != null) {
            throw notInteractable(
                "keyboard-covering",
                "$subject is covered by the on-screen keyboard at $at. Hide the keyboard first.",
                snap, target, t, linkedMapOf("point" to pointDip, "window" to windowJson(ime)),
            )
        }

        // (a) The topmost window at P must be the target's window.
        val top = windows.sortedByDescending { it.layer }.firstOrNull {
            it.kind != WindowKind.MAGNIFICATION_OVERLAY && !it.boundsPx.isEmpty && it.boundsPx.containsPoint(x, y)
        }
        if (top != null && top.id != own.id) {
            val pkg = top.root?.packageName
            val alert = top.kind == WindowKind.APPLICATION && pkg != null && pkg in TreeBuilder.SYSTEM_UI_PACKAGES
            val what = describeWindow(top, pkg)
            throw notInteractable(
                if (alert) "system-alert" else "obscured",
                if (alert) "$subject is behind a system dialog ($what) at $at. Accept or dismiss it first."
                else "$subject is covered at $at by another window ($what).",
                snap, target, t, linkedMapOf("point" to pointDip, "window" to windowJson(top, pkg)),
            )
        }

        // (b) Within the window, the last-drawn clickable or focusable node at P must be the
        // target, its descendant or its ancestor. Views without accessibility nodes are invisible
        // here (known false negative, protocol.md risk R4).
        if (t.node == null) return
        val root = own.root ?: return
        val hit = topmostInteractiveAt(root, x, y) ?: return
        val (node, path) = hit
        val ok = node.isSameNode(t.node) ||
            path.any { it.isSameNode(t.node) } ||
            t.ancestors.any { it.isSameNode(node) }
        if (!ok) {
            throw notInteractable(
                "obscured",
                "$subject is covered at $at by ${describeLive(node)}, which would receive the tap.",
                snap, target, t, linkedMapOf("point" to pointDip, "by" to liveJson(node)),
            )
        }
    }

    /**
     * The last-drawn visible, clickable or focusable node whose bounds contain the point, with its
     * ancestors (root first). Walks back to front (children by `getDrawingOrder()`, stable), and
     * only into nodes that contain the point: accessibility bounds are clipped to the parent.
     */
    private fun topmostInteractiveAt(root: A11yNode, x: Double, y: Double): Pair<A11yNode, List<A11yNode>>? {
        var best: Pair<A11yNode, List<A11yNode>>? = null
        fun walk(n: A11yNode, path: List<A11yNode>, depth: Int) {
            if (depth > LiveNode.MAX_DEPTH || !n.boundsPx.containsPoint(x, y)) return
            if (n.visibleToUser && (n.clickable || n.focusable)) best = n to path
            val count = n.childCount
            if (count == 0) return
            val kids = ArrayList<A11yNode>(count)
            for (i in 0 until count) n.child(i)?.let { kids.add(it) }
            kids.sortBy { it.drawingOrder }
            val next = path + n
            for (k in kids) walk(k, next, depth + 1)
        }
        walk(root, emptyList(), 0)
        return best
    }

    // ---- errors and descriptions --------------------------------------------------------------

    private fun notInteractable(
        reason: String,
        message: String,
        snap: CachedSnapshot,
        target: CachedNode,
        t: LiveNode,
        extra: Map<String, Any?> = emptyMap(),
    ): ProtocolError {
        val d = linkedMapOf<String, Any?>("reason" to reason, "snapshotId" to snap.snapshotId, "nodeId" to target.id)
        d["bounds"] = dipRect(t.boundsPx)
        d.putAll(extra)
        return ProtocolError("not-interactable", message, true, d)
    }

    private fun describe(snap: CachedSnapshot, e: CachedNode): String {
        val name = e.fingerprint.name ?: e.fingerprint.text
        return "Node ${e.id} (${e.role}${if (name != null) " \"$name\"" else ""}) from snapshot ${snap.snapshotId}"
    }

    private fun describeLive(n: A11yNode): String {
        val (name, text) = TreeBuilder.nameAndText(n)
        val label = name ?: text
        val id = n.viewId?.takeIf { it.isNotEmpty() }
        return (n.className ?: TreeBuilder.DEFAULT_CLASS) +
            (if (label != null) " \"$label\"" else "") +
            (if (id != null) " ($id)" else "")
    }

    private fun liveJson(n: A11yNode): Map<String, Any?> {
        val (name, _) = TreeBuilder.nameAndText(n)
        return linkedMapOf(
            "nativeType" to (n.className ?: TreeBuilder.DEFAULT_CLASS),
            "name" to name,
            "testId" to n.viewId?.takeIf { it.isNotEmpty() },
            "bounds" to dipRect(n.boundsPx),
        )
    }

    private fun describeWindow(w: A11yWindow, pkg: String?): String {
        val title = w.title?.takeIf { it.isNotEmpty() }
        return listOfNotNull(title?.let { "\"$it\"" }, pkg, "window ${w.id}").joinToString(", ")
    }

    private fun windowJson(w: A11yWindow, pkg: String? = w.root?.packageName): Map<String, Any?> = linkedMapOf(
        "windowId" to w.id,
        "title" to w.title?.takeIf { it.isNotEmpty() },
        "package" to pkg,
    )

    private fun dipRect(px: IntRect): Map<String, Any?> {
        val d = device.screen().density.toDouble()
        return linkedMapOf(
            "x" to round2(px.left / d),
            "y" to round2(px.top / d),
            "width" to round2(px.width.coerceAtLeast(0) / d),
            "height" to round2(px.height.coerceAtLeast(0) / d),
        )
    }

    private fun fmt(d: Double): String = Json.write(round2(d))

    companion object {
        /** Roles retargeted to their nearest actionable ancestor before checks (9.2). */
        val RETARGETED_ROLES = setOf("text", "image", "generic", "heading")

        private val SNAPSHOT_ID = Regex("^[a-z2-7]{8}\\.s-[1-9][0-9]*$")
    }
}
