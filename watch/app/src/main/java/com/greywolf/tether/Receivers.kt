package com.greywolf.tether

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony

/** Sent/delivered reports for texts Tether sent. */
class SmsResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val rc = resultCode
        if (intent.action == MmsSender.ACTION_MMS_SENT) TetherService.instance?.post { it.mms?.onResult(intent, rc) }
        else TetherService.instance?.post { it.sender?.onResult(intent, rc) }
    }
}

/** Incoming texts (SMS_RECEIVED is delivered to every app holding RECEIVE_SMS, not just the default SMS app). */
class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val parts = try { Telephony.Sms.Intents.getMessagesFromIntent(intent) } catch (e: Exception) { null } ?: return
        // Join multipart texts per sender.
        val bySender = LinkedHashMap<String, Pair<StringBuilder, Long>>()
        for (m in parts) {
            if (m == null) continue
            val from = m.displayOriginatingAddress ?: m.originatingAddress ?: continue
            val e = bySender.getOrPut(from) { StringBuilder() to m.timestampMillis }
            e.first.append(m.displayMessageBody ?: m.messageBody ?: "")
        }
        val svc = TetherService.instance ?: return
        for ((from, v) in bySender) svc.post { it.onIncomingSms(from, v.first.toString(), System.currentTimeMillis()) }
    }
}

/** Restarts the connection after a reboot if Tether was on. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val a = intent.action ?: return
        if (a != Intent.ACTION_BOOT_COMPLETED && a != Intent.ACTION_MY_PACKAGE_REPLACED) return
        if (Prefs(context).enabled && Prefs(context).code != null) {
            try { TetherService.start(context) } catch (e: Exception) { /* background start not allowed: user opens the app */ }
        }
    }
}
