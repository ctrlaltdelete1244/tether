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
 *   Thread  = {id, address, name|null, snippet, date, unread, lastDir, lastStatus, isGroup?, addresses?, names?, lastFrom?}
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

    // ---------- conversations (1:1 and group, PROTOCOL.md §6) ----------
    /** One entry of a conversation: an SMS row or an MMS row. */
    private class Item(val date: Long, val sms: Row?, val mms: MmsRow?) {
        val unread get() = (sms != null && sms.type == Telephony.Sms.MESSAGE_TYPE_INBOX && !sms.read) || (mms != null && mms.box == Telephony.Mms.MESSAGE_BOX_INBOX && !mms.read)
    }

    /** Newest threads first, built from the newest ~3000 SMS rows and ~600 MMS rows. Group MMS are gathered into one thread. */
    fun threads(limit: Int): JSONArray {
        val rows = query(null, null, "${Telephony.Sms.DATE} DESC LIMIT 3000")
        val mmsRows = mmsQuery(null, null, "${Telephony.Mms.DATE} DESC LIMIT 600")
        refreshSelf(rows, mmsRows)
        class Conv { var last: Item? = null; var unread = 0; var members: List<String>? = null }
        val convs = HashMap<String, Conv>()
        fun add(id: String, it: Item, members: List<String>?) {
            val c = convs.getOrPut(id) { Conv() }
            if (c.last == null || it.date > c.last!!.date) c.last = it
            if (it.unread) c.unread++
            if (members != null && c.members == null) c.members = members
        }
        for (r in rows) add(r.threadId.toString(), Item(r.date, r, null), null)
        for (m in mmsRows) {
            val mem = membersOf(m)
            add(conversationIdFor(m, mem), Item(m.dateMs, null, m), if (mem.size >= 2) mem else null)
        }
        val out = JSONArray()
        for ((id, c) in convs.entries.sortedByDescending { it.value.last!!.date }) {
            if (out.length() >= limit) break
            out.put(convJson(id, c.last!!, c.unread, c.members ?: groupMembersFor(id), null))
        }
        return out
    }

    /** Thread JSON for one conversation. `members` (≥ 2) makes it a group thread. */
    private fun convJson(id: String, last: Item, unread: Int, members: List<String>?, fallbackAddress: String?): JSONObject {
        val o = JSONObject()
        val isGroup = members != null && members.size >= 2
        val msg = if (last.mms != null) mmsJson(last.mms, convId = id) else null
        val lastAddr = last.sms?.address ?: msg?.optString("address").orEmpty().ifEmpty { fallbackAddress ?: "" }
        o.put("id", id)
        if (isGroup) {
            val ordered = Groups.stableOrder(members!!)
            val names = ordered.map { nameFor(it) }
            o.put("address", ordered.first())
            o.put("name", Groups.title(ordered.mapIndexed { i, a -> names[i] ?: a }))
            o.put("isGroup", true).put("addresses", JSONArray(ordered))
            o.put("names", JSONArray(names.map { it ?: JSONObject.NULL }))
        } else {
            o.put("address", lastAddr); o.put("name", nameFor(lastAddr) ?: JSONObject.NULL)
        }
        if (last.sms != null) {
            o.put("snippet", last.sms.body).put("date", last.sms.date).put("lastDir", dir(last.sms.type)).put("lastStatus", status(last.sms) ?: JSONObject.NULL)
        } else {
            o.put("snippet", mmsSnippet(msg!!)).put("date", last.date).put("lastDir", msg.optString("dir"))
                .put("lastStatus", if (msg.has("status")) msg.getString("status") else JSONObject.NULL)
            if (isGroup && msg.optString("dir") == "in") msg.optJSONObject("from")?.let { o.put("lastFrom", it) }
        }
        o.put("unread", unread)
        return o
    }

    /** Summary of one thread (used with sms.incoming / sms.status). `threadId` may be a group id ("g:…"). */
    fun thread(threadId: String, fallbackAddress: String): JSONObject {
        val (items, _) = collect(threadId, null, 50)
        val members = groupMembersFor(threadId) ?: items.firstNotNullOfOrNull { it.mms?.let { m -> membersOf(m).takeIf { l -> l.size >= 2 } } }
        if (items.isEmpty()) return JSONObject().apply {
            put("id", threadId)
            if (members != null && members.size >= 2) {
                val ordered = Groups.stableOrder(members)
                put("address", ordered.first()); put("isGroup", true); put("addresses", JSONArray(ordered))
                put("name", Groups.title(ordered.map { nameFor(it) ?: it }))
            } else { put("address", fallbackAddress); put("name", nameFor(fallbackAddress) ?: JSONObject.NULL) }
            put("snippet", ""); put("date", System.currentTimeMillis()); put("unread", 0); put("lastDir", "out"); put("lastStatus", JSONObject.NULL)
        }
        return convJson(threadId, items.first(), items.count { it.unread }, members, fallbackAddress)
    }
    fun thread(threadId: Long, fallbackAddress: String) = thread(threadId.toString(), fallbackAddress)

    /** Messages with date < before (if given), newest `limit`, returned oldest first. */
    fun messages(threadId: String, before: Long?, limit: Int): Pair<JSONArray, Boolean> {
        val (items, more) = collect(threadId, before, limit)
        val arr = JSONArray()
        var sized = 0
        for (it in items.take(limit).asReversed()) arr.put(if (it.sms != null) msgJson(it.sms) else mmsJson(it.mms!!, withSizes = sized++ < 40, convId = threadId))
        return arr to more
    }

    /** Newest first (up to limit + 1 when there is more) and whether there is more. */
    private fun collect(threadId: String, before: Long?, limit: Int): Pair<List<Item>, Boolean> {
        val gkeys = groupKeysFor(threadId)
        val items = ArrayList<Item>()
        var more = false
        val beforeSec = before?.let { ((it + 999) / 1000).toString() }
        if (gkeys == null) {
            val tid = threadId.toLongOrNull() ?: return emptyList<Item>() to false
            val sel = StringBuilder("${Telephony.Sms.THREAD_ID} = ?"); val args = arrayListOf(tid.toString())
            if (before != null) { sel.append(" AND ${Telephony.Sms.DATE} < ?"); args += before.toString() }
            query(sel.toString(), args.toTypedArray(), "${Telephony.Sms.DATE} DESC LIMIT ${limit + 1}").forEach { items += Item(it.date, it, null) }
            val msel = StringBuilder("${Telephony.Mms.THREAD_ID} = ?"); val margs = arrayListOf(tid.toString())
            if (beforeSec != null) { msel.append(" AND ${Telephony.Mms.DATE} < ?"); margs += beforeSec }
            val rawLimit = limit + 1 + 40
            val raw = mmsQuery(msel.toString(), margs.toTypedArray(), "${Telephony.Mms.DATE} DESC LIMIT $rawLimit")
            raw.filter { (before == null || it.dateMs < before) && membersOf(it).size < 2 }.forEach { items += Item(it.dateMs, null, it) }
            if (raw.size == rawLimit) more = true
        } else {
            // Group: MMS from the real group thread (if any) and from each member's own thread (where split copies land).
            val recips = recipients()
            val tids = LinkedHashSet<Long>()
            threadId.toLongOrNull()?.let { tids += it }
            for ((tid, addrs) in recips) {
                val keys = Groups.minusSelf(addrs, selfKeys).map { Groups.key(it) }.toSet()
                if (keys.isNotEmpty() && gkeys.containsAll(keys)) tids += tid
            }
            val sel = StringBuilder(); val args = ArrayList<String>()
            if (tids.isNotEmpty() && recips.isNotEmpty()) sel.append("${Telephony.Mms.THREAD_ID} IN (${tids.joinToString(",")})")
            if (beforeSec != null) { if (sel.isNotEmpty()) sel.append(" AND "); sel.append("${Telephony.Mms.DATE} < ?"); args += beforeSec }
            val rawLimit = ((limit + 1) * 3 + 60).coerceAtMost(900)
            val raw = mmsQuery(sel.toString().ifEmpty { null }, args.toTypedArray().ifEmpty { null }, "${Telephony.Mms.DATE} DESC LIMIT $rawLimit")
            val gk = gkeys.sorted().joinToString(".")
            raw.filter { (before == null || it.dateMs < before) && Groups.groupKey(membersOf(it)) == gk }.forEach { items += Item(it.dateMs, null, it) }
            if (raw.size == rawLimit) more = true
        }
        items.sortByDescending { it.date }
        if (items.size > limit) more = true
        return items.take(limit + 1) to more
    }

    // ---------- group bookkeeping ----------
    private val addrCache = HashMap<Long, List<Groups.Addr>>()
    private var recipCache: Map<Long, List<String>> = emptyMap()
    private var recipAt = 0L
    private var groupThreadByKey: Map<String, Long> = emptyMap()
    /** The user's own number(s) as keys: from the SIM when it reports it, else guessed from MMS address rows. */
    var selfKeys: Set<String> = emptySet()
        private set
    private var selfAt = 0L
    /** Set by the service from TelephonyManager / SubscriptionManager. */
    var ownNumber: String? = null
        set(v) { if (v != field) { field = v; selfAt = 0 } }

    /** From/To/Cc rows of one MMS (cached; they never change once the message is complete). */
    fun mmsAddrs(mid: Long): List<Groups.Addr> {
        addrCache[mid]?.let { return it }
        val out = ArrayList<Groups.Addr>()
        try {
            cr.query(Uri.parse("content://mms/$mid/addr"), arrayOf("address", "type"), null, null, null)?.use { c ->
                while (c.moveToNext()) out += Groups.Addr(c.getString(0) ?: continue, c.getInt(1))
            }
        } catch (e: Exception) { }
        if (out.any { it.type != Groups.FROM }) { if (addrCache.size > 4000) addrCache.clear(); addrCache[mid] = out }
        return out
    }

    fun membersOf(m: MmsRow): List<String> {
        if (selfAt == 0L) refreshSelf(null, null)
        return Groups.members(mmsAddrs(m.id), selfKeys)
    }

    /** Android thread id -> its recipients (content://mms-sms canonical addresses; never includes the user). */
    fun recipients(): Map<Long, List<String>> {
        val now = System.currentTimeMillis()
        if (now - recipAt < 30_000) return recipCache
        val canon = HashMap<Long, String>()
        val out = HashMap<Long, List<String>>()
        try {
            cr.query(Uri.parse("content://mms-sms/canonical-addresses"), arrayOf("_id", "address"), null, null, null)?.use { c ->
                while (c.moveToNext()) canon[c.getLong(0)] = c.getString(1) ?: ""
            }
            cr.query(Uri.parse("content://mms-sms/conversations?simple=true"), arrayOf("_id", "recipient_ids"), null, null, null)?.use { c ->
                while (c.moveToNext()) {
                    val ids = (c.getString(1) ?: "").split(' ').mapNotNull { it.toLongOrNull() }
                    out[c.getLong(0)] = ids.mapNotNull { canon[it] }.filter { it.isNotBlank() }
                }
            }
        } catch (e: Exception) { }
        recipCache = out; recipAt = now
        rebuildGroupIndex()
        return out
    }

    private fun rebuildGroupIndex() {
        val idx = HashMap<String, Long>()
        for ((tid, addrs) in recipCache) {
            val mem = Groups.minusSelf(addrs, selfKeys)
            if (mem.size >= 2) { val k = Groups.groupKey(mem); val prev = idx[k]; if (prev == null || tid > prev) idx[k] = tid }
        }
        groupThreadByKey = idx
    }

    fun invalidateRecipients() { recipAt = 0 }

    /** Which conversation an MMS belongs to: its own thread, the real group thread, or a virtual "g:" group. */
    fun conversationIdFor(m: MmsRow, members: List<String> = membersOf(m)): String {
        if (members.size < 2) return m.threadId.toString()
        val gk = Groups.groupKey(members)
        val recips = recipients()
        recips[m.threadId]?.let { own -> if (Groups.groupKey(Groups.minusSelf(own, selfKeys)) == gk) return m.threadId.toString() }
        groupThreadByKey[gk]?.let { return it.toString() }
        return Groups.PREFIX + gk
    }

    /** Group keys of a thread id, or null for a 1:1 thread. */
    private fun groupKeysFor(threadId: String): Set<String>? {
        Groups.keysOf(threadId)?.let { return it }
        val tid = threadId.toLongOrNull() ?: return null
        val mem = Groups.minusSelf(recipients()[tid] ?: return null, selfKeys)
        return if (mem.size >= 2) mem.map { Groups.key(it) }.toSet() else null
    }

    /** Member addresses of a group thread id (best effort: canonical addresses, else the keys of a virtual id). */
    private fun groupMembersFor(threadId: String): List<String>? {
        val tid = threadId.toLongOrNull()
        if (tid != null) return Groups.minusSelf(recipients()[tid] ?: return null, selfKeys).takeIf { it.size >= 2 }
        return Groups.keysOf(threadId)?.toList()?.takeIf { it.size >= 2 }
    }

    /** Android thread for a group send (creates it), so sent copies and replies share one id. */
    fun groupThreadIdFor(members: List<String>): Long? = try {
        Telephony.Threads.getOrCreateThreadId(ctx, members.toSet()).also { invalidateRecipients() }
    } catch (e: Exception) { null }

    /** Work out the user's own number (re-checked every 10 minutes). */
    private fun refreshSelf(smsRows: List<Row>?, mmsRows: List<MmsRow>?) {
        val now = System.currentTimeMillis()
        if (selfAt != 0L && now - selfAt < 600_000) return
        selfAt = now
        val keys = HashSet<String>()
        ownNumber?.let { Groups.key(it).takeIf { k -> k.isNotEmpty() }?.let { k -> keys += k } }
        if (keys.isEmpty()) {
            val mrows = mmsRows ?: mmsQuery(null, null, "${Telephony.Mms.DATE} DESC LIMIT 300")
            val notSelf = HashSet<String>()
            (smsRows ?: query(null, null, "${Telephony.Sms.DATE} DESC LIMIT 1500")).forEach { Groups.key(it.address).takeIf { k -> k.isNotEmpty() }?.let { k -> notSelf += k } }
            val recips = recipients()
            val ev = mrows.take(300).map { m ->
                val a = mmsAddrs(m.id).filter { !Groups.isToken(it.address) }
                Groups.Evidence(
                    addrKeys = a.filter { it.type == Groups.FROM || it.type == Groups.TO || it.type == Groups.CC }.map { Groups.key(it.address) }.filter { it.isNotEmpty() }.toSet(),
                    toKeys = a.filter { it.type == Groups.TO || it.type == Groups.CC }.map { Groups.key(it.address) }.filter { it.isNotEmpty() }.toSet(),
                    threadRecipients = recips[m.threadId]?.map { Groups.key(it) }?.toSet(),
                    isInbox = m.box == Telephony.Mms.MESSAGE_BOX_INBOX,
                    fromKey = a.firstOrNull { it.type == Groups.FROM }?.let { Groups.key(it.address) },
                )
            }
            Groups.guessSelf(ev, notSelf)?.let { keys += it }
        }
        selfKeys = keys
        rebuildGroupIndex()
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
        val want = if (box == Telephony.Mms.MESSAGE_BOX_INBOX) Groups.FROM else Groups.TO
        val rows = mmsAddrs(mid).filter { !Groups.isToken(it.address) }
        return (rows.firstOrNull { it.type == want } ?: rows.firstOrNull())?.address ?: ""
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

    fun mmsJson(m: MmsRow, withSizes: Boolean = false, address: String? = null, convId: String? = null, members: List<String> = membersOf(m)): JSONObject {
        val isGroup = members.size >= 2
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
            val addr = address ?: mmsAddress(m.id, m.box)
            put("id", "mms:${m.id}"); put("threadId", convId ?: conversationIdFor(m, members)); put("address", addr)
            if (isGroup) {
                put("group", true)
                if (m.box == Telephony.Mms.MESSAGE_BOX_INBOX) put("from", JSONObject().put("address", addr).put("name", nameFor(addr) ?: JSONObject.NULL))
            }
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

    /** Highest id of a downloaded inbox MMS (to spot new ones later). */
    fun maxInboxMmsId(): Long = mmsQuery("${Telephony.Mms.MESSAGE_BOX} = 1 AND ${Telephony.Mms.MESSAGE_TYPE} = 132", null, "${Telephony.Mms._ID} DESC LIMIT 1").firstOrNull()?.id ?: 0L

    /** Downloaded inbox MMS newer than `afterId`, oldest first. */
    fun newInboxMms(afterId: Long): List<MmsRow> =
        mmsQuery("${Telephony.Mms.MESSAGE_BOX} = 1 AND ${Telephony.Mms.MESSAGE_TYPE} = 132 AND ${Telephony.Mms._ID} > ?", arrayOf(afterId.toString()), "${Telephony.Mms._ID} ASC LIMIT 10")

    /** The Sent/Outbox row the system wrote for an MMS we just sent to `to` (one person or a group; best effort). */
    fun findRecentSentMms(to: List<String>, since: Long): JSONObject? {
        val want = Groups.groupKey(Groups.minusSelf(to, selfKeys))
        val rows = mmsQuery("${Telephony.Mms.MESSAGE_BOX} IN (2,4) AND ${Telephony.Mms.DATE} >= ?", arrayOf(((since - 120_000) / 1000).toString()), "${Telephony.Mms.DATE} DESC LIMIT 6")
        for (r in rows) {
            val mem = membersOf(r)
            if (Groups.groupKey(mem) == want) return mmsJson(r, members = mem)
        }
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
