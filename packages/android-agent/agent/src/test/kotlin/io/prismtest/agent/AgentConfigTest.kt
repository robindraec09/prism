package io.prismtest.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentConfigTest {
    private val token = "Zm9vYmFyYmF6cXV4MDEyMzQ1Njc4OWFiY2RlZmdoaWo"

    private fun parse(vararg pairs: Pair<String, String>): AgentConfig {
        val args = mapOf(*pairs)
        return AgentConfig.parse { args[it] }
    }

    @Test
    fun usesDefaults() {
        val c = parse("prismToken" to token)
        assertEquals(token, c.token)
        assertEquals(ProtocolInfo.DEFAULT_PORT, c.port)
        assertEquals(30 * 60_000L, c.idleTimeoutMs)
    }

    @Test
    fun readsPortAndIdleTimeout() {
        val c = parse("prismToken" to token, "prismPort" to "7200", "prismIdleTimeoutMs" to "60000")
        assertEquals(7200, c.port)
        assertEquals(60_000L, c.idleTimeoutMs)
    }

    @Test
    fun rejectsMissingOrShortTokenWithoutEchoingIt() {
        assertThrows(IllegalArgumentException::class.java) { parse() }
        val short = "abcdefghijklmnopqrstuvwxyz01234" // 31 characters
        val e = assertThrows(IllegalArgumentException::class.java) { parse("prismToken" to short) }
        assertTrue(e.message!!.contains("prismToken"))
        assertFalse(e.message!!.contains(short))
    }

    @Test
    fun rejectsBadNumbers() {
        for (bad in listOf("0", "65536", "-1", "x", "")) {
            val e = assertThrows(IllegalArgumentException::class.java) { parse("prismToken" to token, "prismPort" to bad) }
            assertTrue(e.message!!.contains("prismPort"))
        }
        for (bad in listOf("0", "-5", "1.5")) {
            val e = assertThrows(IllegalArgumentException::class.java) {
                parse("prismToken" to token, "prismIdleTimeoutMs" to bad)
            }
            assertTrue(e.message!!.contains("prismIdleTimeoutMs"))
        }
    }

    @Test
    fun toStringMasksTheToken() {
        assertFalse(parse("prismToken" to token).toString().contains(token))
    }

    @Test
    fun readyLineMatchesProtocol() {
        assertEquals("PRISM_AGENT_READY port=7100 instance=k7q2xm4p protocol=1.0.0", AgentLines.ready(7100, "k7q2xm4p"))
    }

    @Test
    fun failedLineIsOneLineAndMasksTheToken() {
        val line = AgentLines.failed("bind failed\n  for $token\tagain $token", token)
        assertEquals("PRISM_AGENT_FAILED bind failed for *** again ***", line)
        assertEquals("PRISM_AGENT_FAILED unknown error", AgentLines.failed(null, null))
        assertEquals("PRISM_AGENT_FAILED unknown error", AgentLines.failed(" \n", token))
        assertEquals("PRISM_AGENT_FAILED ".length + 300, AgentLines.failed("x".repeat(1000), null).length)
    }
}
