package com.greywolf.tether

/**
 * Group conversations (PROTOCOL.md §6). Pure JVM helpers, unit tested.
 *
 * Why this exists: when the default SMS app stores an incoming group MMS with group messaging off (or the watch's
 * messaging app doesn't do groups), Android's PduPersister files it under a thread made from the SENDER only, so a
 * group chat lands in one 1:1 thread per sender. Tether therefore groups MMS by who is actually on the message
 * (From + To + Cc in content://mms/<id>/addr, minus the user's own number) instead of trusting thread_id alone.
 * A group that has no real Android thread gets a virtual id "g:<key>.<key>…" (sorted 10-digit keys).
 */
object Groups {
    const val FROM = 137
    const val TO = 151
    const val CC = 130
    const val BCC = 129
    const val PREFIX = "g:"

    data class Addr(val address: String, val type: Int)

    fun isToken(a: String?) = a == null || a.isBlank() || a == "insert-address-token"

    /** Matching key: last 10 digits for numbers, lowercase for e-mail addresses. */
    fun key(a: String?): String {
        val t = (a ?: "").trim()
        if (t.contains('@')) return t.lowercase()
        return SmsRepo.phoneKey(t)
    }

    /** Everyone on the message except the user: From, To, Cc (sender first), unique by key. */
    fun members(addrs: List<Addr>, self: Set<String>): List<String> {
        val out = LinkedHashMap<String, String>()
        for (a in addrs.sortedBy { if (it.type == FROM) 0 else 1 }) {
            if (a.type != FROM && a.type != TO && a.type != CC) continue
            if (isToken(a.address)) continue
            val k = key(a.address)
            if (k.isEmpty() || k in self) continue
            out.putIfAbsent(k, a.address)
        }
        return out.values.toList()
    }

    fun minusSelf(addresses: List<String>, self: Set<String>): List<String> {
        val out = LinkedHashMap<String, String>()
        for (a in addresses) { val k = key(a); if (k.isNotEmpty() && k !in self) out.putIfAbsent(k, a) }
        return out.values.toList()
    }

    fun groupKey(members: List<String>): String = members.map { key(it) }.filter { it.isNotEmpty() }.toSortedSet().joinToString(".")
    fun virtualId(members: List<String>) = PREFIX + groupKey(members)
    fun isVirtual(id: String) = id.startsWith(PREFIX)
    fun keysOf(id: String): Set<String>? =
        if (!isVirtual(id)) null else id.removePrefix(PREFIX).split('.').filter { it.isNotEmpty() }.toSet().takeIf { it.isNotEmpty() }

    /** Members sorted by key, so a group's order doesn't change with whoever wrote last. */
    fun stableOrder(members: List<String>) = members.sortedBy { key(it) }

    /** Recipient list for a send: trimmed, non-blank, unique by key, at most `max`. */
    fun cleanRecipients(raw: List<String>, max: Int = 20): List<String> {
        val out = LinkedHashMap<String, String>()
        for (r in raw) { val t = r.trim(); val k = key(t); if (k.length >= 3) out.putIfAbsent(k, t) }
        return out.values.take(max)
    }

    /** "Kyle, Micah +2" from display names (or numbers). */
    fun title(names: List<String>, shown: Int = 2): String {
        val firsts = names.map { n -> if (n.any { it.isLetter() }) n.trim().split(Regex("\\s+")).first() else n }
        return if (firsts.size <= shown + 1) firsts.joinToString(", ") else firsts.take(shown).joinToString(", ") + " +${firsts.size - shown}"
    }

    /**
     * Inbox MMS evidence for guessing the user's own number when the SIM doesn't report it.
     * `addrKeys` = keys of every From/To/Cc on the message; `threadRecipients` = keys Android stored for its thread
     * (canonical addresses never include the user); `isInbox` = received message.
     */
    class Evidence(val addrKeys: Set<String>, val toKeys: Set<String>, val threadRecipients: Set<String>?, val isInbox: Boolean, val fromKey: String?)

    /**
     * 1. Strong: on an inbox MMS, the one address that isn't one of its thread's recipients is the user.
     * 2. Fallback: the key that appears in the To/Cc of the most inbox MMS, never as a sender, never as a recipient of
     *    something the user sent, and never as an SMS address (`notSelf`); it must be on at least half of them.
     */
    fun guessSelf(ev: List<Evidence>, notSelf: Set<String>): String? {
        val strong = HashMap<String, Int>()
        for (e in ev) {
            if (!e.isInbox || e.threadRecipients.isNullOrEmpty()) continue
            val extra = e.addrKeys - e.threadRecipients
            if (extra.size == 1) strong.merge(extra.first(), 1, Int::plus)
        }
        pickTop(strong)?.let { return it }
        val excluded = HashSet(notSelf)
        for (e in ev) {
            if (e.isInbox) e.fromKey?.let { excluded += it } else excluded += e.toKeys
        }
        val count = HashMap<String, Int>()
        var n = 0
        for (e in ev) {
            if (!e.isInbox || e.toKeys.isEmpty()) continue
            n++
            for (k in e.toKeys) if (k !in excluded) count.merge(k, 1, Int::plus)
        }
        val top = pickTop(count) ?: return null
        return if (count.getValue(top) * 2 >= n) top else null
    }

    private fun pickTop(m: Map<String, Int>): String? {
        val best = m.maxByOrNull { it.value } ?: return null
        return if (m.values.count { it == best.value } > 1) null else best.key
    }
}
