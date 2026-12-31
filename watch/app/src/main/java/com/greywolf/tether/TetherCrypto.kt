package com.greywolf.tether

import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Tether protocol v1 pairing + E2E crypto (PROTOCOL.md §1–2), byte-for-byte compatible with web/protocol.js.
 * Pure JVM: no Android classes, so the unit tests run it against the shared JS test vectors.
 */
object TetherCrypto {
    const val PBKDF2_ITERATIONS = 150_000
    const val ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ" // Crockford base32
    private val rng = SecureRandom()

    class Keys(val code: String, val roomId: String, val encKey: ByteArray)
    class Frame(val ivB64: String, val ctB64: String)

    /** Uppercase, drop separators, O→0, I/L→1, U→V. Returns 12 chars or null. */
    fun normalize(input: String?): String? {
        if (input == null) return null
        val s = input.uppercase()
            .replace(Regex("[\\s\\-_.]"), "")
            .replace('O', '0').replace('I', '1').replace('L', '1').replace('U', 'V')
        if (s.length != 12) return null
        if (s.any { it !in ALPHABET }) return null
        return s
    }

    fun format(code: String): String = (normalize(code) ?: code).chunked(4).joinToString("-")

    /** 12 random Crockford chars (60 bits), same as generatePairCode() in the web client. */
    fun generateCode(): String {
        val b = ByteArray(12); rng.nextBytes(b)
        return buildString { for (x in b) append(ALPHABET[x.toInt() and 31]) }
    }

    fun hmac(key: ByteArray, label: String): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(label.toByteArray(Charsets.UTF_8))
    }

    fun hex(b: ByteArray): String = buildString { for (x in b) append(String.format("%02x", x.toInt() and 0xff)) }

    /** master = PBKDF2-HMAC-SHA256(code, "tether/v1", 150000, 32 B); roomId = hex(HMAC(master,"tether/room"))[0..32]; encKey = HMAC(master,"tether/e2e"). */
    fun deriveKeys(pairCode: String): Keys {
        val code = normalize(pairCode) ?: throw IllegalArgumentException("Invalid pairing code")
        // The code is ASCII, so PBEKeySpec's char→byte conversion equals UTF-8 (what WebCrypto uses).
        val spec = PBEKeySpec(code.toCharArray(), "tether/v1".toByteArray(Charsets.UTF_8), PBKDF2_ITERATIONS, 256)
        val master = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        spec.clearPassword()
        val roomId = hex(hmac(master, "tether/room")).substring(0, 32)
        val encKey = hmac(master, "tether/e2e")
        master.fill(0)
        return Keys(code, roomId, encKey)
    }

    private fun aad(senderRole: String) = "tether/v1:$senderRole".toByteArray(Charsets.UTF_8)

    /** AES-256-GCM, random 12-byte IV, 128-bit tag, AAD = "tether/v1:" + senderRole. */
    fun seal(key: ByteArray, senderRole: String, plaintext: String, iv: ByteArray? = null): Frame {
        val nonce = iv ?: ByteArray(12).also { rng.nextBytes(it) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        c.updateAAD(aad(senderRole))
        val ct = c.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val enc = Base64.getEncoder()
        return Frame(enc.encodeToString(nonce), enc.encodeToString(ct))
    }

    /** Throws on a bad tag (wrong key, wrong role, tampering); callers drop such frames silently. */
    fun open(key: ByteArray, senderRole: String, ivB64: String, ctB64: String): String {
        val dec = Base64.getDecoder()
        val iv = dec.decode(ivB64)
        require(iv.size == 12) { "bad iv" }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
        c.updateAAD(aad(senderRole))
        return String(c.doFinal(dec.decode(ctB64)), Charsets.UTF_8)
    }

    // ---------- binary frames (pictures, PROTOCOL.md §5) ----------
    private fun binAad(senderRole: String) = "tether/v1:bin:$senderRole".toByteArray(Charsets.UTF_8)

    /** Seal a chunk → iv(12) + ciphertext+tag. Wrap with Transfers.frame(route, …) before sending. */
    fun sealBin(key: ByteArray, senderRole: String, plain: ByteArray, iv: ByteArray? = null): ByteArray {
        val nonce = iv ?: ByteArray(12).also { rng.nextBytes(it) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        c.updateAAD(binAad(senderRole))
        return nonce + c.doFinal(plain)
    }

    /** Open iv(12)+ciphertext+tag; throws when it isn't ours. */
    fun openBin(key: ByteArray, senderRole: String, sealed: ByteArray): ByteArray {
        require(sealed.size >= 28) { "short" }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, sealed, 0, 12))
        c.updateAAD(binAad(senderRole))
        return c.doFinal(sealed, 12, sealed.size - 12)
    }
}
