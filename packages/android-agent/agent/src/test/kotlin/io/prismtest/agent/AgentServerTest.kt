package io.prismtest.agent

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Real sockets on the JVM: exercises section 11 checks and keep-alive end to end. */
class AgentServerTest {
    private val token = "tok_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"
    private lateinit var server: AgentServer
    private var port = 0
    private val device = loginScreen()
    private val uncaught = AtomicReference<Throwable?>(null)
    private var previousHandler: Thread.UncaughtExceptionHandler? = null

    @Before
    fun setUp() {
        previousHandler = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { _, e -> uncaught.set(e) }
        server = AgentServer(0, token, Dispatcher(device, "k7q2xm4p", SilentLog()), SilentLog(), headerTimeoutMs = 400)
        port = server.start()
    }

    @After
    fun tearDown() {
        server.stop("test done")
        Thread.setDefaultUncaughtExceptionHandler(previousHandler)
        assertEquals("uncaught exception on a server thread", null, uncaught.get())
    }

    private fun post(body: String) =
        "POST /v1/command HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer $token\r\nContent-Length: ${body.toByteArray().size}\r\n\r\n$body"

    private fun health(): String = get("/v1/health", "Host: 127.0.0.1\r\nAuthorization: Bearer $token")

    private fun raw(request: String): String = Socket("127.0.0.1", port).use { s ->
        s.getOutputStream().write(request.toByteArray())
        s.getOutputStream().flush()
        val r = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
        val status = r.readLine()
        var length = 0
        while (true) {
            val line = r.readLine() ?: break
            if (line.isEmpty()) break
            if (line.startsWith("Content-Length:")) length = line.substringAfter(':').trim().toInt()
        }
        val body = CharArray(length)
        var read = 0
        while (read < length) {
            val n = r.read(body, read, length - read)
            if (n < 0) break
            read += n
        }
        status + "\n" + String(body, 0, read)
    }

    private fun get(path: String, headers: String) = raw("GET $path HTTP/1.1\r\n$headers\r\nConnection: close\r\n\r\n")

    @Test
    fun versionWithTokenAndLoopbackHost() {
        val r = get("/version", "Host: 127.0.0.1:52817\r\nAuthorization: Bearer $token")
        assertTrue(r, r.startsWith("HTTP/1.1 200"))
        assertTrue(r.contains("\"instanceId\":\"k7q2xm4p\""))
    }

    @Test
    fun rejectsMissingTokenOriginAndForeignHost() {
        assertTrue(get("/version", "Host: 127.0.0.1").startsWith("HTTP/1.1 401"))
        assertTrue(get("/version", "Host: 127.0.0.1\r\nAuthorization: Bearer nope").startsWith("HTTP/1.1 401"))
        assertTrue(get("/version", "Host: evil.example:7100\r\nAuthorization: Bearer $token").startsWith("HTTP/1.1 403"))
        assertTrue(get("/version", "Host: localhost\r\nOrigin: http://evil.example\r\nAuthorization: Bearer $token").startsWith("HTTP/1.1 403"))
    }

    @Test
    fun routesHealthCommandAndUnknownPaths() {
        val auth = "Host: localhost:7100\r\nAuthorization: Bearer $token"
        val health = get("/v1/health", auth)
        assertTrue(health.contains("\"ok\":true") && health.contains("\"running\":null"))
        assertTrue(get("/v2/command", auth).startsWith("HTTP/1.1 404"))
        assertTrue(get("/v1/command", auth).startsWith("HTTP/1.1 405"))
        val body = """{"v":"1.0","id":"r-1","cmd":"session.start","params":{}}"""
        val r = raw("POST /v1/command HTTP/1.1\r\n$auth\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body")
        assertTrue(r, r.startsWith("HTTP/1.1 200") && r.contains("\"session\":\"k7q2xm4p.sess-1\""))
    }

    @Test
    fun keepsTheConnectionAliveAcrossRequests() {
        Socket("127.0.0.1", port).use { s ->
            val out = s.getOutputStream()
            val input = s.getInputStream()
            repeat(3) {
                out.write("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer $token\r\n\r\n".toByteArray())
                out.flush()
                val head = StringBuilder()
                while (!head.endsWith("\r\n\r\n")) head.append(input.read().toChar())
                val len = Regex("Content-Length: (\\d+)").find(head)!!.groupValues[1].toInt()
                val body = ByteArray(len)
                var read = 0
                while (read < len) read += input.read(body, read, len - read)
                assertTrue(head.startsWith("HTTP/1.1 200"))
                assertEquals('}', String(body).last())
            }
        }
    }

    @Test
    fun survivesAHostThatDisconnectsMidCommand() {
        raw(post("""{"v":"1.0","id":"a","cmd":"session.start","params":{}}"""))
        val tap = """{"v":"1.0","id":"b","cmd":"action.tap","session":"k7q2xm4p.sess-1","params":{"target":{"point":{"x":1,"y":1}}}}"""
        repeat(3) {
            val gate = CountDownLatch(1)
            device.tapStarted = CountDownLatch(1)
            device.tapGate = gate
            val s = Socket("127.0.0.1", port)
            s.setSoLinger(true, 0) // close with RST, so the agent's write fails
            s.getOutputStream().write(post(tap).toByteArray())
            s.getOutputStream().flush()
            assertTrue("tap started", device.tapStarted.await(5, TimeUnit.SECONDS))
            s.close() // the host vanishes while the command runs
            gate.countDown() // now the agent finishes the tap and writes to a reset socket
            waitUntil("connection handler finished") { server.openConnections() == 0 }
        }
        device.tapGate = null
        val h = health()
        assertTrue(h, h.startsWith("HTTP/1.1 200") && h.contains("\"running\":null"))
    }

    @Test
    fun idleUnauthorisedConnectionsCannotLockTheHostOut() {
        val idle = (1..AgentServer.MAX_CONNECTIONS + 2).map { Socket("127.0.0.1", port) }
        waitUntil("all idle sockets accepted") { server.acceptedCount.get() == idle.size }
        val h = health() // must evict an idle connection rather than wait for its timeout
        assertTrue(h, h.startsWith("HTTP/1.1 200"))
        idle.forEach { it.close() }
    }

    @Test
    fun unauthorisedConnectionsTimeOutAndAreClosedAfterADenial() {
        Socket("127.0.0.1", port).use { s ->
            s.soTimeout = 3000
            assertEquals(-1, s.getInputStream().read()) // closed by the agent after headerTimeoutMs
        }
        Socket("127.0.0.1", port).use { s ->
            s.soTimeout = 3000
            s.getOutputStream().write("GET /version HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".toByteArray())
            val text = String(s.getInputStream().readBytes())
            assertTrue(text, text.startsWith("HTTP/1.1 401") && text.contains("Connection: close"))
            // The agent closed the connection: a second request gets no answer.
            try {
                s.getOutputStream().write("GET /version HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".toByteArray())
                assertEquals(-1, s.getInputStream().read())
            } catch (_: SocketException) {
            }
        }
    }

    @Test
    fun advertisesTheKeepAliveTimeout() {
        Socket("127.0.0.1", port).use { s ->
            s.getOutputStream().write("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer $token\r\n\r\n".toByteArray())
            val head = StringBuilder()
            val input = s.getInputStream()
            while (!head.endsWith("\r\n\r\n")) head.append(input.read().toChar())
            assertTrue(head.toString(), head.contains("Keep-Alive: timeout=120"))
        }
    }

    @Test
    fun stopIsIdempotentAndSafeBeforeStart() {
        val fresh = AgentServer(0, token, Dispatcher(loginScreen(), "k7q2xm4p", SilentLog()), SilentLog())
        fresh.stop("never started")
        fresh.stop("again")
        assertEquals("never started", fresh.stopReason)
    }
}
