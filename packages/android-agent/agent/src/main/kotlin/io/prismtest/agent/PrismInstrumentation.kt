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
 * - [onCreate] runs on the process main thread. It only stores the arguments and calls [start],
 *   which runs [onStart] on a new instrumentation thread. The main thread must stay free:
 *   `UiAutomation` delivers its connection callback and accessibility events on the main looper,
 *   so connecting from the main thread would block until the connection times out.
 * - [onStart] connects `UiAutomation`, binds the server, prints the ready line and blocks until
 *   the server stops (idle timeout, protocol.md 11.6). `am instrument -w` keeps waiting meanwhile.
 *   It then calls [finish], which disconnects `UiAutomation` and ends the instrumentation; the
 *   system then kills the process. `am force-stop io.prismtest.agent` kills it at any time.
 * - If start-up fails, [onStart] prints `PRISM_AGENT_FAILED <reason>` (never the token) as the
 *   stream result and finishes with [Activity.RESULT_CANCELED].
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
        val results = Bundle()
        val code = try {
            val reason = serve()
            results.putString(Instrumentation.REPORT_KEY_STREAMRESULT, "Prism agent stopped: $reason\n")
            Activity.RESULT_OK
        } catch (t: Throwable) {
            val line = AgentLines.failed(t.message ?: t.javaClass.simpleName, arguments.getString(AgentConfig.ARG_TOKEN))
            // Log the line, not the throwable: an exception message could hold the token.
            LogcatLog.warn(line, null)
            results.putString(Instrumentation.REPORT_KEY_STREAMRESULT, "$line\n")
            Activity.RESULT_CANCELED
        }
        finish(code, results)
    }

    override fun onDestroy() {
        server?.stop("instrumentation destroyed")
        super.onDestroy()
    }

    /** Serves until the server stops; returns the stop reason. Throws if start-up fails. */
    private fun serve(): String {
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
        sendStatus(0, Bundle().apply { putString(Instrumentation.REPORT_KEY_STREAMRESULT, "$ready\n") })

        s.awaitStop()
        val reason = s.stopReason ?: "stopped"
        LogcatLog.info("Prism agent stopped: $reason")
        return reason
    }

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
