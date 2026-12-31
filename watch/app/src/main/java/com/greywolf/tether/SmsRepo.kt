package com.greywolf.tether

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.ContactsContract
import android.provider.Telephony
import org.json.JSONArray
import org.json.JSONObject

/**
 * Reads SMS history (Telephony provider) and contact names (Contacts provider) into PROTOCOL.md shapes:
 *   Thread  = {id, address, name|null, snippet, date, unread, lastDir, lastStatus}
 *   Message = {id, threadId, address, body, date, dir, status?, error?, read?}
 * Picture messages (MMS) come from content://mms: Message gets `parts:[{id, mime, name?, width?, height?}]` and `kind:"mms"`,
 * with id "mms:<row id>" so it can't clash with SMS ids.
 * Works without being the default SMS app (read-only).
 */
class SmsRepo(private val ctx: Context) {
    private val cr = ctx.contentResolver
    private val nameCache = HashMap<String, String?>()

    fun has(perm: String) = ctx.checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED
    val canRead get() = has(Manifest.permission.READ_SMS)
    val canContacts get() = has(Manifest.permission.READ_CONTACTS)

    private val cols = arrayOf(
        Telephony.Sms._ID, Telephony.Sms.THREAD_ID, Telephony.Sms.ADDRESS, Telephony.Sms.BODY,
        Telephony.Sms.DATE, Telephony.Sms.TYPE, Telephony.Sms.READ, Telephony.Sms.STATUS,
    )

    private class Row(val id: Long, val threadId: Long, val address: String, val body: String, val date: Long, val type: Int, val read: Boolean, val status: Int)

    private fun query(selection: String?, args: Array<String>?, sortLimit: String): List<Row> {
        if (!canRead) return emptyList()
        val out = ArrayList<Row>()
        try {
            cr.query(Telephony.Sms.CONTENT_URI, cols, selection, args, sortLimit)?.use { c ->
                while (c.moveToNext()) out += Row(
                    c.getLong(0), c.getLong(1), c.getString(2) ?: "", c.getString(3) ?: "", c.getLong(4),
                    c.getInt(5), c.getInt(6) != 0, if (c.isNull(7)) -1 else c.getInt(7),
                )
            }
        } catch (e: Exception) { /* provider missing / blocked: behave as empty */ }
        return out
    }

    private fun dir(type: Int) = if (type == Telephony.Sms.MESSAGE_TYPE_INBOX) "in" else "out"
    private fun status(r: Row): String? = when (r.type) {
        Telephony.Sms.MESSAGE_TYPE_INBOX -> null
        Telephony.Sms.MESSAGE_TYPE_FAILED -> "failed"
        Telephony.Sms.MESSAGE_TYPE_OUTBOX, Telephony.Sms.MESSAGE_TYPE_QUEUED -> "queued"
        else -> when {
            r.status == Telephony.Sms.STATUS_COMPLETE -> "delivered"
            r.status >= Telephony.Sms.STATUS_FAILED -> "failed"
            else -> "sent"
        }
    }

    private fun msgJson(r: Row) = JSONObject().apply {
        put("id", r.id.toString()); put("threadId", r.threadId.toString()); put("address", r.address)
        put("body", r.body); put("date", r.date); put("dir", dir(r.type))
        status(r)?.let { put("status", it) }
        if (r.type == Telephony.Sms.MESSAGE_TYPE_FAILED) put("error", JSONObject().put("code", "generic_failure").put("message", "This text didn't send."))
        put("read", r.type != Telephony.Sms.MESSAGE_TYPE_INBOX || r.read)
    }

    /** Newest threads first, built from the newest ~3000 SMS rows and ~600 MMS rows. */
    fun threads(limit: Int): JSONArray {
        val rows = query(null, null, "${Telephony.Sms.DATE} DESC LIMIT 3000")
        val order = LinkedHashMap<Long, Row>()
        val unread = HashMap<Long, Int>()
        for (r in rows) {
            if (r.threadId !in order) order[r.threadId] = r
            if (r.type == Telephony.Sms.MESSAGE_TYPE_INBOX && !r.read) unread[r.threadId] = (unread[r.threadId] ?: 0) + 1
        }
        val mmsLast = HashMap<Long, MmsRow>()
        for (m in mmsQuery(null, null, "${Telephony.Mms.DATE} DESC LIMIT 600")) {
            if (m.threadId !in mmsLast) mmsLast[m.threadId] = m
            if (m.box == Telephony.Mms.MESSAGE_BOX_INBOX && !m.read) unread[m.threadId] = (unread[m.threadId] ?: 0) + 1
        }
        // thread id -> date of its newest message (SMS or MMS)
        val dates = HashMap<Long, Long>()
        for ((tid, r) in order) dates[tid] = r.date
        for ((tid, m) in mmsLast) if (m.dateMs > (dates[tid] ?: 0)) dates[tid] = m.dateMs
        val out = JSONArray()
        for ((tid, _) in dates.entries.sortedByDescending { it.value }) {
            if (out.length() >= limit) break
            val sms = order[tid]; val mms = mmsLast[tid]
            out.put(if (mms != null && (sms == null || mms.dateMs > sms.date)) mmsThreadJson(tid, mms, unread[tid] ?: 0, sms?.address)
                    else threadJson(tid, sms!!, unread[tid] ?: 0))
        }
        return out
    }

    private fun threadJson(tid: Long, last: Row, unread: Int) = JSONObject().apply {
        put("id", tid.toString()); put("address", last.address); put("name", nameFor(last.address) ?: JSONObject.NULL)
        put("snippet", last.body); put("date", last.date); put("unread", unread)
        put("lastDir", dir(last.type)); put("lastStatus", status(last) ?: JSONObject.NULL)
    }

    /** Summary of one thread (used with sms.incoming / sms.status). */
    fun thread(threadId: Long, fallbackAddress: String): JSONObject {
        val rows = query("${Telephony.Sms.THREAD_ID} = ?", arrayOf(threadId.toString()), "${Telephony.Sms.DATE} DESC LIMIT 200")
        val mms = mmsQuery("${Telephony.Mms.THREAD_ID} = ?", arrayOf(threadId.toString()), "${Telephony.Mms.DATE} DESC LIMIT 50")
        val unread = rows.count { it.type == Telephony.Sms.MESSAGE_TYPE_INBOX && !it.read } + mms.count { it.box == Telephony.Mms.MESSAGE_BOX_INBOX && !it.read }
        val lastMms = mms.firstOrNull()
        if (lastMms != null && (rows.isEmpty() || lastMms.dateMs > rows[0].date)) return mmsThreadJson(threadId, lastMms, unread, rows.firstOrNull()?.address ?: fallbackAddress)
        if (rows.isEmpty()) return JSONObject().apply {
            put("id", threadId.toString()); put("address", fallbackAddress); put("name", nameFor(fallbackAddress) ?: JSONObject.NULL)
            put("snippet", ""); put("date", System.currentTimeMillis()); put("unread", 0); put("lastDir", "out"); put("lastStatus", JSONObject.NULL)
        }
        return threadJson(threadId, rows[0], unread)
    }

    /** Messages with date < before (if given), newest `limit`, returned oldest first. */
    fun messages(threadId: String, before: Long?, limit: Int): Pair<JSONArray, Boolean> {
        val tid = threadId.toLongOrNull() ?: return JSONArray() to false
        val sel = StringBuilder("${Telephony.Sms.THREAD_ID} = ?")
        val args = arrayListOf(tid.toString())
        if (before != null) { sel.append(" AND ${Telephony.Sms.DATE} < ?"); args += before.toString() }
        val rows = query(sel.toString(), args.toTypedArray(), "${Telephony.Sms.DATE} DESC LIMIT ${limit + 1}")
        val msel = StringBuilder("${Telephony.Mms.THREAD_ID} = ?")
        val margs = arrayListOf(tid.toString())
        if (before != null) { msel.append(" AND ${Telephony.Mms.DATE} < ?"); margs += ((before + 999) / 1000).toString() }
        val mrows = mmsQuery(msel.toString(), margs.toTypedArray(), "${Telephony.Mms.DATE} DESC LIMIT ${limit + 1}")
            .filter { before == null || it.dateMs < before }
        // merge newest-first, keep `limit`
        val merged = ArrayList<Pair<Long, Any>>(rows.size + mrows.size)
        rows.forEach { merged += it.date to it }; mrows.forEach { merged += it.dateMs to it }
        merged.sortByDescending { it.first }
        val hasMore = merged.size > limit
        val arr = JSONArray()
        var sized = 0
        for ((_, r) in merged.take(limit).asReversed()) arr.put(if (r is Row) msgJson(r) else mmsJson(r as MmsRow, withSizes = sized++ < 40))
        return arr to hasMore
    }

    /** Finds the provider row the system wrote for a message we just sent or received (best effort). */
    fun findRecent(address: String, body: String, incoming: Boolean, since: Long): JSONObject? {
        val type = if (incoming) "= ${Telephony.Sms.MESSAGE_TYPE_INBOX}" else "!= ${Telephony.Sms.MESSAGE_TYPE_INBOX}"
        val rows = query("${Telephony.Sms.TYPE} $type AND ${Telephony.Sms.DATE} >= ?", arrayOf((since - 120_000).toString()), "${Telephony.Sms.DATE} DESC LIMIT 30")
        val k = phoneKey(address)
        val r = rows.firstOrNull { phoneKey(it.address) == k && (it.body == body || body.startsWith(it.body) || it.body.startsWith(body)) } ?: return null
        return msgJson(r)
    }

    // ---------- MMS ----------
    class MmsRow(val id: Long, val threadId: Long, val dateMs: Long, val box: Int, val read: Boolean, val mType: Int)
    class PartRow(val id: Long, val mime: String, val name: String?, val text: String?)

    private val mmsCols = arrayOf(Telephony.Mms._ID, Telephony.Mms.THREAD_ID, Telephony.Mms.DATE, Telephony.Mms.MESSAGE_BOX, Telephony.Mms.READ, Telephony.Mms.MESSAGE_TYPE)

    /** MMS rows that are messages (send-req 128, notification-ind 130 = not downloaded yet, retrieve-conf 132). */
    fun mmsQuery(selection: String?, args: Array<String>?, sortLimit: String): List<MmsRow> {
        if (!canRead) return emptyList()
        val out = ArrayList<MmsRow>()
        val sel = "(${Telephony.Mms.MESSAGE_TYPE} IN (128,130,132))" + (selection?.let { " AND ($it)" } ?: "")
        try {
            cr.query(Telephony.Mms.CONTENT_URI, mmsCols, sel, args, sortLimit)?.use { c ->
                while (c.moveToNext()) out += MmsRow(c.getLong(0), c.getLong(1), c.getLong(2) * 1000L, c.getInt(3), c.getInt(4) != 0, c.getInt(5))
            }
        } catch (e: Exception) { }
        return out
    }

    fun mmsParts(mid: Long): List<PartRow> {
        val out = ArrayList<PartRow>()
        try {
            cr.query(Uri.parse("content://mms/part"), arrayOf(Telephony.Mms.Part._ID, Telephony.Mms.Part.CONTENT_TYPE, Telephony.Mms.Part.NAME,
                Telephony.Mms.Part.CONTENT_LOCATION, Telephony.Mms.Part.TEXT, Telephony.Mms.Part.FILENAME),
                "${Telephony.Mms.Part.MSG_ID} = ?", arrayOf(mid.toString()), "${Telephony.Mms.Part.SEQ} ASC")?.use { c ->
                while (c.moveToNext()) out += PartRow(c.getLong(0), (c.getString(1) ?: "").lowercase(),
                    c.getString(2) ?: c.getString(3) ?: c.getString(5), c.getString(4))
            }
        } catch (e: Exception) { }
        return out
    }

    fun partInfo(partId: Long): PartRow? = try {
        cr.query(Uri.parse("content://mms/part/$partId"), arrayOf(Telephony.Mms.Part._ID, Telephony.Mms.Part.CONTENT_TYPE, Telephony.Mms.Part.NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) PartRow(c.getLong(0), (c.getString(1) ?: "").lowercase(), c.getString(2), null) else null
        }
    } catch (e: Exception) { null }

    /** Raw bytes of one MMS part (capped). */
    fun readPart(partId: Long, max: Int = Transfers.MAX_TRANSFER_BYTES): ByteArray? = try {
        cr.openInputStream(Uri.parse("content://mms/part/$partId"))?.use { ins ->
            val buf = java.io.ByteArrayOutputStream(); val b = ByteArray(16 * 1024)
            while (true) { val n = ins.read(b); if (n < 0) break; buf.write(b, 0, n); if (buf.size() > max) return@use null }
            buf.toByteArray()
        }
    } catch (e: Exception) { null }

    private fun mmsAddress(mid: Long, box: Int): String {
        // 137 = From, 151 = To (PduHeaders)
        val want = if (box == Telephony.Mms.MESSAGE_BOX_INBOX) 137 else 151
        try {
            cr.query(Uri.parse("content://mms/$mid/addr"), arrayOf("address", "type"), null, null, null)?.use { c ->
                var any: String? = null
                while (c.moveToNext()) {
                    val a = c.getString(0) ?: continue
                    if (a == "insert-address-token") continue
                    if (c.getInt(1) == want) return a
                    if (any == null) any = a
                }
                if (any != null) return any
            }
        } catch (e: Exception) { }
        return ""
    }

    private fun imageBounds(partId: Long): Pair<Int, Int>? = try {
        cr.openInputStream(Uri.parse("content://mms/part/$partId"))?.use { ins ->
            val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeStream(ins, null, o)
            if (o.outWidth > 0 && o.outHeight > 0) o.outWidth to o.outHeight else null
        }
    } catch (e: Exception) { null }

    private fun mmsStatus(m: MmsRow): String? = when (m.box) {
        Telephony.Mms.MESSAGE_BOX_INBOX -> null
        Telephony.Mms.MESSAGE_BOX_FAILED -> "failed"
        Telephony.Mms.MESSAGE_BOX_OUTBOX -> "queued"
        else -> "sent"
    }

    private fun partText(p: PartRow): String = p.text ?: try {
        cr.openInputStream(Uri.parse("content://mms/part/${p.id}"))?.use { String(it.readBytes(), Charsets.UTF_8) } ?: ""
    } catch (e: Exception) { "" }

    fun mmsJson(m: MmsRow, withSizes: Boolean = false, address: String? = null): JSONObject {
        val parts = if (m.mType == 130) emptyList() else mmsParts(m.id)
        val text = parts.filter { it.mime == "text/plain" }.joinToString("\n") { partText(it) }.trim()
        val pics = JSONArray()
        for (p in parts) {
            if (!p.mime.startsWith("image/")) continue
            val o = JSONObject().put("id", p.id.toString()).put("mime", p.mime)
            p.name?.let { o.put("name", it) }
            if (withSizes) imageBounds(p.id)?.let { (w, h) -> o.put("width", w).put("height", h) }
            pics.put(o)
        }
        val other = parts.count { !it.mime.startsWith("image/") && it.mime != "text/plain" && it.mime != "application/smil" }
        val body = when {
            m.mType == 130 -> "Picture message (not downloaded yet — open Messages on the watch to get it)"
            text.isEmpty() && pics.length() == 0 && other > 0 -> "Message with an attachment Tether can't show (video or audio)"
            else -> text
        }
        return JSONObject().apply {
            put("id", "mms:${m.id}"); put("threadId", m.threadId.toString()); put("address", address ?: mmsAddress(m.id, m.box))
            put("body", body); put("date", m.dateMs); put("dir", if (m.box == Telephony.Mms.MESSAGE_BOX_INBOX) "in" else "out")
            mmsStatus(m)?.let { put("status", it) }
            if (m.box == Telephony.Mms.MESSAGE_BOX_FAILED) put("error", JSONObject().put("code", "generic_failure").put("message", "This picture message didn't send."))
            put("read", m.box != Telephony.Mms.MESSAGE_BOX_INBOX || m.read)
            put("kind", "mms")
            if (pics.length() > 0) put("parts", pics)
        }
    }

    fun mmsSnippet(msg: JSONObject): String {
        val body = msg.optString("body")
        val parts = msg.optJSONArray("parts")
        if (parts == null || parts.length() == 0) return body
        if (body.isNotEmpty()) return "📷 $body"
        var gif = false
        for (i in 0 until parts.length()) if (parts.getJSONObject(i).optString("mime").contains("gif")) gif = true
        return if (gif) "📷 GIF" else if (parts.length() > 1) "📷 ${parts.length()} pictures" else "📷 Picture"
    }

    private fun mmsThreadJson(tid: Long, last: MmsRow, unread: Int, fallbackAddress: String?): JSONObject {
        val msg = mmsJson(last)
        val addr = msg.optString("address").ifEmpty { fallbackAddress ?: "" }
        return JSONObject().apply {
            put("id", tid.toString()); put("address", addr); put("name", nameFor(addr) ?: JSONObject.NULL)
            put("snippet", mmsSnippet(msg)); put("date", last.dateMs); put("unread", unread)
            put("lastDir", msg.optString("dir")); put("lastStatus", if (msg.has("status")) msg.getString("status") else JSONObject.NULL)
        }
    }

    /** Highest id of a downloaded inbox MMS (to spot new ones later). */
    fun maxInboxMmsId(): Long = mmsQuery("${Telephony.Mms.MESSAGE_BOX} = 1 AND ${Telephony.Mms.MESSAGE_TYPE} = 132", null, "${Telephony.Mms._ID} DESC LIMIT 1").firstOrNull()?.id ?: 0L

    /** Downloaded inbox MMS newer than `afterId`, oldest first. */
    fun newInboxMms(afterId: Long): List<MmsRow> =
        mmsQuery("${Telephony.Mms.MESSAGE_BOX} = 1 AND ${Telephony.Mms.MESSAGE_TYPE} = 132 AND ${Telephony.Mms._ID} > ?", arrayOf(afterId.toString()), "${Telephony.Mms._ID} ASC LIMIT 10")

    /** The Sent/Outbox row the system wrote for an MMS we just sent (best effort). */
    fun findRecentSentMms(address: String, since: Long): JSONObject? {
        val k = phoneKey(address)
        val rows = mmsQuery("${Telephony.Mms.MESSAGE_BOX} IN (2,4) AND ${Telephony.Mms.DATE} >= ?", arrayOf(((since - 120_000) / 1000).toString()), "${Telephony.Mms.DATE} DESC LIMIT 6")
        for (r in rows) { val j = mmsJson(r); if (phoneKey(j.optString("address")) == k) return j }
        return null
    }

    fun threadIdFor(address: String): Long? = try {
        Telephony.Threads.getOrCreateThreadId(ctx, address)
    } catch (e: Exception) { null }

    fun nameFor(address: String): String? {
        if (!canContacts || address.isBlank()) return null
        nameCache[address]?.let { return it }
        if (nameCache.containsKey(address)) return null
        var name: String? = null
        try {
            val uri = Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(address))
            cr.query(uri, arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) name = c.getString(0)
            }
        } catch (e: Exception) { }
        nameCache[address] = name
        return name
    }

    fun clearNameCache() = nameCache.clear()

    /** contacts:[{name, numbers:[...]}], capped so the frame stays well under the relay's 256 KiB limit. */
    fun contacts(): JSONArray {
        val out = JSONArray()
        if (!canContacts) return out
        val byId = LinkedHashMap<Long, Pair<String, MutableList<String>>>()
        try {
            cr.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                arrayOf(ContactsContract.CommonDataKinds.Phone.CONTACT_ID, ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER),
                null, null, "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} ASC",
            )?.use { c ->
                while (c.moveToNext()) {
                    val id = c.getLong(0); val name = c.getString(1) ?: continue; val num = c.getString(2) ?: continue
                    val e = byId.getOrPut(id) { name to mutableListOf() }
                    if (e.second.none { phoneKey(it) == phoneKey(num) }) e.second += num
                }
            }
        } catch (e: Exception) { }
        var size = 0
        for ((_, v) in byId) {
            val o = JSONObject().put("name", v.first).put("numbers", JSONArray(v.second))
            size += o.toString().length
            if (size > 120_000) break
            out.put(o)
        }
        return out
    }

    companion object {
        fun phoneKey(s: String?): String {
            val d = (s ?: "").filter { it.isDigit() }
            return if (d.length > 10) d.takeLast(10) else d
        }
    }
}
