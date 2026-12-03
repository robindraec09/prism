package io.prismtest.agent

import android.app.Activity
import android.app.Instrumentation
import android.app.UiAutomation
import android.os.Bundle
import android.util.Log

/**
 * Entry point: a plain [Instrumentation], declared in this APK's own manifest with
 * `targetPackage` = this package. No JUnit, no androidx.test (docs/design/android-agent.md,
 * "Licences"). The host starts it with (protocol.md 4.3):
 *
 * ```
 * adb shell am instrument -w -e prismPort 7100 -e prismToken <token> \
 *   io.prismtest.agent/io.prismtest.agent.PrismInstrumentation
 * ```
 *
 * Lifecycle:
 * - [onCreate] runs on the process main thread while the process is being bound. It must return
 *   quickly, so it only stores the arguments and calls [start], which runs [onStart] on a new
 *   instrumentation thread. (`UiAutomation` itself does not need the main thread: since API 26
 *   it delivers callbacks on its own `HandlerThread`.)
 * - [onStart] must block for as long as the agent serves: the instrumentation ends when it calls
 *   [finish], and `am instrument -w` waits exactly that long. It connects `UiAutomation`, binds
 *   the server, prints the ready line and waits until the server stops (idle timeout,
 *   protocol.md 11.6). It then calls [finish] with [Activity.RESULT_OK] and
 *   `Prism agent stopped: <reason>`; `finish` disconnects `UiAutomation`, and the system then
 *   kills the process. `am force-stop io.prismtest.agent` kills it at any time.
 * - Only a failure **before** the ready line prints `PRISM_AGENT_FAILED <reason>` (never the
 *   token) and finishes with [Activity.RESULT_CANCELED] (protocol.md 4.3 step 5). Once the ready
 *   line is out, every ending is a normal stopped result.
 */
class PrismInstrumentation : Instrumentation() {
    private var arguments: Bundle = Bundle()

    @Volatile private var server: AgentServer? = null

    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        this.arguments = arguments ?: Bundle()
        start()
    }

    override fun onStart() {
        super.onStart()
        val s = try {
            startServing()
        } catch (t: Throwable) {
            server?.stop("start-up failed")
            val line = AgentLines.failed(t.message ?: t.javaClass.simpleName, arguments.getString(AgentConfig.ARG_TOKEN))
            // Log the line, not the throwable: an exception message could hold the token.
            LogcatLog.warn(line, null)
            finish(Activity.RESULT_CANCELED, streamResult(line))
            return
        }
        val reason = try {
            s.awaitStop()
            s.stopReason ?: "stopped"
        } catch (t: Throwable) {
            // After the ready line: still a normal stopped result, never PRISM_AGENT_FAILED.
            // Only the class name is reported, since a message could hold the token.
            s.stop("agent error ${t.javaClass.simpleName}")
            "agent error ${t.javaClass.simpleName}"
        }
        LogcatLog.info("Prism agent stopped: $reason")
        finish(Activity.RESULT_OK, streamResult("Prism agent stopped: $reason"))
    }

    override fun onDestroy() {
        server?.stop("instrumentation destroyed")
        super.onDestroy()
    }

    /**
     * Start-up, up to and including the ready line. Throws if anything fails before the ready
     * line was sent; the caller then reports `PRISM_AGENT_FAILED`.
     */
    private fun startServing(): AgentServer {
        val config = AgentConfig.parse { arguments.getString(it) }
        // Null when the instrumentation was not started by `am instrument` (no UiAutomation
        // connection was handed to the process). A plain Instrumentation gets the same connection
        // as AndroidJUnitRunner did: the runner class plays no part in it.
        val uiAutomation: UiAutomation = getUiAutomation(UI_AUTOMATION_FLAGS)
            ?: throw IllegalStateException("UiAutomation is not available; start the agent with am instrument")
        val device = UiAutomationDevice(uiAutomation, context)
        val dispatcher = Dispatcher(device, log = LogcatLog)
        val s = AgentServer(config.port, config.token, dispatcher, LogcatLog, config.idleTimeoutMs)
        server = s
        val boundPort = s.start()

        // The token is never logged or printed.
        val ready = AgentLines.ready(boundPort, dispatcher.instanceId)
        LogcatLog.info(ready)
        sendStatus(0, streamResult(ready))
        return s
    }

    private fun streamResult(line: String) = Bundle().apply { putString(Instrumentation.REPORT_KEY_STREAMRESULT, "$line\n") }

    private object LogcatLog : AgentLog {
        override fun info(msg: String) {
            Log.i(TAG, msg)
        }

        override fun warn(msg: String, t: Throwable?) {
            Log.w(TAG, msg, t)
        }
    }

    private companion object {
        const val TAG = "PrismAgent"

        /** Keep TalkBack and other services running alongside the agent. */
        const val UI_AUTOMATION_FLAGS = UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES
    }
}
