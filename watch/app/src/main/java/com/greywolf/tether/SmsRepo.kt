package com.greywolf.tether

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.ContactsContract
import android.provider.Telephony
import org.json.JSONArray
import org.json.JSONObject

/**
 * Reads SMS history (Telephony provider) and contact names (Contacts provider) into PROTOCOL.md shapes:
 *   Thread  = {id, address, name|null, snippet, date, unread, lastDir, lastStatus}
 *   Message = {id, threadId, address, body, date, dir, status?, error?, read?}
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

    /** Newest threads first, built from the newest ~3000 SMS rows. */
    fun threads(limit: Int): JSONArray {
        val rows = query(null, null, "${Telephony.Sms.DATE} DESC LIMIT 3000")
        val order = LinkedHashMap<Long, Row>()
        val unread = HashMap<Long, Int>()
        for (r in rows) {
            if (r.threadId !in order) order[r.threadId] = r
            if (r.type == Telephony.Sms.MESSAGE_TYPE_INBOX && !r.read) unread[r.threadId] = (unread[r.threadId] ?: 0) + 1
        }
        val out = JSONArray()
        for ((tid, last) in order) {
            if (out.length() >= limit) break
            out.put(threadJson(tid, last, unread[tid] ?: 0))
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
        if (rows.isEmpty()) return JSONObject().apply {
            put("id", threadId.toString()); put("address", fallbackAddress); put("name", nameFor(fallbackAddress) ?: JSONObject.NULL)
            put("snippet", ""); put("date", System.currentTimeMillis()); put("unread", 0); put("lastDir", "out"); put("lastStatus", JSONObject.NULL)
        }
        return threadJson(threadId, rows[0], rows.count { it.type == Telephony.Sms.MESSAGE_TYPE_INBOX && !it.read })
    }

    /** Messages with date < before (if given), newest `limit`, returned oldest first. */
    fun messages(threadId: String, before: Long?, limit: Int): Pair<JSONArray, Boolean> {
        val tid = threadId.toLongOrNull() ?: return JSONArray() to false
        val sel = StringBuilder("${Telephony.Sms.THREAD_ID} = ?")
        val args = arrayListOf(tid.toString())
        if (before != null) { sel.append(" AND ${Telephony.Sms.DATE} < ?"); args += before.toString() }
        val rows = query(sel.toString(), args.toTypedArray(), "${Telephony.Sms.DATE} DESC LIMIT ${limit + 1}")
        val hasMore = rows.size > limit
        val arr = JSONArray()
        for (r in rows.take(limit).asReversed()) arr.put(msgJson(r))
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
