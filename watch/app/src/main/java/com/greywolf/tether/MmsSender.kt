package com.greywolf.tether

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.telephony.CarrierConfigManager
import android.telephony.SmsManager
import org.json.JSONObject
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

/**
 * Sends picture messages: builds an m-send-req (MmsPdu), hands it to the system MMS service with
 * SmsManager.sendMultimediaMessage, and reports sms.status queued → sent | failed (MMS has no delivery reports here).
 * Runs on the service's handler thread.
 */
class MmsSender(
    private val ctx: Context,
    private val repo: SmsRepo,
    private val sms: () -> SmsManager,
    private val handler: Handler,
    private val emit: (JSONObject) -> Unit,
    private val log: (String) -> Unit,
) {
    class Attachment(val mime: String, val name: String, val bytes: ByteArray)
    private class Pending(val clientMsgId: String, val to: List<String>, val file: File, val started: Long, var threadId: String, var msgId: String) {
        var done = false; var timeout: Runnable? = null
    }
    private val pending = HashMap<String, Pending>()
    private val reqCodes = AtomicInteger((System.currentTimeMillis() % 100000).toInt() * 10 + 5)

    fun hasPending() = pending.isNotEmpty()

    /** What the carrier allows, for hello.ack: {maxBytes, maxWidth?, maxHeight?, source, enabled}. */
    fun caps(): JSONObject {
        val o = JSONObject()
        var max = 0; var w = 0; var h = 0; var enabled = true; var source = "default"
        try {
            val b = sms().carrierConfigValues
            max = b.getInt(SmsManager.MMS_CONFIG_MAX_MESSAGE_SIZE, 0)
            w = b.getInt(SmsManager.MMS_CONFIG_MAX_IMAGE_WIDTH, 0); h = b.getInt(SmsManager.MMS_CONFIG_MAX_IMAGE_HEIGHT, 0)
            enabled = b.getBoolean(SmsManager.MMS_CONFIG_MMS_ENABLED, true)
            if (max > 0) source = "carrier"
        } catch (e: Exception) { }
        if (max <= 0) try {
            val cc = ctx.getSystemService(CarrierConfigManager::class.java)?.config
            if (cc != null) {
                max = cc.getInt(CarrierConfigManager.KEY_MMS_MAX_MESSAGE_SIZE_INT, 0)
                if (w <= 0) w = cc.getInt(CarrierConfigManager.KEY_MMS_MAX_IMAGE_WIDTH_INT, 0)
                if (h <= 0) h = cc.getInt(CarrierConfigManager.KEY_MMS_MAX_IMAGE_HEIGHT_INT, 0)
                if (max > 0) source = "carrier"
            }
        } catch (e: Exception) { }
        if (max <= 0) max = DEFAULT_MAX_BYTES
        o.put("maxBytes", max).put("source", source).put("enabled", enabled)
        if (w > 0) o.put("maxWidth", w)
        if (h > 0) o.put("maxHeight", h)
        return o
    }

    private fun status(p: Pending?, clientMsgId: String, st: String, code: String? = null, message: String? = null, withThread: Boolean = false) {
        val o = JSONObject().put("type", "sms.status").put("clientMsgId", clientMsgId).put("status", st)
        if (p != null) {
            o.put("threadId", p.threadId).put("msgId", p.msgId).put("date", p.started)
            if (withThread && !p.threadId.startsWith("new:")) o.put("thread", repo.thread(p.threadId, p.to.first()))
        }
        if (code != null) o.put("error", JSONObject().put("code", code).put("message", message ?: "This picture message didn't send."))
        emit(o)
    }

    fun send(clientMsgId: String, toRaw: String, body: String, atts: List<Attachment>) = send(clientMsgId, listOf(toRaw), body, atts)

    /** One MMS to everyone in `toRaw` (a group message when there are 2+). Text-only is fine: it goes as a text/plain part. */
    fun send(clientMsgId: String, toRaw: List<String>, body: String, atts: List<Attachment>) {
        val to = Groups.cleanRecipients(toRaw)
        if (to.isEmpty()) { status(null, clientMsgId, "failed", "bad_number", "That doesn't look like a phone number."); return }
        if (body.isBlank() && atts.isEmpty()) { status(null, clientMsgId, "failed", "bad_request", "There's nothing to send."); return }
        val group = to.size >= 2
        val what = if (atts.isEmpty()) "group text" else if (group) "group picture message" else "picture"
        if (ctx.checkSelfPermission(Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
            status(null, clientMsgId, "failed", "no_permission", "Tether on the watch doesn't have permission to send messages. Open Tether on the watch and allow SMS."); return
        }
        val caps = caps()
        if (!caps.optBoolean("enabled", true)) { status(null, clientMsgId, "failed", "mms_unsupported", "Picture and group messages (MMS) are turned off for this carrier on the watch."); return }
        val pdu = try {
            MmsPdu.encodeSendReq(to, body.ifBlank { null }, atts.mapIndexed { i, a -> MmsPdu.Part(a.mime, a.name.ifBlank { "image$i" }, a.bytes, "image$i") },
                "T" + java.lang.Long.toHexString(System.currentTimeMillis()) + Integer.toHexString(reqCodes.incrementAndGet()), System.currentTimeMillis() / 1000)
        } catch (e: Exception) { status(null, clientMsgId, "failed", "generic_failure", "The watch couldn't build this $what (${e.javaClass.simpleName})."); return }
        val max = caps.optInt("maxBytes", DEFAULT_MAX_BYTES)
        if (pdu.size > max + max / 20) {
            status(null, clientMsgId, "failed", "mms_too_big", "This picture message is ${pdu.size / 1024} KB; your carrier allows ${max / 1024} KB. Try a smaller picture."); return
        }
        val file = File(MmsFileProvider.dir(ctx), "send-" + clientMsgId.filter { it.isLetterOrDigit() }.take(40) + ".pdu")
        try { file.writeBytes(pdu) } catch (e: Exception) { status(null, clientMsgId, "failed", "generic_failure", "The watch is out of storage for this picture."); return }
        val tid = (if (group) repo.groupThreadIdFor(to) else repo.threadIdFor(to.first()))?.toString()
            ?: if (group) Groups.virtualId(to) else "new:${to.first().filter { it.isDigit() }}"
        val p = Pending(clientMsgId, to, file, System.currentTimeMillis(), tid, "pending:$clientMsgId")
        pending[clientMsgId] = p
        status(p, clientMsgId, "queued", withThread = true)
        log("Sending $what to ${label(to)} (${pdu.size / 1024} KB)")
        val intent = Intent(ctx, SmsResultReceiver::class.java).setAction(ACTION_MMS_SENT).putExtra(SmsSender.EXTRA_ID, clientMsgId)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
        val pi = PendingIntent.getBroadcast(ctx, reqCodes.incrementAndGet(), intent, flags)
        try {
            sms().sendMultimediaMessage(ctx, MmsFileProvider.uriFor(ctx, file), null, null, pi)
        } catch (e: SecurityException) {
            fail(p, "blocked_by_oem", "Samsung or your carrier blocked Tether from sending picture messages on this watch (${e.message ?: "SecurityException"})."); return
        } catch (e: Exception) {
            fail(p, "mms_unsupported", "The watch couldn't start a picture message (${e.javaClass.simpleName}: ${e.message ?: ""}).".replace(": )", ")")); return
        }
        p.timeout = Runnable { if (!p.done) fail(p, "timeout", "The watch didn't confirm the picture message within 3 minutes. It may still go out; check before resending.") }
            .also { handler.postDelayed(it, 180_000) }
    }

    private fun label(to: List<String>) = if (to.size == 1) (repo.nameFor(to[0]) ?: to[0]) else Groups.title(to.map { repo.nameFor(it) ?: it })

    private fun fail(p: Pending, code: String, message: String) {
        if (p.done) return
        p.done = true
        p.timeout?.let { handler.removeCallbacks(it) }
        pending.remove(p.clientMsgId)
        p.file.delete()
        status(p, p.clientMsgId, "failed", code, message)
        log("Picture message failed: $message")
    }

    /** From SmsResultReceiver (ACTION_MMS_SENT). */
    fun onResult(intent: Intent, resultCode: Int) {
        val id = intent.getStringExtra(SmsSender.EXTRA_ID) ?: return
        val p = pending[id] ?: return
        if (resultCode == Activity.RESULT_OK) {
            p.done = true
            p.timeout?.let { handler.removeCallbacks(it) }
            pending.remove(id)
            p.file.delete()
            handler.postDelayed({
                repo.findRecentSentMms(p.to, p.started)?.let { row -> p.msgId = row.optString("id", p.msgId); p.threadId = row.optString("threadId", p.threadId) }
                status(p, id, "sent", withThread = true)
                log("Sent to ${label(p.to)}")
            }, 600)
        } else {
            val http = intent.getIntExtra(SmsManager.EXTRA_MMS_HTTP_STATUS, 0)
            val (code, msg) = describe(resultCode, http)
            fail(p, code, msg)
        }
    }

    private fun describe(rc: Int, http: Int): Pair<String, String> {
        val h = if (http > 0) " (HTTP $http)" else ""
        return when (rc) {
            SmsManager.MMS_ERROR_NO_DATA_NETWORK, SmsManager.MMS_ERROR_DATA_DISABLED -> "mms_no_data" to
                "Picture messages need the watch's mobile data (LTE). Turn on mobile data on the watch and try again."
            SmsManager.MMS_ERROR_UNABLE_CONNECT_MMS -> "mms_no_data" to "The watch couldn't connect to the carrier's picture-message server$h. Check that LTE is on."
            SmsManager.MMS_ERROR_INVALID_APN, SmsManager.MMS_ERROR_CONFIGURATION_ERROR -> "mms_unsupported" to
                "The watch isn't set up for picture messages on this carrier (MMS settings/APN missing)."
            SmsManager.MMS_ERROR_HTTP_FAILURE -> "generic_failure" to "The carrier's picture-message server refused it$h. It may be too big."
            SmsManager.MMS_ERROR_IO_ERROR -> "generic_failure" to "The watch couldn't read the picture to send it."
            SmsManager.MMS_ERROR_RETRY -> "generic_failure" to "The carrier asked to try again later."
            SmsManager.MMS_ERROR_INVALID_SUBSCRIPTION_ID, SmsManager.MMS_ERROR_INACTIVE_SUBSCRIPTION -> "no_service" to "The watch's mobile plan isn't active right now."
            else -> "generic_failure" to "The picture message didn't send (error $rc)$h."
        }
    }

    companion object {
        const val ACTION_MMS_SENT = "com.greywolf.tether.MMS_SENT"
        const val DEFAULT_MAX_BYTES = 300 * 1024
    }
}
