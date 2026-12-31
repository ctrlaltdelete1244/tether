package com.greywolf.tether

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/** Binary picture frames + chunking vs test/vectors/crypto-vectors.json (made by web/protocol.js). */
class TransfersTest {
    private val vectors: JSONObject by lazy {
        JSONObject(File(System.getProperty("tether.vectors") ?: "../../test/vectors/crypto-vectors.json").readText())
    }
    private fun unhex(h: String) = ByteArray(h.length / 2) { h.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

    @Test fun binFramesMatchJs() {
        val arr = vectors.getJSONArray("bin")
        for (i in 0 until arr.length()) {
            val v = arr.getJSONObject(i)
            val k = TetherCrypto.deriveKeys(v.getString("code"))
            val chunk = Transfers.makeChunk(v.getString("xfer"), v.getInt("index"), v.getInt("total"), unhex(v.getString("dataHex")))
            assertEquals(v.getString("chunkHex"), TetherCrypto.hex(chunk))
            val frame = unhex(v.getString("frameHex"))
            val (route, sealed) = Transfers.unframe(frame)!!
            assertEquals(v.getString("route"), route)
            // Kotlin seals the same bytes as JS with the same IV…
            val mine = Transfers.frame(route, TetherCrypto.sealBin(k.encKey, v.getString("role"), chunk, sealed.copyOfRange(0, 12)))
            assertEquals(v.getString("frameHex"), TetherCrypto.hex(mine))
            // …and opens JS frames
            val plain = TetherCrypto.openBin(k.encKey, v.getString("role"), sealed)
            val c = Transfers.parseChunk(plain)
            assertEquals(v.getString("xfer"), c.xfer); assertEquals(v.getInt("index"), c.index); assertEquals(v.getInt("total"), c.total)
            assertEquals(v.getString("dataHex"), TetherCrypto.hex(c.data))
            // wrong role is rejected (AAD binds the sender)
            val other = if (v.getString("role") == "watch") "client" else "watch"
            try { TetherCrypto.openBin(k.encKey, other, sealed); fail("role not bound") } catch (e: Exception) { }
        }
    }

    @Test fun transferMatchesJsChunkingAndHash() {
        val t = vectors.getJSONObject("transfer")
        val bytes = ByteArray(t.getInt("size")) { ((it * 7 + 3) and 255).toByte() }
        val p = Transfers.prepare(bytes)
        assertEquals(t.getInt("chunks"), p.meta.chunks); assertEquals(t.getString("sha256"), p.meta.sha256)
        val re = Transfers.Reassembler()
        assertNull(re.add(p.chunks[2])); assertNull(re.add(p.chunks[0]))
        assertNull(re.expect(p.meta))
        assertNull(re.add(p.chunks[0])) // duplicate
        val done = re.add(p.chunks[1])!!
        assertArrayEquals(bytes, done.bytes)
        assertEquals(0, re.pending())
    }

    @Test fun reassemblerRejectsBadData() {
        val bytes = ByteArray(1000) { it.toByte() }
        val p = Transfers.prepare(bytes)
        val re = Transfers.Reassembler()
        re.expect(Transfers.Meta(p.meta.xfer, p.meta.size, "0".repeat(64), p.meta.chunks))
        try { re.add(p.chunks[0]); fail("bad checksum accepted") } catch (e: IllegalStateException) { }
        try { Transfers.Reassembler(maxBytes = 100).expect(p.meta); fail("size cap") } catch (e: IllegalArgumentException) { }
        try { re.expect(Transfers.Meta("nothex", 1, "", 1)); fail("bad id") } catch (e: IllegalArgumentException) { }
        assertNull(Transfers.unframe(byteArrayOf(2, 0, 1, 2, 3)))
        assertTrue(Transfers.frame("c_x", ByteArray(28)).size == 2 + 3 + 28)
    }
}
