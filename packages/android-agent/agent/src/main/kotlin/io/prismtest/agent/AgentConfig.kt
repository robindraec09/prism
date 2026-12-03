package io.prismtest.agent

/**
 * The agent's instrumentation arguments (protocol.md 4.3, Decision D4). Plain Kotlin with no
 * `android.*` imports, so JVM unit tests cover the parsing; [PrismInstrumentation] passes
 * `Bundle::getString` as [parse]'s lookup.
 */
class AgentConfig(val token: String, val port: Int, val idleTimeoutMs: Long) {
    /** Never prints the token. */
    override fun toString(): String = "AgentConfig(port=$port, idleTimeoutMs=$idleTimeoutMs, token=***)"

    companion object {
        const val ARG_TOKEN = "prismToken"
        const val ARG_PORT = "prismPort"
        const val ARG_IDLE_TIMEOUT_MS = "prismIdleTimeoutMs"
        const val MIN_TOKEN_LENGTH = 32
        const val DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000L

        /**
         * Reads the arguments through [arg]. Throws [IllegalArgumentException] for a missing or
         * short token and for malformed numbers. The message never contains the token.
         */
        fun parse(arg: (String) -> String?): AgentConfig {
            val token = arg(ARG_TOKEN)
            require(token != null && token.length >= MIN_TOKEN_LENGTH) {
                "missing or short instrumentation argument $ARG_TOKEN (need at least $MIN_TOKEN_LENGTH characters)"
            }
            val port = arg(ARG_PORT)?.let { raw ->
                raw.toIntOrNull()?.takeIf { it in 1..65535 }
                    ?: throw IllegalArgumentException("invalid $ARG_PORT ${quote(raw)} (need 1..65535)")
            } ?: ProtocolInfo.DEFAULT_PORT
            val idle = arg(ARG_IDLE_TIMEOUT_MS)?.let { raw ->
                raw.toLongOrNull()?.takeIf { it >= 1 }
                    ?: throw IllegalArgumentException("invalid $ARG_IDLE_TIMEOUT_MS ${quote(raw)} (need a positive integer)")
            } ?: DEFAULT_IDLE_TIMEOUT_MS
            return AgentConfig(token, port, idle)
        }

        /** Quotes a short prefix of a bad value; arguments other than the token are not secret. */
        private fun quote(raw: String): String = "\"" + raw.take(20) + "\""
    }
}

/** The lines the agent prints to the instrumentation output (protocol.md 4.3, steps 2 and 5). */
object AgentLines {
    /** Step 2: the host waits for this line, then forwards the port. */
    fun ready(port: Int, instanceId: String): String =
        "PRISM_AGENT_READY port=$port instance=$instanceId protocol=${ProtocolInfo.PROTOCOL_FULL}"

    /**
     * Step 5: printed instead of [ready] when the agent cannot start. The reason is reduced to one
     * line of at most 300 characters, and every occurrence of [token] (when known) becomes `***`,
     * so an exception message can never leak it.
     */
    fun failed(reason: String?, token: String?): String {
        var text = (reason ?: "unknown error").replace(Regex("\\s+"), " ").trim()
        if (!token.isNullOrEmpty()) text = text.replace(token, "***")
        if (text.isEmpty()) text = "unknown error"
        return "PRISM_AGENT_FAILED " + text.take(300)
    }
}
