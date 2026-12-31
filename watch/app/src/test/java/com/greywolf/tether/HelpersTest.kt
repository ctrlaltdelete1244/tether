package com.greywolf.tether

import org.junit.Assert.assertEquals
import org.junit.Test

class HelpersTest {
    @Test fun phoneKeyMatchesJs() {
        assertEquals("2185550142", SmsRepo.phoneKey("+1 (218) 555-0142"))
        assertEquals("72975", SmsRepo.phoneKey("72975"))
        assertEquals("", SmsRepo.phoneKey(null))
    }
    @Test fun relayBase() {
        assertEquals("https://tether-relay.onrender.com", RelayUrl.httpBase("tether-relay.onrender.com/"))
        assertEquals("https://tether-relay-wy1m.onrender.com", Prefs.DEFAULT_RELAY)
        assertEquals("https://x.y", RelayUrl.httpBase("wss://x.y"))
        assertEquals("http://localhost:8787", RelayUrl.httpBase("http://localhost:8787"))
    }
}
