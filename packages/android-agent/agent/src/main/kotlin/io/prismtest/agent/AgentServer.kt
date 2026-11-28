package io.prismtest.agent

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentLinkedDeque
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * The agent's HTTP/1.1 server (protocol.md 4.1, 11), on `java.net.ServerSocket` with no
 * third-party code. Binds 127.0.0.1 only. Connections are handled on a small thread pool; commands
 * are serialised by [Dispatcher].
 *
 * Robustness rules:
 * - No exception may escape a server thread: under instrumentation an uncaught exception kills
 *   the agent process. Every thread body catches `Throwable` and logs it.
 * - Unauthorised connections are cheap to drop. They get [HEADER_TIMEOUT_MS] (by default) to send their headers,
 *   are closed after a 401/403, and the oldest one is evicted when all slots are taken, so other
 *   apps on the device cannot lock the host out by opening idle connections. Only connections that
 *   have sent one authorised request get the long keep-alive timeout.
 */
class AgentServer(
    private val port: Int,
    token: String,
    private val dispatcher: Dispatcher,
    private val log: AgentLog,
    private val idleTimeoutMs: Long = 30 * 60_000L,
    private val headerTimeoutMs: Int = HEADER_TIMEOUT_MS,
) {
    private val tokenBytes = token.toByteArray(Charsets.UTF_8)
    private val connections = Executors.newCachedThreadPool { r -> Thread(r, "prism-http").apply { isDaemon = true } }
    private val slots = Semaphore(MAX_CONNECTIONS)

    /**
     * One accepted connection. [state] moves once, by compare-and-set, from [PENDING] to either
     * [AUTHORISED] (first authorised request) or [EVICTED] (dropped to free a slot), so eviction
     * and authorisation can never both win.
     */
    private class Conn(val socket: Socket) {
        val state = AtomicInteger(PENDING)
    }

    /** Connections that may still be pending (not yet authorised), oldest first. */
    private val pending = ConcurrentLinkedDeque<Conn>()
    private val stopped = CountDownLatch(1)
    private val stopping = AtomicBoolean(false)

    @Volatile private var server: ServerSocket? = null

    /** Accepted sockets so far (tests poll it instead of sleeping). */
    internal val acceptedCount = AtomicInteger(0)

    /** Connections whose handler has not finished yet, including any final response write. */
    internal fun openConnections(): Int = MAX_CONNECTIONS - slots.availablePermits()

    @Volatile private var lastRequestMs = System.currentTimeMillis()

    @Volatile var stopReason: String? = null
        private set

    /** Binds the socket and starts accepting. Returns the bound port. */
    fun start(): Int {
        check(!stopping.get()) { "AgentServer was stopped" }
        val s = ServerSocket()
        s.reuseAddress = true
        s.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 16)
        server = s
        Thread({ guarded("accept loop") { acceptLoop(s) } }, "prism-accept").apply { isDaemon = true }.start()
        Thread({ guarded("idle watch") { idleWatch() } }, "prism-idle").apply { isDaemon = true }.start()
        return s.localPort
    }

    /** Blocks until [stop] is called or the idle timeout fires. */
    fun awaitStop() = stopped.await()

    /** Stops once; safe to call from any thread, more than once, and before [start]. */
    fun stop(reason: String) {
        if (!stopping.compareAndSet(false, true)) return
        stopReason = reason
        log.info("Prism agent stopping: $reason")
        try {
            server?.close()
        } catch (_: IOException) {
        }
        connections.shutdownNow()
        dispatcher.shutdown()
        stopped.countDown()
    }

    private inline fun guarded(what: String, block: () -> Unit) {
        try {
            block()
        } catch (t: Throwable) {
            if (!stopping.get()) log.warn("Prism agent $what failed", t)
        }
    }

    private fun idleWatch() {
        while (!stopped.await(1, TimeUnit.SECONDS)) {
            if (System.currentTimeMillis() - lastRequestMs > idleTimeoutMs) {
                stop("no request for $idleTimeoutMs ms")
            }
        }
    }

    private fun acceptLoop(s: ServerSocket) {
        var failures = 0
        while (!s.isClosed && !stopping.get()) {
            val socket = try {
                s.accept().also { failures = 0 }
            } catch (e: IOException) {
                if (s.isClosed || stopping.get()) return
                failures++
                log.warn("accept failed ($failures in a row)", e)
                // Back off on persistent failures (for example file descriptor exhaustion).
                Thread.sleep(minOf(1000L, 50L shl minOf(failures, 5)))
                continue
            }
            guarded("connection setup") { admit(socket) }
            acceptedCount.incrementAndGet()
        }
    }

    private fun admit(socket: Socket) {
        if (!slots.tryAcquire()) {
            // All slots busy: evict the oldest connection that never authorised, then retry briefly.
            while (true) {
                val victim = pending.pollFirst() ?: break
                if (victim.state.compareAndSet(PENDING, EVICTED)) {
                    closeQuietly(victim.socket)
                    break
                }
            }
            if (!slots.tryAcquire(200, TimeUnit.MILLISECONDS)) {
                closeQuietly(socket)
                return
            }
        }
        val conn = Conn(socket)
        pending.addLast(conn)
        try {
            connections.execute {
                try {
                    serve(conn)
                } catch (e: IOException) {
                    // An evicted socket fails in getInputStream/setSoTimeout/read: that is expected
                    // and must stay quiet, or a flooding app could spam logcat.
                    if (conn.state.get() != EVICTED && !stopping.get()) log.warn("Prism agent connection failed", e)
                } catch (t: Throwable) {
                    if (!stopping.get()) log.warn("Prism agent connection failed", t)
                } finally {
                    pending.remove(conn)
                    closeQuietly(socket)
                    slots.release()
                }
            }
        } catch (t: Throwable) {
            pending.remove(conn)
            closeQuietly(socket)
            slots.release()
            throw t
        }
    }

    private fun serve(conn: Conn) {
        val s = conn.socket
        s.tcpNoDelay = true
        val input = BufferedInputStream(s.getInputStream())
        val output = BufferedOutputStream(s.getOutputStream())
        var authorised = false
        while (!stopping.get()) {
            s.soTimeout = if (authorised) KEEP_ALIVE_MS else headerTimeoutMs
            val head = try {
                HttpCodec.readHead(input) ?: return
            } catch (e: HttpError) {
                HttpCodec.writeResponse(output, e.status, ByteArray(0), keepAlive = false)
                return
            } catch (_: IOException) {
                return // timeout, reset or EOF mid-request
            }
            val denied = checkAccess(head)
            if (denied != null) {
                HttpCodec.writeResponse(output, denied, ByteArray(0), keepAlive = false)
                return
            }
            if (!authorised) {
                // Lost the race against eviction: the socket is already closed, so just stop.
                if (!conn.state.compareAndSet(PENDING, AUTHORISED)) return
                authorised = true
                pending.remove(conn)
            }
            lastRequestMs = System.currentTimeMillis()
            s.soTimeout = headerTimeoutMs
            val body = try {
                HttpCodec.readBody(input, head.contentLength)
            } catch (_: IOException) {
                return
            }
            val req = head.withBody(body)
            val keepAlive = req.keepAlive
            val (status, payload) = dispatch(req)
            try {
                HttpCodec.writeResponse(
                    output,
                    status,
                    payload,
                    gzip = HttpCodec.acceptsGzip(req),
                    keepAlive = keepAlive,
                    keepAliveSeconds = KEEP_ALIVE_MS / 1000,
                )
            } catch (_: IOException) {
                return // the host went away while we answered; the agent carries on
            }
            if (!keepAlive) return
        }
    }

    /** Section 11 checks. Returns the HTTP status to answer with, or null when the request may pass. */
    internal fun checkAccess(head: HttpHead): Int? {
        // Browsers always send Origin on cross-origin requests; the host never does.
        if (head.header("origin") != null) return 403
        if (!Security.hostAllowed(head.header("host"))) return 403
        if (!Security.tokenMatches(head.header("authorization"), tokenBytes)) return 401
        return null
    }

    /** Routes an authorised request. Returns status and body. */
    internal fun dispatch(req: HttpRequest): Pair<Int, ByteArray> = when (req.path) {
        "/version" -> if (req.method == "GET") 200 to json(dispatcher.versionBody()) else 405 to EMPTY
        "/v1/health" -> if (req.method == "GET") 200 to json(dispatcher.healthBody()) else 405 to EMPTY
        "/v1/command" -> if (req.method == "POST") 200 to json(dispatcher.handle(req.body)) else 405 to EMPTY
        // /v1/events and /v1/artifacts are not part of the P0-09 spike.
        else -> 404 to EMPTY
    }

    private fun json(m: Map<String, Any?>) = Json.write(m).toByteArray(Charsets.UTF_8)

    private fun closeQuietly(s: Socket) {
        try {
            s.close()
        } catch (_: IOException) {
        }
    }

    companion object {
        private val EMPTY = ByteArray(0)
        const val MAX_CONNECTIONS = 8
        private const val PENDING = 0
        private const val AUTHORISED = 1
        private const val EVICTED = 2

        /** Time an unauthorised connection gets to send its request line and headers, and any body. */
        const val HEADER_TIMEOUT_MS = 5_000

        /** Idle time allowed between requests on an authorised connection. */
        const val KEEP_ALIVE_MS = 120_000
    }
}
