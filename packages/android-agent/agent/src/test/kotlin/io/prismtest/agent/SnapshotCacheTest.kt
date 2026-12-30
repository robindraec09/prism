package io.prismtest.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class SnapshotCacheTest {
    private fun snap(n: Int) = CachedSnapshot("k7q2xm4p.s-$n", emptyList())

    @Test
    fun keepsTheLastRetainSnapshotsAndEvictsTheOldest() {
        val c = SnapshotCache()
        (1..5).forEach { c.put(snap(it)) }
        assertEquals(listOf("k7q2xm4p.s-2", "k7q2xm4p.s-3", "k7q2xm4p.s-4", "k7q2xm4p.s-5"), c.ids())
        assertNull(c.get("k7q2xm4p.s-1"))
        assertEquals("k7q2xm4p.s-5", c.get("k7q2xm4p.s-5")?.snapshotId)
    }

    @Test
    fun loweringRetainTrimsAtOnceAndClearEmpties() {
        val c = SnapshotCache()
        (1..4).forEach { c.put(snap(it)) }
        c.retain = 1
        assertEquals(listOf("k7q2xm4p.s-4"), c.ids())
        c.clear()
        assertEquals(emptyList<String>(), c.ids())
    }

    @Test
    fun aSnapshotCapturedBeforeAClearIsNotCached() {
        val c = SnapshotCache()
        c.put(snap(1))
        val gen = c.generation // a tree.get starts
        c.clear() // session.stop or session.start { replace: true } on the server thread
        assertFalse(c.put(snap(2), gen))
        assertEquals(emptyList<String>(), c.ids())
        assertTrue(c.put(snap(3), c.generation))
        assertEquals(listOf("k7q2xm4p.s-3"), c.ids())
    }

    @Test(expected = IllegalArgumentException::class)
    fun retainOutsideItsRangeIsRefused() {
        SnapshotCache().retain = SnapshotCache.MAX_RETAIN + 1
    }

    @Test
    fun treeBuilderRecordsEveryEmittedNodeWithPathParentAndFingerprint() {
        val device = checksScreen()
        val b = TreeBuilder(TreeOptions(), device.screenInfo)
        val root = b.build(device.windowList)
        val json = flatten(root)
        assertEquals(json.map { it["id"] }, b.cached.map { it.id })
        val s = CachedSnapshot("k7q2xm4p.s-1", b.cached)

        val screen = s.node("n0")!!
        assertEquals(CachedKind.SCREEN, screen.kind)
        assertEquals(emptyList<Int>(), screen.path)
        assertEquals(-1, screen.parent)

        val window = s.node("n1")!!
        assertEquals(CachedKind.WINDOW, window.kind)
        assertEquals(12, window.windowId)
        assertEquals(Fingerprint("window", null, "prism.Window", null, "Shop"), window.fingerprint)

        // Row 1's text: screen > window > root > list > row 1 > text.
        val text = s.node("n5")!!
        assertEquals(listOf(0, 0, 0, 0, 0), text.path)
        assertEquals(Fingerprint("text", null, "android.widget.TextView", "Order #1041", "Order #1041"), text.fingerprint)
        assertSame(device.view(0, 0, 0), text.node)
        assertEquals("listitem", s.parentOf(text)!!.role)
        assertEquals("listitem", text.parentRole)
        assertTrue(s.parentOf(text)!!.clickable)

        // Every cached node carries the fingerprint fields of its JSON node.
        for ((c, j) in b.cached.zip(json)) {
            assertEquals(j["role"], c.fingerprint.role)
            assertEquals(j["testId"], c.fingerprint.testId)
            assertEquals(j["nativeType"], c.fingerprint.nativeType)
            assertEquals(j["text"], c.fingerprint.text)
            assertEquals(j["name"], c.fingerprint.name)
        }
        // The pay button's path counts only emitted siblings.
        assertEquals(listOf(0, 0, 1, 0), s.node("n9")!!.path)
    }

    @Test
    fun pathsSkipNodesThatFiltersDrop() {
        val device = checksScreen()
        val b = TreeBuilder(TreeOptions(visibleOnly = true), device.screenInfo)
        val json = flatten(b.build(device.windowList))
        assertEquals(json.map { it["id"] }, b.cached.map { it.id })
        val pay = b.cached.first { it.fingerprint.text == "Pay" }
        assertEquals(listOf(0, 0, 1, 0), pay.path)
        assertTrue(b.cached.none { it.fingerprint.text == "Order #1057" })
    }

    @Test
    fun liveFingerprintMatchesTheCapturedOne() {
        val device = checksScreen()
        val b = TreeBuilder(TreeOptions(), device.screenInfo)
        b.build(device.windowList)
        for (c in b.cached.filter { it.kind == CachedKind.VIEW }) {
            assertEquals(c.fingerprint, TreeBuilder.fingerprintOf(c.node!!, c.parentRole))
        }
    }

    @Test
    fun fingerprintDifferenceNamesTheFirstChangedField() {
        val a = Fingerprint("listitem", "id/row", "android.widget.LinearLayout", null, "Order #1041")
        assertEquals("name \"Order #1041\" became \"Order #1057\"", a.firstDifference(a.copy(name = "Order #1057")))
        assertEquals("role \"listitem\" became \"button\"", a.firstDifference(a.copy(role = "button", name = "x")))
        assertNull(a.firstDifference(a.copy()))
    }
}
