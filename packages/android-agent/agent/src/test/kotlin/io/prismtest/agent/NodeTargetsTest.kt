package io.prismtest.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Node targets on `action.tap`: the snapshot cache, re-resolution and every check (protocol.md 7.2, 9.2). */
class NodeTargetsTest {
    private val all = mapOf("visible" to true, "enabled" to true, "onScreen" to true, "unobscured" to true, "stableMs" to 0)

    private class Agent(val device: FakeDevice, val d: Dispatcher, val session: String)

    private fun agent(device: FakeDevice, settings: Map<String, Any?>? = null): Agent {
        val d = Dispatcher(device, "k7q2xm4p", SilentLog())
        val s = d.call("session.start", if (settings != null) mapOf("settings" to settings) else emptyMap())["result"].obj()["session"] as String
        return Agent(device, d, s)
    }

    private fun Dispatcher.call(cmd: String, params: Map<String, Any?> = emptyMap(), session: String? = null): Map<String, Any?> {
        val req = linkedMapOf<String, Any?>("v" to "1.0", "id" to "r-$cmd", "cmd" to cmd, "params" to params)
        if (session != null) req["session"] = session
        return handle(Json.write(req).toByteArray())
    }

    private fun Agent.treeGet(params: Map<String, Any?> = emptyMap()): String =
        d.call("tree.get", params, session)["result"].obj()["snapshotId"] as String

    private fun Agent.tap(snapshotId: String, nodeId: String, extra: Map<String, Any?> = mapOf("checks" to all)): Map<String, Any?> =
        d.call("action.tap", mapOf("target" to mapOf("node" to mapOf("snapshotId" to snapshotId, "nodeId" to nodeId))) + extra, session)

    private fun Map<String, Any?>.error() = this["error"].obj()

    private fun Map<String, Any?>.code() = error()["code"]

    private fun Map<String, Any?>.reason() = error()["details"].obj()["reason"]

    // ---- taps and retargeting ---------------------------------------------------------------

    @Test
    fun tapsTheCentreOfANodeTargetWithAllChecks() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        val r = a.tap(s, "n5")
        assertEquals(true, r["ok"])
        val result = r["result"].obj()
        assertEquals(mapOf("x" to 180.0, "y" to 524.0), result["at"])
        assertFalse(result.containsKey("actedOn")) // a button is its own target
        assertEquals(listOf(Triple(540f, 1572f, Dispatcher.TAP_DOWN_MS)), a.device.taps)
        assertTrue(a.device.view(2).refreshCount >= 1)
    }

    @Test
    fun theResultCarriesTheMatchedNodeAsTheSnapshotHoldsIt() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        val match = a.tap(s, "n5")["result"].obj()["match"].obj()
        val node = match["node"].obj()
        assertEquals("n5", node["id"])
        assertEquals("Sign in", node["name"])
        assertEquals(0, node["childCount"])
        assertFalse(node.containsKey("children"))
        assertEquals(listOf(0, 0, 2), match["path"])
        assertEquals(3, match["siblingCount"])
        assertEquals(
            listOf("screen" to 0, "window" to 0, "generic" to 0),
            match["ancestors"].list().map { it.obj()["role"] to it.obj()["index"] },
        )
    }

    @Test
    fun withoutChecksANodeTargetIsStillReResolvedButNotChecked() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.view(2).enabled = false
        assertEquals(true, a.tap(s, "n5", emptyMap())["ok"])
        a.device.view(2).alive = false
        assertEquals("stale-node", a.tap(s, "n5", emptyMap()).code())
        assertEquals(1, a.device.taps.size)
    }

    @Test
    fun aTextIsRetargetedToItsActionableAncestorAndTappedAtItsOwnCentre() {
        val a = agent(checksScreen())
        val s = a.treeGet()
        val r = a.tap(s, "n5") // "Order #1041" inside the clickable row n4
        assertEquals(true, r["ok"])
        val result = r["result"].obj()
        assertEquals(mapOf("nodeId" to "n4", "role" to "listitem", "nativeType" to "android.widget.LinearLayout", "path" to listOf(0, 0, 0, 0)), result["actedOn"])
        assertEquals(mapOf("x" to 108.0, "y" to 120.0), result["at"]) // centre of the text, not the row
        // match is the text the target named (for HEAL-1), actedOn the row the checks ran on.
        val match = result["match"].obj()
        assertEquals("n5", match["node"].obj()["id"])
        assertEquals(listOf(0, 0, 0, 0, 0), match["path"])
        assertEquals("listitem", match["ancestors"].list().last().obj()["role"])
    }

    @Test
    fun checksRunOnTheRetargetedNode() {
        val a = agent(checksScreen())
        val s = a.treeGet()
        a.device.view(0, 0).enabled = false // the row, not the text
        val r = a.tap(s, "n5")
        assertEquals("disabled", r.reason())
        assertEquals("n4", r.error()["details"].obj()["nodeId"])
    }

    @Test
    fun offsetIsRelativeToTheNodesTopLeft() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        val r = a.tap(s, "n5", mapOf("offset" to mapOf("x" to 10, "y" to 4)))
        assertEquals(mapOf("x" to 26.0, "y" to 504.0), r["result"].obj()["at"])
    }

    // ---- staleness (7.2) ----------------------------------------------------------------------

    @Test
    fun aRemovedNodeIsStale() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.view(2).alive = false
        val r = a.tap(s, "n5")
        assertEquals("stale-node", r.code())
        assertEquals(true, r.error()["retryable"])
        val d = r.error()["details"].obj()
        assertEquals("n5", d["nodeId"])
        assertNull(d["actual"])
        assertTrue(a.device.taps.isEmpty())
    }

    @Test
    fun aRecycledRowShowingOtherDataIsStale() {
        val a = agent(checksScreen())
        val s = a.treeGet()
        a.device.view(0, 0, 0).text = "Order #1057"
        val r = a.tap(s, "n5")
        assertEquals("stale-node", r.code())
        val d = r.error()["details"].obj()
        assertEquals("Order #1041", d["expected"].obj()["text"])
        assertEquals("Order #1057", d["actual"].obj()["text"])
        assertEquals("Node n5 from snapshot $s now shows different content (text \"Order #1041\" became \"Order #1057\"), probably a recycled list row. Re-find the element.", r.error()["message"])
    }

    @Test
    fun aNodeWhoseWindowClosedIsStale() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.windowList = emptyList()
        assertEquals("stale-node", a.tap(s, "n5").code())
        assertEquals("stale-node", a.tap(s, "n1").code()) // the window node itself
    }

    @Test
    fun evictedSnapshotsAreStale() {
        val a = agent(loginScreen())
        val first = a.treeGet()
        repeat(4) { a.treeGet() }
        val r = a.tap(first, "n5")
        assertEquals("stale-snapshot", r.code())
        assertEquals(true, r.error()["retryable"])
        assertEquals(listOf("k7q2xm4p.s-2", "k7q2xm4p.s-3", "k7q2xm4p.s-4", "k7q2xm4p.s-5"), r.error()["details"].obj()["retained"])
        assertEquals(true, a.tap("k7q2xm4p.s-2", "n5")["ok"])
    }

    @Test
    fun snapshotRetainIsASessionSetting() {
        val a = agent(loginScreen(), mapOf("snapshotRetain" to 1))
        val first = a.treeGet()
        val second = a.treeGet()
        assertEquals("stale-snapshot", a.tap(first, "n5").code())
        assertEquals(true, a.tap(second, "n5")["ok"])
        val d = Dispatcher(loginScreen(), "k7q2xm4p", SilentLog())
        val tooMany = d.call("session.start", mapOf("settings" to mapOf("snapshotRetain" to SnapshotCache.MAX_RETAIN + 1)))
        assertEquals("invalid-request", tooMany.code())
        assertEquals("settings.snapshotRetain", tooMany.error()["details"].obj()["param"])
        assertEquals("invalid-request", d.call("session.start", mapOf("settings" to mapOf("snapshotRetain" to 0))).code())
    }

    @Test
    fun snapshotsFromAnotherProcessOrAnEndedSessionAreStale() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        val other = a.tap("zzzzzzzz.s-1", "n5")
        assertEquals("stale-snapshot", other.code())
        assertEquals("k7q2xm4p", other.error()["details"].obj()["instanceId"])
        val s2 = a.d.call("session.start", mapOf("replace" to true))["result"].obj()["session"] as String
        val r = a.d.call("action.tap", mapOf("target" to mapOf("node" to mapOf("snapshotId" to s, "nodeId" to "n5"))), s2)
        assertEquals("stale-snapshot", r.code())
    }

    @Test
    fun malformedNodeRefsAreInvalidRequests() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        val unknown = a.tap(s, "n99")
        assertEquals("invalid-request", unknown.code())
        assertEquals("target.node.nodeId", unknown.error()["details"].obj()["param"])
        val bad = a.tap("s-1", "n5")
        assertEquals("target.node.snapshotId", bad.error()["details"].obj()["param"])
        val within = a.tap(s, "n5", mapOf("checks" to mapOf("within" to mapOf("snapshotId" to s, "nodeId" to "n1"))))
        assertEquals("invalid-request", within.code())
        assertEquals("checks.within", within.error()["details"].obj()["param"])
        val slow = a.tap(s, "n5", mapOf("checks" to mapOf("stableMs" to ChecksSpec.MAX_STABLE_MS + 1)))
        assertEquals("checks.stableMs", slow.error()["details"].obj()["param"])
        val two = a.d.call("action.tap", mapOf("target" to mapOf("node" to mapOf("snapshotId" to s, "nodeId" to "n5"), "point" to mapOf("x" to 1, "y" to 1))), a.session)
        assertEquals("invalid-request", two.code())
        assertTrue(a.device.taps.isEmpty())
    }

    // ---- each check (9.2) ---------------------------------------------------------------------

    @Test
    fun offScreenWhenScrolledOutOfItsContainer() {
        val a = agent(checksScreen())
        val s = a.treeGet()
        val r = a.tap(s, "n6", mapOf("checks" to mapOf("onScreen" to true)))
        assertEquals("not-interactable", r.code())
        assertEquals("off-screen", r.reason())
        assertEquals(true, r.error()["retryable"])
    }

    @Test
    fun offScreenWhenOutsideTheScreen() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.view(2).boundsPx = IntRect(48, 2500, 1032, 2644)
        assertEquals("off-screen", a.tap(s, "n5", mapOf("checks" to mapOf("onScreen" to true))).reason())
    }

    @Test
    fun aNodeWithNoOnScreenPartIsNeverTappedEvenWithoutChecks() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.view(2).boundsPx = IntRect(48, 2500, 1032, 2644)
        assertEquals("off-screen", a.tap(s, "n5", emptyMap()).reason())
        assertEquals("off-screen", a.tap(s, "n5", mapOf("offset" to mapOf("x" to 0, "y" to -2000))).reason())
        assertTrue(a.device.taps.isEmpty())
    }

    @Test
    fun notVisible() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.view(2).visibleToUser = false
        assertEquals("not-visible", a.tap(s, "n5", mapOf("checks" to mapOf("visible" to true))).reason())
    }

    @Test
    fun zeroSize() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.view(2).boundsPx = IntRect(48, 1500, 48, 1644)
        assertEquals("zero-size", a.tap(s, "n5", mapOf("checks" to mapOf("visible" to true))).reason())
    }

    @Test
    fun disabledItselfOrThroughAnAncestor() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.view(2).enabled = false
        assertEquals("disabled", a.tap(s, "n5", mapOf("checks" to mapOf("enabled" to true))).reason())
        a.device.view(2).enabled = true
        a.device.view().enabled = false // the FrameLayout holding the button
        val r = a.tap(s, "n5", mapOf("checks" to mapOf("enabled" to true)))
        assertEquals("disabled", r.reason())
        assertTrue(r.error()["message"].toString().contains("ancestor android.widget.FrameLayout is disabled"))
    }

    @Test
    fun keyboardCovering() {
        val device = loginScreen()
        val ime = FakeWindow(id = 30, layer = 5, kind = WindowKind.INPUT_METHOD, title = "Gboard", boundsPx = IntRect(0, 1400, 1080, 2400), root = FakeNode(packageName = "com.google.android.inputmethod.latin"))
        val a = agent(device)
        val s = a.treeGet()
        device.windowList = device.windowList + ime
        val r = a.tap(s, "n5", mapOf("checks" to mapOf("unobscured" to true)))
        assertEquals("keyboard-covering", r.reason())
        assertEquals(30, r.error()["details"].obj()["window"].obj()["windowId"])
        assertEquals(mapOf("x" to 180.0, "y" to 524.0), r.error()["details"].obj()["point"])
    }

    @Test
    fun systemAlertForAPermissionDialog() {
        val device = loginScreen()
        val perm = FakeWindow(id = 40, layer = 6, title = "Allow Shop to send notifications?", boundsPx = IntRect(60, 1000, 1020, 1800), root = FakeNode(packageName = "com.google.android.permissioncontroller"))
        val a = agent(device)
        val s = a.treeGet()
        device.windowList = device.windowList + perm
        val r = a.tap(s, "n5", mapOf("checks" to mapOf("unobscured" to true)))
        assertEquals("system-alert", r.reason())
        assertEquals("com.google.android.permissioncontroller", r.error()["details"].obj()["window"].obj()["package"])
    }

    @Test
    fun obscuredByAnotherAppWindow() {
        val device = loginScreen()
        val bubble = FakeWindow(id = 41, layer = 7, title = "Chat head", boundsPx = IntRect(0, 1400, 600, 1700), root = FakeNode(packageName = "com.example.chat"))
        val a = agent(device)
        val s = a.treeGet()
        device.windowList = device.windowList + bubble
        assertEquals("obscured", a.tap(s, "n5", mapOf("checks" to mapOf("unobscured" to true))).reason())
    }

    @Test
    fun obscuredByAClickableViewDrawnOverTheTarget() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        val banner = FakeNode(className = "android.widget.Button", text = "Accept cookies", clickable = true, boundsPx = IntRect(0, 1400, 1080, 1800), drawingOrder = 5)
        val frame = a.device.view()
        frame.children = frame.children + banner
        val r = a.tap(s, "n5", mapOf("checks" to mapOf("unobscured" to true)))
        assertEquals("obscured", r.reason())
        assertEquals("Accept cookies", r.error()["details"].obj()["by"].obj()["name"])
        assertTrue(a.device.taps.isEmpty())
    }

    @Test
    fun aNonInteractiveOverlayOrOneDrawnBelowDoesNotObscure() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        val frame = a.device.view()
        val decor = FakeNode(className = "android.view.View", boundsPx = IntRect(0, 1400, 1080, 1800), drawingOrder = 5) // not clickable
        val below = FakeNode(className = "android.widget.Button", text = "Behind", clickable = true, boundsPx = IntRect(0, 1400, 1080, 1800), drawingOrder = -1)
        frame.children = listOf(below) + frame.children + decor
        assertEquals(true, a.tap(s, "n5", mapOf("checks" to all))["ok"])
    }

    @Test
    fun aClickableDescendantOrAncestorAtThePointIsTheTarget() {
        val a = agent(checksScreen())
        // Descendant: the row's text is clickable itself, so the hit test finds the text when
        // the row is the target. Still the same control.
        val text = a.device.view(0, 0, 0)
        a.device.view(0, 0).children = listOf(FakeNode(className = "android.widget.TextView", text = "Order #1041", clickable = true, boundsPx = text.boundsPx))
        // Ancestor: a switch that is not clickable itself, in a clickable settings row; the hit
        // test finds the row when the switch is the target.
        val switch = FakeNode(className = "android.widget.Switch", checkable = true, boundsPx = IntRect(900, 1500, 1032, 1644))
        val row = FakeNode(className = "android.widget.LinearLayout", clickable = true, boundsPx = IntRect(0, 1450, 1080, 1700), children = listOf(switch))
        a.device.view(1).children = listOf(row)
        val s = a.treeGet()
        assertEquals(true, a.tap(s, "n4", mapOf("checks" to all))["ok"]) // the row, hit: its text
        assertEquals("switch", a.d.call("tree.get", session = a.session).let { flatten(it["result"].obj()["root"].obj()).first { n -> n["id"] == "n10" }["role"] })
        assertEquals(true, a.tap(s, "n10", mapOf("checks" to all))["ok"]) // the switch, hit: its row
        assertEquals(2, a.device.taps.size)
    }

    @Test
    fun unstableWhenTheNodeMovesDuringStableMs() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.onSleep = { a.device.view(2).boundsPx = IntRect(48, 1520, 1032, 1664) }
        val r = a.tap(s, "n5", mapOf("checks" to mapOf("stableMs" to 50)))
        assertEquals("unstable", r.reason())
        assertEquals(listOf(50L), a.device.sleeps)
        assertTrue(a.device.taps.isEmpty())
    }

    @Test
    fun stableNodesPassAndASettledActionSkipsTheSecondSample() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        assertEquals(true, a.tap(s, "n5", mapOf("checks" to mapOf("stableMs" to 50)))["ok"])
        assertEquals(listOf(50L), a.device.sleeps)
        a.device.onSleep = { a.device.view(2).boundsPx = IntRect(48, 1520, 1032, 1664) }
        val settled = a.tap(s, "n5", mapOf("checks" to mapOf("stableMs" to 50), "settle" to mapOf("maxWaitMs" to 200, "quietMs" to 50)))
        assertEquals(true, settled["ok"])
        assertEquals(true, settled["result"].obj()["idle"].obj()["settled"])
        assertEquals(listOf(50L), a.device.sleeps) // no second sample after settled: true
        a.device.idleResult = false
        val notSettled = a.tap(s, "n5", mapOf("checks" to mapOf("stableMs" to 50), "settle" to mapOf("maxWaitMs" to 200, "quietMs" to 50)))
        assertEquals("unstable", notSettled.reason())
    }

    @Test
    fun theNodeVanishingDuringStableMsIsStaleNotUnstable() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        a.device.onSleep = { a.device.view(2).alive = false }
        assertEquals("stale-node", a.tap(s, "n5", mapOf("checks" to mapOf("stableMs" to 50))).code())
    }

    @Test
    fun reasonsFollowThePrecedenceOrder() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        val b = a.device.view(2)
        val perm = FakeWindow(id = 40, layer = 6, boundsPx = IntRect(0, 0, 1080, 2400), root = FakeNode(packageName = "com.android.permissioncontroller"))
        val ime = FakeWindow(id = 30, layer = 5, kind = WindowKind.INPUT_METHOD, boundsPx = IntRect(0, 1400, 1080, 2400), root = FakeNode())
        a.device.windowList = a.device.windowList + ime + perm
        a.device.onSleep = { b.boundsPx = IntRect(b.boundsPx.left, b.boundsPx.top + 1, b.boundsPx.right, b.boundsPx.bottom + 1) }
        b.enabled = false
        b.visibleToUser = false
        val checks = mapOf("checks" to all + ("stableMs" to 50))
        assertEquals("not-visible", a.tap(s, "n5", checks).reason())
        b.visibleToUser = true
        assertEquals("disabled", a.tap(s, "n5", checks).reason())
        b.enabled = true
        assertEquals("keyboard-covering", a.tap(s, "n5", checks).reason())
        a.device.windowList = a.device.windowList - ime
        assertEquals("system-alert", a.tap(s, "n5", checks).reason())
        a.device.windowList = a.device.windowList - perm
        assertEquals("unstable", a.tap(s, "n5", checks).reason())
        a.device.onSleep = null
        assertEquals(true, a.tap(s, "n5", checks)["ok"])
        assertEquals(1, a.device.taps.size)
    }

    @Test
    fun theScreenAndWindowNodesCanBeTapped() {
        val a = agent(loginScreen())
        val s = a.treeGet()
        assertEquals(mapOf("x" to 180.0, "y" to 400.0), a.tap(s, "n0")["result"].obj()["at"])
        assertEquals(true, a.tap(s, "n1")["ok"])
    }
}
