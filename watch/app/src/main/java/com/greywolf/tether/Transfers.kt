package com.greywolf.tether

import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Binary picture transfers (PROTOCOL.md §5), byte-compatible with web/protocol.js.
 *   Relay frame:  [0x01][n][n bytes route id][12-byte IV][AES-GCM ciphertext+tag]   (sealed with TetherCrypto.sealBin)
 *   Chunk (sealed plaintext): [16-byte transfer id][u32 BE index][u32 BE total][data]
 * Pure JVM, no Android classes.
 */
object Transfers {
    const val BIN_MAGIC = 0x01
    const val CHUNK_BYTES = 64 * 1024
    const val MAX_TRANSFER_BYTES = 8 * 1024 * 1024
    private val rng = SecureRandom()

    class Chunk(val xfer: String, val index: Int, val total: Int, val data: ByteArray)
    class Meta(val xfer: String, val size: Int, val sha256: String, val chunks: Int)
    class Done(val meta: Meta, val bytes: ByteArray)
    class Prepared(val meta: Meta, val chunks: List<ByteArray>)

    fun randomXfer(): String { val b = ByteArray(16); rng.nextBytes(b); return TetherCrypto.hex(b) }
    fun sha256Hex(b: ByteArray): String = TetherCrypto.hex(MessageDigest.getInstance("SHA-256").digest(b))

    private fun unhex(h: String): ByteArray = ByteArray(h.length / 2) { i -> h.substring(i * 2, i * 2 + 2).toInt(16).toByte() }

    fun makeChunk(xfer: String, index: Int, total: Int, data: ByteArray, off: Int = 0, len: Int = data.size): ByteArray {
        val bb = ByteBuffer.allocate(24 + len)
        bb.put(unhex(xfer)); bb.putInt(index); bb.putInt(total); bb.put(data, off, len)
        return bb.array()
    }

    fun parseChunk(b: ByteArray): Chunk {
        require(b.size >= 24) { "short chunk" }
        val bb = ByteBuffer.wrap(b)
        val id = ByteArray(16); bb.get(id)
        val index = bb.int; val total = bb.int
        return Chunk(TetherCrypto.hex(id), index, total, b.copyOfRange(24, b.size))
    }

    fun prepare(bytes: ByteArray, xfer: String = randomXfer()): Prepared {
        val total = maxOf(1, (bytes.size + CHUNK_BYTES - 1) / CHUNK_BYTES)
        val chunks = (0 until total).map { i ->
            val off = i * CHUNK_BYTES
            makeChunk(xfer, i, total, bytes, off, minOf(CHUNK_BYTES, bytes.size - off).coerceAtLeast(0))
        }
        return Prepared(Meta(xfer, bytes.size, sha256Hex(bytes), total), chunks)
    }

    /** Wrap a sealed body (iv+ct) in the relay header. */
    fun frame(route: String, sealed: ByteArray): ByteArray {
        val r = route.toByteArray(Charsets.US_ASCII)
        require(r.size <= 64)
        val out = ByteArray(2 + r.size + sealed.size)
        out[0] = BIN_MAGIC.toByte(); out[1] = r.size.toByte()
        System.arraycopy(r, 0, out, 2, r.size); System.arraycopy(sealed, 0, out, 2 + r.size, sealed.size)
        return out
    }

    /** Split a relay binary frame: (route, sealed body) or null. */
    fun unframe(b: ByteArray): Pair<String, ByteArray>? {
        if (b.size < 30 || (b[0].toInt() and 0xFF) != BIN_MAGIC) return null
        val n = b[1].toInt() and 0xFF
        if (n > 64 || b.size < 2 + n + 28) return null
        return String(b, 2, n, Charsets.US_ASCII) to b.copyOfRange(2 + n, b.size)
    }

    /** Collects chunks into whole files; chunks may arrive before or after expect(). */
    class Reassembler(private val maxBytes: Int = MAX_TRANSFER_BYTES, private val timeoutMs: Long = 120_000, private val now: () -> Long = System::currentTimeMillis) {
        private class Entry(var meta: Meta?, val at: Long) { val parts = HashMap<Int, ByteArray>(); var total = 0; var bytes = 0 }
        private val x = HashMap<String, Entry>()

        fun expect(meta: Meta): Done? {
            gc()
            require(Regex("^[0-9a-f]{32}$").matches(meta.xfer)) { "bad transfer id" }
            require(meta.size in 0..maxBytes) { "too big" }
            require(meta.chunks in 1..(maxBytes / CHUNK_BYTES + 2)) { "bad chunk count" }
            val e = x.getOrPut(meta.xfer) { Entry(null, now()) }
            e.meta = meta; e.total = meta.chunks
            return check(meta.xfer, e)
        }

        fun add(plain: ByteArray): Done? {
            val c = parseChunk(plain)
            if (!x.containsKey(c.xfer) && x.size >= 16) gc(force = true)
            val e = x.getOrPut(c.xfer) { Entry(null, now()) }
            if (c.total < 1 || c.index !in 0 until c.total || (e.total != 0 && c.total != e.total)) return null
            e.total = c.total
            if (!e.parts.containsKey(c.index)) { e.parts[c.index] = c.data; e.bytes += c.data.size }
            if (e.bytes > maxBytes) { x.remove(c.xfer); return null }
            return check(c.xfer, e)
        }

        fun pending() = x.size
        fun drop(xfer: String) { x.remove(xfer) }

        private fun check(xfer: String, e: Entry): Done? {
            val m = e.meta ?: return null
            if (e.parts.size < e.total) return null
            x.remove(xfer)
            val out = ByteArray(e.bytes); var o = 0
            for (i in 0 until e.total) { val p = e.parts[i] ?: return null; System.arraycopy(p, 0, out, o, p.size); o += p.size }
            if (out.size != m.size || sha256Hex(out) != m.sha256) throw IllegalStateException("checksum")
            return Done(m, out)
        }

        private fun gc(force: Boolean = false) {
            val t = now()
            val it = x.entries.iterator()
            while (it.hasNext()) { val e = it.next().value; if (t - e.at > timeoutMs || (force && e.meta == null && t - e.at > 10_000)) it.remove() }
        }
    }
}
