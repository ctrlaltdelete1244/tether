package com.greywolf.tether

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream

/** m-send-req encoding, checked byte by byte and by decoding it back with an independent mini parser. */
class MmsPduTest {
    private fun bytes(block: (ByteArrayOutputStream) -> Unit) = ByteArrayOutputStream().also(block).toByteArray().map { it.toInt() and 0xFF }

    @Test fun wspPrimitives() {
        assertEquals(listOf(0x00), bytes { MmsPdu.uintvar(it, 0) })
        assertEquals(listOf(0x7F), bytes { MmsPdu.uintvar(it, 127) })
        assertEquals(listOf(0x81, 0x00), bytes { MmsPdu.uintvar(it, 128) })
        assertEquals(listOf(0x83, 0xFF, 0x7F), bytes { MmsPdu.uintvar(it, 65535) })
        assertEquals(listOf(30), bytes { MmsPdu.valueLength(it, 30) })
        assertEquals(listOf(31, 0x81, 0x00), bytes { MmsPdu.valueLength(it, 128) })
        assertEquals(listOf(0x61, 0x62, 0x00), bytes { MmsPdu.textString(it, "ab") })
        assertEquals(listOf(0x7F, 0xC3, 0xA9, 0x00), bytes { MmsPdu.textString(it, "é") })
        assertEquals(listOf(0x02, 0x01, 0x00), bytes { MmsPdu.longInteger(it, 256) })
        assertEquals("+12185550142/TYPE=PLMN", MmsPdu.normalizeAddress("+1 (218) 555-0142"))
        assertEquals("2185550142/TYPE=PLMN", MmsPdu.normalizeAddress("218-555-0142"))
    }

    @Test fun headerBytesAreExact() {
        val pdu = MmsPdu.encodeSendReq(listOf("+12185550142"), null, listOf(MmsPdu.Part("image/jpeg", "a.jpg", byteArrayOf(1, 2, 3), "a")), "T1", date = 0x5F000000L)
        val head = pdu.take(52).map { it.toInt() and 0xFF }
        val expected = listOf(0x8C, 0x80, 0x98) + "T1".map { it.code } + listOf(0) + listOf(0x8D, 0x92, 0x85, 4, 0x5F, 0, 0, 0, 0x89, 1, 0x81, 0x97) +
            "+12185550142/TYPE=PLMN".map { it.code } + listOf(0, 0x8A, 0x80, 0x86, 0x81, 0x90, 0x81, 0x84)
        assertEquals(expected, head.take(expected.size))
    }

    // ---- independent decoder (test only) ----
    class Dec(val b: ByteArray) {
        var p = 0
        fun u8() = b[p++].toInt() and 0xFF
        fun uintvar(): Long { var v = 0L; while (true) { val x = u8(); v = (v shl 7) or (x and 0x7F).toLong(); if (x and 0x80 == 0) return v } }
        fun text(): String { if (u8() != 0x7F) p--; val s = p; while (b[p].toInt() != 0) p++; return String(b, s, p++ - s, Charsets.UTF_8) }
        fun valueLen(): Int { val x = u8(); return if (x < 31) x else uintvar().toInt() }
    }
    data class P(val ct: String, val params: Map<Int, String>, val headers: Map<Int, String>, val data: ByteArray)

    private val wk = mapOf(0x03 to "text/plain", 0x1D to "image/gif", 0x1E to "image/jpeg", 0x33 to "application/vnd.wap.multipart.related")
    private fun contentType(d: Dec, end: Int): Pair<String, Map<Int, String>> {
        val first = d.b[d.p].toInt() and 0xFF
        val ct = if (first >= 0x80) wk[d.u8() and 0x7F] ?: "?" else d.text()
        val params = HashMap<Int, String>()
        while (d.p < end) { val k = d.u8(); params[k] = if (k == MmsPdu.PARAM_CHARSET) d.u8().toString() else d.text() }
        return ct to params
    }

    private fun decode(pdu: ByteArray): Pair<Map<Int, List<String>>, List<P>> {
        val d = Dec(pdu); val h = HashMap<Int, MutableList<String>>()
        while (true) {
            val f = d.u8()
            when (f) {
                MmsPdu.H_MESSAGE_TYPE, MmsPdu.H_MMS_VERSION, MmsPdu.H_MESSAGE_CLASS, MmsPdu.H_DELIVERY_REPORT, MmsPdu.H_READ_REPORT -> h.getOrPut(f) { mutableListOf() } += d.u8().toString()
                MmsPdu.H_TRANSACTION_ID, MmsPdu.H_TO -> h.getOrPut(f) { mutableListOf() } += d.text()
                MmsPdu.H_DATE -> { val n = d.u8(); var v = 0L; repeat(n) { v = (v shl 8) or d.u8().toLong() }; h.getOrPut(f) { mutableListOf() } += v.toString() }
                MmsPdu.H_FROM -> { val n = d.valueLen(); h.getOrPut(f) { mutableListOf() } += d.u8().toString(); d.p += n - 1 }
                MmsPdu.H_CONTENT_TYPE -> {
                    val n = d.valueLen(); val (ct, params) = contentType(d, d.p + n)
                    h[f] = mutableListOf(ct, params[MmsPdu.PARAM_START] ?: "", params[MmsPdu.PARAM_TYPE] ?: ""); break
                }
                else -> throw AssertionError("unexpected header 0x" + Integer.toHexString(f))
            }
        }
        val parts = ArrayList<P>()
        repeat(d.uintvar().toInt()) {
            val hl = d.uintvar().toInt(); val dl = d.uintvar().toInt(); val hend = d.p + hl
            val ctLen = d.valueLen(); val (ct, params) = contentType(d, d.p + ctLen)
            val headers = HashMap<Int, String>()
            while (d.p < hend) { val k = d.u8(); headers[k] = if (k == MmsPdu.P_CONTENT_ID) { assertEquals(0x22, d.u8()); d.text() } else d.text() }
            parts += P(ct, params, headers, pdu.copyOfRange(d.p, d.p + dl)); d.p += dl
        }
        assertEquals("no trailing bytes", pdu.size, d.p)
        return h to parts
    }

    @Test fun picturePlusCaptionDecodesBack() {
        val gif = ByteArray(70_000) { (it % 251).toByte() }; gif[0] = 'G'.code.toByte()
        val jpg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 1, 2, 3)
        val pdu = MmsPdu.encodeSendReq(listOf("+1 218 555 0142"), "the robot 🤖", listOf(MmsPdu.Part("image/gif", "dance.gif", gif, "image0"), MmsPdu.Part("image/jpeg", "b.jpg", jpg, "image1")), "Tabc")
        val (h, parts) = decode(pdu)
        assertEquals(listOf("128"), h[MmsPdu.H_MESSAGE_TYPE]); assertEquals(listOf("146"), h[MmsPdu.H_MMS_VERSION])
        assertEquals(listOf("+12185550142/TYPE=PLMN"), h[MmsPdu.H_TO]); assertEquals(listOf("129"), h[MmsPdu.H_FROM])
        assertEquals(listOf("application/vnd.wap.multipart.related", "<smil>", "application/smil"), h[MmsPdu.H_CONTENT_TYPE])
        assertEquals(listOf("application/smil", "image/gif", "image/jpeg", "text/plain"), parts.map { it.ct })
        assertEquals("<smil>", parts[0].headers[MmsPdu.P_CONTENT_ID])
        val smil = String(parts[0].data)
        assertTrue(smil, smil.contains("<img src=\"dance.gif\"") && smil.contains("<img src=\"b.jpg\"") && smil.contains("<text src=\"text_0.txt\""))
        assertArrayEquals(gif, parts[1].data); assertEquals("dance.gif", parts[1].headers[MmsPdu.P_CONTENT_LOCATION]); assertEquals("<image0>", parts[1].headers[MmsPdu.P_CONTENT_ID])
        assertEquals("dance.gif", parts[1].params[MmsPdu.PARAM_NAME])
        assertArrayEquals(jpg, parts[2].data)
        assertEquals("the robot 🤖", String(parts[3].data, Charsets.UTF_8)); assertEquals("234", parts[3].params[MmsPdu.PARAM_CHARSET]) // 0xEA = UTF-8
    }

    @Test fun pictureOnlyHasNoTextPart() {
        val (_, parts) = decode(MmsPdu.encodeSendReq(listOf("2185550142"), "", listOf(MmsPdu.Part("image/jpeg", "a.jpg", byteArrayOf(1), "image0")), "T2"))
        assertEquals(listOf("application/smil", "image/jpeg"), parts.map { it.ct })
        assertTrue(!String(parts[0].data).contains("<text"))
    }

    @Test fun groupTextHasEveryRecipientInTo() {
        val pdu = MmsPdu.encodeSendReq(listOf("+1 218 555 0142", "(701) 555-0119", "2185550105"), "pizza at 6?", emptyList(), "Tg1")
        val (h, parts) = decode(pdu)
        assertEquals(listOf("+12185550142/TYPE=PLMN", "7015550119/TYPE=PLMN", "2185550105/TYPE=PLMN"), h[MmsPdu.H_TO])
        assertEquals(listOf("129"), h[MmsPdu.H_FROM]) // insert-address-token: the carrier fills in the watch's number
        assertEquals(listOf("application/smil", "text/plain"), parts.map { it.ct })
        assertEquals("pizza at 6?", String(parts[1].data, Charsets.UTF_8))
        assertTrue(String(parts[0].data).contains("<text src=\"text_0.txt\""))
    }

    @Test fun groupPictureMessage() {
        val jpg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 9)
        val (h, parts) = decode(MmsPdu.encodeSendReq(listOf("2185550142", "7015550119"), null, listOf(MmsPdu.Part("image/jpeg", "a.jpg", jpg, "image0")), "Tg2"))
        assertEquals(2, h[MmsPdu.H_TO]!!.size)
        assertEquals(listOf("application/smil", "image/jpeg"), parts.map { it.ct })
    }
}
