package com.greywolf.tether

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.telephony.SmsManager
import android.telephony.SmsMessage
import android.telephony.SubscriptionManager
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/**
 * Sends texts with SmsManager (multipart, a sent + delivered PendingIntent per part) and turns the results into
 * PROTOCOL.md sms.status payloads: queued → sent (every part RESULT_OK) → delivered (every part's report) | failed.
 * All methods run on the service's handler thread.
 */
class SmsSender(
    private val ctx: Context,
    private val repo: SmsRepo,
    private val handler: Handler,
    private val emit: (JSONObject) -> Unit,
    private val onSendingState: (blocked: Boolean, detail: String?) -> Unit,
    private val log: (String) -> Unit,
) {
    private class Pending(
        val clientMsgId: String, val to: String, val body: String, var threadId: String, var msgId: String,
        val parts: Int, val started: Long,
    ) {
        var sentOk = 0; var delivered = 0; var done = false; var sentReported = false
        var timeout: Runnable? = null
    }

    private val pending = HashMap<String, Pending>()
    private val reqCodes = AtomicInteger((System.currentTimeMillis() % 100000).toInt() * 10)

    fun hasPending() = pending.values.any { !it.sentReported }

    private fun status(p: Pending?, clientMsgId: String, st: String, code: String? = null, message: String? = null, withThread: Boolean = false) {
        val o = JSONObject().put("type", "sms.status").put("clientMsgId", clientMsgId).put("status", st)
        if (p != null) {
            o.put("threadId", p.threadId).put("msgId", p.msgId).put("date", p.started)
            if (withThread) p.threadId.toLongOrNull()?.let { o.put("thread", repo.thread(it, p.to)) }
        }
        if (code != null) o.put("error", JSONObject().put("code", code).put("message", message ?: "This text didn't send."))
        emit(o)
    }

    private fun smsManager(): SmsManager {
        val base: SmsManager = if (Build.VERSION.SDK_INT >= 31) ctx.getSystemService(SmsManager::class.java)
            else @Suppress("DEPRECATION") SmsManager.getDefault()
        var sub = SubscriptionManager.getDefaultSmsSubscriptionId()
        if (sub == SubscriptionManager.INVALID_SUBSCRIPTION_ID &&
            ctx.checkSelfPermission(Manifest.permission.READ_PHONE_STATE) == PackageManager.PERMISSION_GRANTED) {
            try {
                sub = ctx.getSystemService(SubscriptionManager::class.java)?.activeSubscriptionInfoList?.firstOrNull()?.subscriptionId
                    ?: SubscriptionManager.INVALID_SUBSCRIPTION_ID
            } catch (e: Exception) { }
        }
        if (sub == SubscriptionManager.INVALID_SUBSCRIPTION_ID) return base
        return if (Build.VERSION.SDK_INT >= 31) base.createForSubscriptionId(sub)
            else @Suppress("DEPRECATION") SmsManager.getSmsManagerForSubscriptionId(sub)
    }

    fun send(clientMsgId: String, toRaw: String, body: String) {
        val to = toRaw.trim()
        val digits = to.filter { it.isDigit() }
        if (digits.length < 3 || body.isBlank()) {
            status(null, clientMsgId, "failed", "bad_number", if (body.isBlank()) "There's no text to send." else "That doesn't look like a phone number.")
            return
        }
        if (ctx.checkSelfPermission(Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
            status(null, clientMsgId, "failed", "no_permission", "Tether on the watch doesn't have permission to send texts. Open Tether on the watch and allow SMS.")
            onSendingState(true, "Permission to send texts is off on the watch.")
            return
        }
        val tid = repo.threadIdFor(to)?.toString() ?: "new:$digits"
        val mgr: SmsManager
        val parts: ArrayList<String>
        try {
            mgr = smsManager()
            parts = mgr.divideMessage(body) ?: arrayListOf(body)
        } catch (e: Exception) {
            status(null, clientMsgId, "failed", "generic_failure", "The watch's texting service isn't available (${e.javaClass.simpleName}).")
            return
        }
        val p = Pending(clientMsgId, to, body, tid, "pending:$clientMsgId", parts.size.coerceAtLeast(1), System.currentTimeMillis())
        pending[clientMsgId] = p
        status(p, clientMsgId, "queued", withThread = true)
        log("Sending to ${repo.nameFor(to) ?: to}" + if (parts.size > 1) " (${parts.size} parts)" else "")

        val sentIntents = ArrayList<PendingIntent>(); val delivIntents = ArrayList<PendingIntent>()
        for (i in parts.indices) {
            sentIntents += pi(ACTION_SENT, clientMsgId, i)
            delivIntents += pi(ACTION_DELIVERED, clientMsgId, i)
        }
        try {
            if (parts.size <= 1) mgr.sendTextMessage(to, null, parts.firstOrNull() ?: body, sentIntents[0], delivIntents[0])
            else mgr.sendMultipartTextMessage(to, null, parts, sentIntents, delivIntents)
        } catch (e: SecurityException) {
            val granted = ctx.checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED
            if (granted) {
                val msg = "Samsung or your carrier blocked Tether from sending texts on this watch (the system refused even though SMS permission is on)."
                fail(p, "blocked_by_oem", msg)
                onSendingState(true, msg)
            } else fail(p, "no_permission", "Tether on the watch doesn't have permission to send texts.")
            return
        } catch (e: IllegalArgumentException) {
            fail(p, "bad_number", "That number or text couldn't be sent (${e.message ?: "invalid"}).")
            return
        } catch (e: Exception) {
            fail(p, "generic_failure", "The watch couldn't start sending this text (${e.javaClass.simpleName}).")
            return
        }
        p.timeout = Runnable {
            if (!p.done && !p.sentReported) fail(p, "timeout", "The watch didn't confirm this text was sent within 60 seconds. It may still go out; check before resending.")
        }.also { handler.postDelayed(it, 60_000) }
    }

    private fun pi(action: String, clientMsgId: String, part: Int): PendingIntent {
        val i = Intent(ctx, SmsResultReceiver::class.java).setAction(action)
            .putExtra(EXTRA_ID, clientMsgId).putExtra(EXTRA_PART, part)
        // Mutable: the system adds the delivery report PDU as an extra. The intent is explicit, so this is safe.
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
        return PendingIntent.getBroadcast(ctx, reqCodes.incrementAndGet(), i, flags)
    }

    private fun fail(p: Pending, code: String, message: String) {
        if (p.done) return
        p.done = true; p.sentReported = true
        p.timeout?.let { handler.removeCallbacks(it) }
        pending.remove(p.clientMsgId)
        status(p, p.clientMsgId, "failed", code, message)
        log("Send failed: $message")
    }

    /** From SmsResultReceiver (sent or delivered report for one part). */
    fun onResult(intent: Intent, resultCode: Int) {
        val id = intent.getStringExtra(EXTRA_ID) ?: return
        val p = pending[id] ?: return
        when (intent.action) {
            ACTION_SENT -> {
                if (resultCode == Activity.RESULT_OK) {
                    p.sentOk++
                    if (p.sentOk >= p.parts && !p.sentReported) {
                        p.sentReported = true
                        p.timeout?.let { handler.removeCallbacks(it) }
                        // The system writes the Sent row for non-default apps; pick up its real id/thread if we can.
                        handler.postDelayed({
                            repo.findRecent(p.to, p.body, false, p.started)?.let { row ->
                                p.msgId = row.optString("id", p.msgId); p.threadId = row.optString("threadId", p.threadId)
                            }
                            status(p, id, "sent", withThread = true)
                            log("Sent to ${repo.nameFor(p.to) ?: p.to}")
                            onSendingState(false, null)
                        }, 400)
                    }
                } else {
                    val (code, msg) = describe(resultCode, intent)
                    fail(p, code, msg)
                }
            }
            ACTION_DELIVERED -> {
                var st = 0
                try {
                    val pdu = intent.getByteArrayExtra("pdu")
                    val format = intent.getStringExtra("format")
                    if (pdu != null) st = SmsMessage.createFromPdu(pdu, format)?.status ?: 0
                } catch (e: Exception) { }
                when {
                    st >= 0x40 -> { // permanent/temporary failure reported by the network
                        handler.postDelayed({ status(p, id, "failed", "generic_failure", "The carrier reported this text wasn't delivered."); pending.remove(id); p.done = true }, 450)
                    }
                    st >= 0x20 -> { /* still pending at the network; wait for the final report */ }
                    else -> {
                        p.delivered++
                        if (p.delivered >= p.parts) {
                            pending.remove(id); p.done = true
                            handler.postDelayed({ status(p, id, "delivered") }, 500) // after the "sent" status
                        }
                    }
                }
            }
        }
    }

    private fun describe(rc: Int, intent: Intent): Pair<String, String> {
        val extra = intent.getIntExtra("errorCode", -1).let { if (it > 0) " (code $it)" else "" }
        return when (rc) {
            SmsManager.RESULT_ERROR_GENERIC_FAILURE -> "generic_failure" to
                "The watch couldn't send this text$extra. Usually that's weak signal or a carrier problem; if it happens every time, Samsung or the carrier may be blocking texts from other apps."
            SmsManager.RESULT_ERROR_RADIO_OFF -> "radio_off" to "The watch's mobile network is off (airplane mode or LTE turned off)."
            SmsManager.RESULT_ERROR_NULL_PDU -> "null_pdu" to "The watch couldn't build this text. Try shorter text or fewer emoji."
            SmsManager.RESULT_ERROR_NO_SERVICE -> "no_service" to "The watch has no mobile service right now."
            SmsManager.RESULT_ERROR_LIMIT_EXCEEDED -> "limit_exceeded" to "Android's limit on texts sent in a short time was reached. Wait a bit and try again."
            7, 8 -> "blocked_by_oem" to "The watch blocked sending to this short code."
            else -> "generic_failure" to "The watch couldn't send this text (error $rc)$extra."
        }
    }

    companion object {
        const val ACTION_SENT = "com.greywolf.tether.SMS_SENT"
        const val ACTION_DELIVERED = "com.greywolf.tether.SMS_DELIVERED"
        const val EXTRA_ID = "clientMsgId"
        const val EXTRA_PART = "part"
    }
}
