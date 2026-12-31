package com.greywolf.tether

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import com.greywolf.tether.Groups.Addr

class GroupsTest {
    private val me = "+1 218 555 0100"
    private val kyle = "+12185550142"; private val micah = "7015550119"; private val ava = "(218) 555-0105"

    @Test fun membersDropSelfAndToken() {
        val inbox = listOf(Addr(kyle, Groups.FROM), Addr(me, Groups.TO), Addr(micah, Groups.TO), Addr(ava, Groups.CC))
        assertEquals(listOf(kyle, micah, ava), Groups.members(inbox, setOf(Groups.key(me))))
        val sent = listOf(Addr("insert-address-token", Groups.FROM), Addr(kyle, Groups.TO), Addr(micah, Groups.TO))
        assertEquals(listOf(kyle, micah), Groups.members(sent, setOf(Groups.key(me))))
        val oneToOne = listOf(Addr(kyle, Groups.FROM), Addr(me, Groups.TO))
        assertEquals(listOf(kyle), Groups.members(oneToOne, setOf(Groups.key(me))))
    }

    @Test fun sameGroupSameKeyWhoeverSends() {
        val self = setOf(Groups.key(me))
        val fromKyle = Groups.members(listOf(Addr(kyle, Groups.FROM), Addr(me, Groups.TO), Addr(micah, Groups.TO)), self)
        val fromMicah = Groups.members(listOf(Addr(micah, Groups.FROM), Addr("+1 (218) 555-0100", Groups.TO), Addr("12185550142", Groups.TO)), self)
        val mine = Groups.members(listOf(Addr("insert-address-token", Groups.FROM), Addr(micah, Groups.TO), Addr(kyle, Groups.TO)), self)
        assertEquals("2185550142.7015550119", Groups.groupKey(fromKyle))
        assertEquals(Groups.groupKey(fromKyle), Groups.groupKey(fromMicah))
        assertEquals(Groups.groupKey(fromKyle), Groups.groupKey(mine))
        assertEquals("g:2185550142.7015550119", Groups.virtualId(fromMicah))
        assertEquals(setOf("2185550142", "7015550119"), Groups.keysOf("g:2185550142.7015550119"))
        assertNull(Groups.keysOf("42"))
    }

    @Test fun titles() {
        assertEquals("Kyle, Micah", Groups.title(listOf("Kyle Voeller", "Micah Bennett")))
        assertEquals("Kyle, Micah, Ava", Groups.title(listOf("Kyle Voeller", "Micah Bennett", "Ava")))
        assertEquals("Kyle, Micah +2", Groups.title(listOf("Kyle", "Micah", "Ava", "+17015550188")))
    }

    @Test fun cleanRecipients() {
        assertEquals(listOf("+12185550142", "7015550119"), Groups.cleanRecipients(listOf(" +12185550142", "", "(218) 555-0142", "7015550119", "1")))
    }

    @Test fun guessSelfStrongFromThreadRecipients() {
        val k = Groups.key(kyle); val m = Groups.key(micah); val s = Groups.key(me)
        val ev = listOf(
            Groups.Evidence(setOf(k, s), setOf(s), setOf(k), true, k),               // 1:1 picture from Kyle
            Groups.Evidence(setOf(k, s, m), setOf(s, m), setOf(k), true, k),         // split group copy: 2 extras, no vote
        )
        assertEquals(s, Groups.guessSelf(ev, emptySet()))
    }

    @Test fun guessSelfFallbackCount() {
        val k = Groups.key(kyle); val m = Groups.key(micah); val a = Groups.key(ava); val s = Groups.key(me)
        val ev = listOf(
            Groups.Evidence(setOf(k, s, m, a), setOf(s, m, a), null, true, k),
            Groups.Evidence(setOf(m, s, k, a), setOf(s, k, a), null, true, m),
            Groups.Evidence(setOf(a, s, k, m), setOf(s, k, m), null, true, a),
        )
        assertEquals(s, Groups.guessSelf(ev, emptySet()))
        // a single group message is a tie between me and the other recipient, unless SMS history rules one out
        val one = listOf(Groups.Evidence(setOf(k, s, m), setOf(s, m), null, true, k))
        assertNull(Groups.guessSelf(one, emptySet()))
        assertEquals(s, Groups.guessSelf(one, setOf(m)))
        assertTrue(Groups.guessSelf(emptyList(), emptySet()) == null)
    }
}
