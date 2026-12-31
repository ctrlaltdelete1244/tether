package com.greywolf.tether

import java.io.ByteArrayOutputStream

/**
 * Minimal MMS m-send-req encoder (OMA-TS-MMS_ENC-V1_2 / WAP-230-WSP), enough for one picture message:
 * a SMIL part, the pictures, and an optional UTF-8 text caption in application/vnd.wap.multipart.related.
 * Pure JVM, so unit tests can check every byte. Mirrors what AOSP's PduComposer writes for the same message.
 */
object MmsPdu {
    class Part(val mime: String, val name: String, val data: ByteArray, val contentId: String = name.substringBeforeLast('.'))

    // Header field codes (0x80 | assigned number)
    const val H_CONTENT_TYPE = 0x84
    const val H_DATE = 0x85
    const val H_DELIVERY_REPORT = 0x86
    const val H_FROM = 0x89
    const val H_MESSAGE_CLASS = 0x8A
    const val H_MESSAGE_TYPE = 0x8C
    const val H_MMS_VERSION = 0x8D
    const val H_READ_REPORT = 0x90
    const val H_TO = 0x97
    const val H_TRANSACTION_ID = 0x98

    const val MESSAGE_TYPE_SEND_REQ = 0x80
    const val MMS_VERSION_1_2 = 0x92
    const val CLASS_PERSONAL = 0x80
    const val NO = 0x81
    const val FROM_INSERT_ADDRESS = 0x81

    // Part header codes
    const val P_CONTENT_LOCATION = 0x8E
    const val P_CONTENT_ID = 0xC0

    // Content-type parameters
    const val PARAM_CHARSET = 0x81
    const val PARAM_TYPE = 0x89     // "type" for multipart/related (WSP 1.2: 0x09)
    const val PARAM_START = 0x8A    // "start"
    const val PARAM_NAME = 0x85
    const val CHARSET_UTF8 = 0xEA   // 106 | 0x80

    /** WSP well-known content types we use (value | 0x80). Others are written as text. */
    private val WELL_KNOWN = mapOf(
        "text/plain" to 0x03, "image/gif" to 0x1D, "image/jpeg" to 0x1E, "image/png" to 0x20,
        "application/vnd.wap.multipart.mixed" to 0x23, "application/vnd.wap.multipart.related" to 0x33,
    )

    /** Build the m-send-req. `to` = recipient numbers; `date` = seconds since 1970 (optional). */
    fun encodeSendReq(to: List<String>, text: String?, pictures: List<Part>, transactionId: String, date: Long? = null): ByteArray {
        require(to.isNotEmpty()) { "no recipient" }
        val out = ByteArrayOutputStream()
        out.write(H_MESSAGE_TYPE); out.write(MESSAGE_TYPE_SEND_REQ)
        out.write(H_TRANSACTION_ID); textString(out, transactionId)
        out.write(H_MMS_VERSION); out.write(MMS_VERSION_1_2)
        if (date != null) { out.write(H_DATE); longInteger(out, date) }
        out.write(H_FROM); out.write(1); out.write(FROM_INSERT_ADDRESS) // value-length 1, insert-address-token
        for (n in to) { out.write(H_TO); textString(out, normalizeAddress(n)) }
        out.write(H_MESSAGE_CLASS); out.write(CLASS_PERSONAL)
        out.write(H_DELIVERY_REPORT); out.write(NO)
        out.write(H_READ_REPORT); out.write(NO)

        // Parts: SMIL first (it's the "start"), then pictures, then the caption.
        val parts = ArrayList<Part>()
        val textPart = text?.takeIf { it.isNotEmpty() }?.let { Part("text/plain", "text_0.txt", it.toByteArray(Charsets.UTF_8), "text_0") }
        parts += Part("application/smil", "smil.xml", smil(pictures, textPart).toByteArray(Charsets.UTF_8), "smil")
        parts += pictures
        if (textPart != null) parts += textPart

        // Content-Type: application/vnd.wap.multipart.related; start=<smil>; type=application/smil
        val ct = ByteArrayOutputStream()
        ct.write(0x80 or WELL_KNOWN.getValue("application/vnd.wap.multipart.related"))
        ct.write(PARAM_START); textString(ct, "<smil>")
        ct.write(PARAM_TYPE); textString(ct, "application/smil")
        out.write(H_CONTENT_TYPE); valueLength(out, ct.size()); ct.writeTo(out)

        // Multipart body
        uintvar(out, parts.size.toLong())
        for (p in parts) {
            val headers = ByteArrayOutputStream()
            partContentType(headers, p)
            headers.write(P_CONTENT_LOCATION); textString(headers, p.name)
            headers.write(P_CONTENT_ID); quotedString(headers, "<${p.contentId}>")
            uintvar(out, headers.size().toLong())
            uintvar(out, p.data.size.toLong())
            headers.writeTo(out)
            out.write(p.data)
        }
        return out.toByteArray()
    }

    /** Keep a leading + and digits; MMS wants "number/TYPE=PLMN" for phone numbers. Emails pass through. */
    fun normalizeAddress(a: String): String {
        val t = a.trim()
        if (t.contains('@')) return t
        val digits = t.filterIndexed { i, c -> c.isDigit() || (c == '+' && i == 0) }
        return "$digits/TYPE=PLMN"
    }

    fun smil(pictures: List<Part>, text: Part?): String {
        val sb = StringBuilder()
        sb.append("<smil><head><layout><root-layout/>")
        sb.append("<region id=\"Image\" fit=\"meet\" top=\"0\" left=\"0\" height=\"80%\" width=\"100%\"/>")
        sb.append("<region id=\"Text\" top=\"80%\" left=\"0\" height=\"20%\" width=\"100%\"/>")
        sb.append("</layout></head><body>")
        if (pictures.isEmpty() && text != null) sb.append("<par dur=\"5000ms\"><text src=\"${text.name}\" region=\"Text\"/></par>")
        pictures.forEachIndexed { i, p ->
            sb.append("<par dur=\"5000ms\"><img src=\"${p.name}\" region=\"Image\"/>")
            if (i == 0 && text != null) sb.append("<text src=\"${text.name}\" region=\"Text\"/>")
            sb.append("</par>")
        }
        sb.append("</body></smil>")
        return sb.toString()
    }

    private fun partContentType(out: ByteArrayOutputStream, p: Part) {
        val wk = WELL_KNOWN[p.mime]
        val body = ByteArrayOutputStream()
        if (wk != null) body.write(0x80 or wk) else textString(body, p.mime)
        if (p.mime == "text/plain") { body.write(PARAM_CHARSET); body.write(CHARSET_UTF8) }
        body.write(PARAM_NAME); textString(body, p.name)
        valueLength(out, body.size()); body.writeTo(out)
    }

    // ---------- WSP primitives ----------
    fun uintvar(out: ByteArrayOutputStream, v: Long) {
        require(v >= 0)
        var n = v
        val tmp = ArrayList<Int>()
        tmp += (n and 0x7F).toInt(); n = n ushr 7
        while (n > 0) { tmp += ((n and 0x7F) or 0x80).toInt(); n = n ushr 7 }
        for (i in tmp.indices.reversed()) out.write(tmp[i])
    }

    fun valueLength(out: ByteArrayOutputStream, len: Int) {
        if (len < 31) out.write(len) else { out.write(31); uintvar(out, len.toLong()) }
    }

    /** Text-string: a leading 0x7F quote if the first byte is >= 0x80, then UTF-8 bytes, then NUL. */
    fun textString(out: ByteArrayOutputStream, s: String) {
        val b = s.toByteArray(Charsets.UTF_8)
        if (b.isNotEmpty() && (b[0].toInt() and 0xFF) >= 0x80) out.write(0x7F)
        out.write(b); out.write(0)
    }

    fun quotedString(out: ByteArrayOutputStream, s: String) { out.write(0x22); out.write(s.toByteArray(Charsets.UTF_8)); out.write(0) }

    fun longInteger(out: ByteArrayOutputStream, v: Long) {
        var n = v; val bytes = ArrayList<Int>()
        do { bytes += (n and 0xFF).toInt(); n = n ushr 8 } while (n > 0)
        out.write(bytes.size)
        for (i in bytes.indices.reversed()) out.write(bytes[i])
    }
}
