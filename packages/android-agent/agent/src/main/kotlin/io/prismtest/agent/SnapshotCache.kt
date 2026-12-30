package io.prismtest.agent

/**
 * The fields protocol.md 7.2 compares when a node target is re-resolved. Bounds are not part of
 * it: elements may move.
 */
data class Fingerprint(val role: String, val testId: String?, val nativeType: String, val text: String?, val name: String?) {
    fun toJson(): Map<String, Any?> = linkedMapOf(
        "role" to role,
        "testId" to testId,
        "nativeType" to nativeType,
        "text" to text,
        "name" to name,
    )

    /** The first field that differs from [other], for messages: `text "a" became "b"`. */
    fun firstDifference(other: Fingerprint): String? {
        fun q(s: String?) = if (s == null) "null" else "\"$s\""
        return when {
            role != other.role -> "role ${q(role)} became ${q(other.role)}"
            nativeType != other.nativeType -> "nativeType ${q(nativeType)} became ${q(other.nativeType)}"
            testId != other.testId -> "testId ${q(testId)} became ${q(other.testId)}"
            text != other.text -> "text ${q(text)} became ${q(other.text)}"
            name != other.name -> "name ${q(name)} became ${q(other.name)}"
            else -> null
        }
    }
}

/** What a cached node refers to on the device. */
enum class CachedKind { SCREEN, WINDOW, VIEW }

/**
 * One node of a retained snapshot (protocol.md 7.2): its native reference, the fingerprint and
 * bounds it had at capture, and its place in the tree (for retargeting and `actedOn.path`).
 */
class CachedNode(
    val id: String,
    /** Pre-order position in [CachedSnapshot.nodes]. */
    val index: Int,
    /** Index of the parent in [CachedSnapshot.nodes], or -1 for the root. */
    val parent: Int,
    /** Child-index path from the root (protocol.md 10.1); the root's path is empty. */
    val path: List<Int>,
    val kind: CachedKind,
    val fingerprint: Fingerprint,
    /** Role of the parent at capture; the role mapper's context rules need it (2.3). */
    val parentRole: String?,
    val clickable: Boolean,
    val boundsPx: IntRect,
    /** Window ID for windows and views; null for the screen. */
    val windowId: Int?,
    /** The `AccessibilityNodeInfo` adapter for views; null for synthetic nodes. */
    val node: A11yNode?,
    /**
     * The node as `tree.get` emitted it (with its `children`), for the action result's `match`
     * (protocol.md 7.1). Shares the maps of the response; nothing is copied.
     */
    val json: Map<String, Any?> = emptyMap(),
) {
    val role: String get() = fingerprint.role
}

/** The cached form of one snapshot (a `tree.get`, and from phase 1 an `element.find`). */
class CachedSnapshot(val snapshotId: String, val nodes: List<CachedNode>) {
    private val byId: Map<String, CachedNode> = nodes.associateBy { it.id }

    fun node(nodeId: String): CachedNode? = byId[nodeId]

    fun parentOf(n: CachedNode): CachedNode? = if (n.parent < 0) null else nodes[n.parent]
}

/**
 * Keeps the last [retain] snapshots (protocol.md 7.2, `session.start { settings: { snapshotRetain } }`,
 * default 4). Older snapshots are evicted; a node target that names one gets `stale-snapshot`.
 *
 * Thread-safe: the executor adds and reads snapshots, while `session.stop` clears the cache on a
 * server thread.
 */
class SnapshotCache(retain: Int = DEFAULT_RETAIN) {
    private val snapshots = ArrayDeque<CachedSnapshot>()

    @get:Synchronized @set:Synchronized
    var retain: Int = retain
        set(value) {
            require(value in 1..MAX_RETAIN) { "retain must be in 1..$MAX_RETAIN" }
            field = value
            trim()
        }

    /**
     * Incremented by every [clear]. A command reads it before it captures a snapshot and passes it
     * to [put], so a snapshot taken across a `session.stop` or `session.start { replace: true }`
     * never lands in the next session's cache.
     */
    @get:Synchronized
    var generation: Long = 0
        private set

    /**
     * Adds [s] unless the cache was cleared since [generation] was read (then [s] belongs to an
     * ended session and is dropped). Returns whether it was added.
     */
    @Synchronized
    fun put(s: CachedSnapshot, generation: Long = this.generation): Boolean {
        if (generation != this.generation) return false
        snapshots.addLast(s)
        trim()
        return true
    }

    @Synchronized
    fun get(snapshotId: String): CachedSnapshot? = snapshots.firstOrNull { it.snapshotId == snapshotId }

    @Synchronized
    fun ids(): List<String> = snapshots.map { it.snapshotId }

    @Synchronized
    fun clear() {
        snapshots.clear()
        generation++
    }

    private fun trim() {
        while (snapshots.size > retain) snapshots.removeFirst()
    }

    companion object {
        const val DEFAULT_RETAIN = 4

        /**
         * Upper bound for `snapshotRetain`. Each retained snapshot holds a native reference per
         * node (up to `maxNodes`, default 5,000), so the agent refuses larger values with
         * `invalid-request` instead of growing without bound.
         */
        const val MAX_RETAIN = 64
    }
}
