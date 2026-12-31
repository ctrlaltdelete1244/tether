package com.greywolf.tether

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.util.Base64

/** Checks the Kotlin crypto against test/vectors/crypto-vectors.json, generated from web/protocol.js. */
class TetherCryptoTest {
    private val vectors: JSONObject by lazy {
        val path = System.getProperty("tether.vectors") ?: "../../test/vectors/crypto-vectors.json"
        JSONObject(File(path).readText())
    }

    @Test fun normalizeMatchesJs() {
        val arr = vectors.getJSONArray("normalize")
        for (i in 0 until arr.length()) {
            val o = arr.getJSONObject(i)
            val expected = if (o.isNull("normalized")) null else o.getString("normalized")
            assertEquals("normalize(${o.getString("input")})", expected, TetherCrypto.normalize(o.getString("input")))
        }
    }

    @Test fun deriveKeysMatchesJs() {
        val arr = vectors.getJSONArray("vectors")
        for (i in 0 until arr.length()) {
            val v = arr.getJSONObject(i)
            val k = TetherCrypto.deriveKeys(v.getString("code"))
            assertEquals(v.getString("normalized"), k.code)
            assertEquals(v.getString("roomId"), k.roomId)
            assertEquals(v.getString("encKeyHex"), TetherCrypto.hex(k.encKey))
        }
    }

    @Test fun sealMatchesJsAndOpensJsFrames() {
        val arr = vectors.getJSONArray("vectors")
        for (i in 0 until arr.length()) {
            val v = arr.getJSONObject(i)
            val key = TetherCrypto.deriveKeys(v.getString("code")).encKey
            val iv = Base64.getDecoder().decode(v.getString("ivB64"))
            val f = TetherCrypto.seal(key, v.getString("role"), v.getString("plaintext"), iv)
            assertEquals(v.getString("ctB64"), f.ctB64)
            assertEquals(v.getString("plaintext"), TetherCrypto.open(key, v.getString("role"), v.getString("ivB64"), v.getString("ctB64")))
        }
    }

    @Test fun wrongRoleOrKeyIsRejected() {
        val v = vectors.getJSONArray("vectors").getJSONObject(0)
        val key = TetherCrypto.deriveKeys(v.getString("code")).encKey
        val otherRole = if (v.getString("role") == "watch") "client" else "watch"
        try { TetherCrypto.open(key, otherRole, v.getString("ivB64"), v.getString("ctB64")); fail("AAD must bind the sender role") } catch (e: Exception) { }
        val wrong = TetherCrypto.deriveKeys("ZZZZ-ZZZZ-ZZZZ").encKey
        try { TetherCrypto.open(wrong, v.getString("role"), v.getString("ivB64"), v.getString("ctB64")); fail("wrong key must fail") } catch (e: Exception) { }
    }

    @Test fun generatedCodesAreValid() {
        repeat(200) {
            val c = TetherCrypto.generateCode()
            assertEquals(12, c.length)
            assertEquals(c, TetherCrypto.normalize(c))
        }
        assertEquals("7K2M-9QXA-4TPD", TetherCrypto.format("7k2m9qxa4tpd"))
        assertNull(TetherCrypto.normalize(null))
        val a = TetherCrypto.seal(ByteArray(32), "watch", "x"); val b = TetherCrypto.seal(ByteArray(32), "watch", "x")
        assertTrue("random IV per frame", a.ivB64 != b.ivB64)
    }
}
