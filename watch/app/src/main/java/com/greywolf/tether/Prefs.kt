package com.greywolf.tether

import android.content.Context
import android.content.SharedPreferences
import java.util.Base64

/** App storage: on/off, pairing code + cached derived keys, connection mode, relay URL. */
class Prefs(ctx: Context) {
    private val p: SharedPreferences = ctx.applicationContext.getSharedPreferences("tether", Context.MODE_PRIVATE)

    var enabled: Boolean
        get() = p.getBoolean("enabled", false)
        set(v) = p.edit().putBoolean("enabled", v).apply()

    /** "always" | "on_demand" */
    var mode: String
        get() = p.getString("mode", MODE_ALWAYS) ?: MODE_ALWAYS
        set(v) = p.edit().putString("mode", v).apply()

    var relayUrl: String
        get() = p.getString("relay", DEFAULT_RELAY) ?: DEFAULT_RELAY
        set(v) = p.edit().putString("relay", v.trim().ifEmpty { DEFAULT_RELAY }).apply()

    val code: String?
        get() = p.getString("code", null)

    /** Cached result of PBKDF2 (≈1 s on the watch), keyed to the code it came from. */
    fun keys(): TetherCrypto.Keys? {
        val code = code ?: return null
        val room = p.getString("roomId", null)
        val k = p.getString("encKey", null)
        if (room != null && k != null && p.getString("keysFor", null) == code) {
            return TetherCrypto.Keys(code, room, Base64.getDecoder().decode(k))
        }
        return null
    }

    /** Derives and stores keys for a code (call off the main thread). */
    fun setCode(code: String): TetherCrypto.Keys {
        val keys = TetherCrypto.deriveKeys(code)
        p.edit().putString("code", keys.code).putString("roomId", keys.roomId)
            .putString("encKey", Base64.getEncoder().encodeToString(keys.encKey)).putString("keysFor", keys.code).apply()
        return keys
    }

    /** Last clientMsgIds handled, so a replayed or retried sms.send never sends twice (survives restarts). */
    fun seenSend(clientMsgId: String): Boolean {
        val list = (p.getString("seen", "") ?: "").split('\n').filter { it.isNotEmpty() }
        if (clientMsgId in list) return true
        val next = (list + clientMsgId).takeLast(300)
        p.edit().putString("seen", next.joinToString("\n")).apply()
        return false
    }

    companion object {
        const val MODE_ALWAYS = "always"
        const val MODE_ON_DEMAND = "on_demand"
        const val DEFAULT_RELAY = "https://tether-relay-wy1m.onrender.com"
    }
}

/** Turns what's stored ("host", "https://host/", "wss://host") into an http(s) base without a trailing slash. */
object RelayUrl {
    fun httpBase(url: String): String {
        var u = url.trim().trimEnd('/')
        if (!Regex("^[a-zA-Z]+://").containsMatchIn(u)) u = "https://$u"
        return u.replaceFirst(Regex("^ws(s?)://"), "http$1://")
    }
}
