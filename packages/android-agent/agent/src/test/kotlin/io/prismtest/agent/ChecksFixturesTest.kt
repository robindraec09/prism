package io.prismtest.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Runs the recorded `action.tap` node-target and checks exchanges in
 * `packages/android/src/fixtures/checks/` (P1-27) against the real [Dispatcher], so the agent and
 * the host's fixture tests (`checks-fixtures.test.ts`) stay in step.
 *
 * Each file names a fake screen and a change made after the first snapshot (`k7q2xm4p.s-1`), the
 * request, and the expected response. `timing` and the gesture's `durationMs` are fixed values in
 * the files. To re-record every response after a deliberate change, run the test with
 * `PRISM_WRITE_FIXTURES=1`, then `pnpm format` and review the diff.
 */
class ChecksFixturesTest {
    private val dir = File("../../android/src/fixtures/checks")

    private val screens: Map<String, () -> FakeDevice> = mapOf("login" to ::loginScreen, "checks" to ::checksScreen)

    private class Ctx(val device: FakeDevice, val treeGet: () -> Unit)

    private val changes: Map<String, (Ctx) -> Unit> = mapOf(
        "none" to { _ -> },
        "sign-in-removed" to { c -> c.device.view(2).alive = false },
        "row-recycled" to { c -> c.device.view(0, 0, 0).text = "Order #1057" },
        "four-more-snapshots" to { c -> repeat(4) { c.treeGet() } },
        "sign-in-hidden" to { c -> c.device.view(2).visibleToUser = false },
        "sign-in-zero-size" to { c -> c.device.view(2).boundsPx = IntRect(48, 1500, 48, 1644) },
        "form-disabled" to { c -> c.device.view().enabled = false },
        "keyboard-shown" to { c ->
            c.device.windowList = c.device.windowList + FakeWindow(
                id = 30, layer = 5, kind = WindowKind.INPUT_METHOD, title = null, boundsPx = IntRect(0, 1400, 1080, 2400),
                root = FakeNode(packageName = "com.google.android.inputmethod.latin"),
            )
        },
        "permission-dialog" to { c ->
            c.device.windowList = c.device.windowList + FakeWindow(
                id = 40, layer = 6, title = "Permission", boundsPx = IntRect(60, 1000, 1020, 1800),
                root = FakeNode(packageName = "com.google.android.permissioncontroller"),
            )
        },
        "cookie-banner" to { c ->
            val frame = c.device.view()
            frame.children = frame.children + FakeNode(
                className = "android.widget.Button", text = "Accept cookies", viewId = "com.example.shop:id/cookies",
                clickable = true, boundsPx = IntRect(0, 1400, 1080, 1800), drawingOrder = 5,
            )
        },
        "sign-in-moving" to { c ->
            val b = c.device.view(2)
            c.device.onSleep = { b.boundsPx = IntRect(48, 1520, 1032, 1664) }
        },
    )

    private fun files(): List<File> {
        val all = dir.listFiles { f -> f.name.endsWith(".json") }?.sortedBy { it.name }
        assertTrue("no fixtures in ${dir.absolutePath}", !all.isNullOrEmpty())
        return all!!
    }

    @Test
    fun everyFixtureMatchesTheAgent() {
        val write = System.getenv("PRISM_WRITE_FIXTURES") == "1"
        for (f in files()) {
            val fixture = Json.parse(f.readText()).obj()
            val device = screens.getValue(fixture["screen"] as String)()
            val d = Dispatcher(device, "k7q2xm4p", SilentLog())
            val session = call(d, "session.start", null)["result"].obj()["session"] as String
            assertEquals("${f.name}: session", "k7q2xm4p.sess-1", session)
            val treeGet = { assertEquals(true, call(d, "tree.get", session)["ok"]) }
            treeGet()
            changes.getValue(fixture["change"] as String)(Ctx(device, treeGet))

            val actual = normalise(d.handle(Json.write(fixture["request"]).toByteArray()))
            if (write) {
                val out = LinkedHashMap(fixture)
                out["response"] = actual
                f.writeText(Json.write(out) + "\n")
                continue
            }
            assertEquals("${f.name}: response", Json.write(fixture["response"]), Json.write(actual))
            if (actual["ok"] == true) assertEquals("${f.name}: one tap", 1, device.taps.size)
            else assertTrue("${f.name}: no tap", device.taps.isEmpty())
        }
    }

    @Test
    fun theFixturesCoverEveryReasonAndStaleness() {
        val outcomes = files().map { f ->
            val r = Json.parse(f.readText()).obj()["response"].obj()
            if (r["ok"] == true) "ok" else r["error"].obj().let { e -> (e["details"] as? Map<*, *>)?.get("reason") ?: e["code"] }
        }.toSet()
        val want = setOf(
            "ok", "stale-node", "stale-snapshot", "invalid-request", "off-screen", "not-visible", "zero-size", "disabled",
            "keyboard-covering", "system-alert", "obscured", "unstable",
        )
        assertEquals(want, outcomes)
    }

    private fun call(d: Dispatcher, cmd: String, session: String?): Map<String, Any?> {
        val req = linkedMapOf<String, Any?>("v" to "1.0", "id" to "setup", "cmd" to cmd, "params" to emptyMap<String, Any?>())
        if (session != null) req["session"] = session
        return d.handle(Json.write(req).toByteArray())
    }

    /** JSON round trip (the wire form), with the time-dependent values fixed. */
    private fun normalise(r: Map<String, Any?>): Map<String, Any?> {
        val m = LinkedHashMap(Json.parse(Json.write(r)).obj())
        m["timing"] = linkedMapOf("startedAt" to "2026-12-30T10:15:02.114Z", "durationMs" to 3)
        (m["result"] as? Map<*, *>)?.let {
            val result = LinkedHashMap(it.obj())
            if (result.containsKey("durationMs")) result["durationMs"] = 51
            m["result"] = result
        }
        return m
    }
}
