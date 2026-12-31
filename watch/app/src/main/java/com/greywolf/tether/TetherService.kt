package com.greywolf.tether

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.telephony.TelephonyManager
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.math.min
import kotlin.random.Random

/**
 * Foreground service: keeps one WebSocket to the relay (role=watch), decrypts client requests, answers from the
 * SMS/Contacts providers and sends texts. Everything runs on one handler thread ("tether") so state needs no locks.
 */
class TetherService : Service() {
    // ---------- UI-facing state (read on the main thread through Status) ----------
    data class Status(val state: String, val detail: String, val clients: Int, val blocked: String?)
    data class Event(val time: Long, val text: String)

    private lateinit var thread: HandlerThread
    private lateinit var h: Handler
    private lateinit var prefs: Prefs
    private lateinit var repo: SmsRepo
    var sender: SmsSender? = null
        private set

    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private var ws: WebSocket? = null
    private var wsGen = 0
    private var keys: TetherCrypto.Keys? = null
    private var attempt = 0
    private var clients = 0
    private var state = "off"
    private var detail = ""
    private var blockedDetail: String? = null
    private var stopped = false
    private var idleDisconnect: Runnable? = null
    private var retry: Runnable? = null
    private var pingTask: Runnable? = null
    private var netCallback: ConnectivityManager.NetworkCallback? = null
    private var lastStatusJson: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        repo = SmsRepo(this)
        thread = HandlerThread("tether").also { it.start() }
        h = Handler(thread.looper)
        sender = SmsSender(this, repo, h, emit = { send(it, null) }, onSendingState = ::setBlocked, log = ::event)
        createChannel()
        startFg("Starting…")
        instance = this
        registerNetwork()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startFg(notifText())
        when (intent?.action) {
            ACTION_STOP -> { h.post { shutdown() }; return START_NOT_STICKY }
            ACTION_RECONNECT -> h.post { stopSocket("reconnect"); attempt = 0; connect() }
            else -> h.post { if (ws == null && retry == null) connect() else if (state == "idle" || state == "retry") { cancelRetry(); connect() } }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        instance = null
        stopped = true
        unregisterNetwork()
        h.post { stopSocket("bye"); thread.quitSafely() }
        publish("off", "")
        super.onDestroy()
    }

    fun post(block: (TetherService) -> Unit) { h.post { block(this) } }

    // ---------- connection ----------
    private fun connect() {
        if (stopped) return
        cancelRetry()
        if (ws != null) return
        val k = keys ?: prefs.keys() ?: prefs.code?.let { publish("connecting", "Preparing keys…"); prefs.setCode(it) }
        if (k == null) { publish("error", "No pairing code"); return }
        keys = k
        if (!isOnline()) { scheduleRetry("No internet on the watch"); return }
        val base = httpBase(prefs.relayUrl)
        val gen = ++wsGen
        publish("waking", "Waking the relay…")
        // GET /health first: wakes a sleeping Render free instance (can take ~30–60 s).
        val healthClient = http.newBuilder().callTimeout(100, TimeUnit.SECONDS).readTimeout(100, TimeUnit.SECONDS).build()
        healthClient.newCall(Request.Builder().url("$base/health").build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) { h.post { if (gen == wsGen) scheduleRetry("Relay didn't answer (${e.javaClass.simpleName})") } }
            override fun onResponse(call: Call, response: Response) {
                val ok = response.isSuccessful; response.close()
                h.post { if (gen == wsGen) { if (ok) openSocket(base, k, gen) else scheduleRetry("Relay answered ${response.code}") } }
            }
        })
    }

    private fun openSocket(base: String, k: TetherCrypto.Keys, gen: Int) {
        if (stopped || gen != wsGen) return
        publish("connecting", "Connecting…")
        val url = base.replaceFirst(Regex("^http"), "ws") + "/ws?v=1&role=watch&room=${k.roomId}"
        ws = http.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { h.post { if (gen == wsGen) onOpened() } }
            override fun onMessage(webSocket: WebSocket, text: String) { h.post { if (gen == wsGen) onFrame(text) } }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { h.post { if (gen == wsGen) onLost(code, reason) } }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { h.post { if (gen == wsGen) onLost(-1, t.javaClass.simpleName + (t.message?.let { ": $it" } ?: "")) } }
        })
    }

    private fun onOpened() {
        attempt = 0
        publish("connected", "")
        event("Connected to relay")
        // App-level ping too (PROTOCOL.md §2): the relay drops sockets silent for > 70 s.
        pingTask?.let { h.removeCallbacks(it) }
        pingTask = object : Runnable { override fun run() { ws?.send("{\"t\":\"ping\"}"); h.postDelayed(this, 25_000) } }.also { h.postDelayed(it, 25_000) }
    }

    private fun onLost(code: Int, reason: String) {
        ws = null
        pingTask?.let { h.removeCallbacks(it) }
        val hadClients = clients > 0
        clients = 0
        if (stopped) return
        when (code) {
            4001 -> { event("Relay rejected the pairing parameters"); scheduleRetry("Relay rejected this pairing", 60_000) }
            4002 -> scheduleRetry("Another Tether watch took over this code", 30_000)
            4008 -> scheduleRetry("Relay rate limit", 15_000)
            1000 -> if (state != "idle") scheduleRetry("Connection closed")
            else -> { if (hadClients) event("Connection lost"); scheduleRetry(if (reason.isBlank()) "Connection lost" else reason) }
        }
    }

    private fun scheduleRetry(why: String, minDelay: Long = 0) {
        if (stopped) return
        cancelRetry()
        val delay = maxOf(minDelay, min(60_000L, 1000L shl min(attempt, 6)) + Random.nextLong(0, 800))
        attempt++
        publish("retry", "$why · retrying in ${(delay + 999) / 1000} s")
        retry = Runnable { retry = null; connect() }.also { h.postDelayed(it, delay) }
    }

    private fun cancelRetry() { retry?.let { h.removeCallbacks(it) }; retry = null }

    private fun stopSocket(reason: String) {
        wsGen++
        cancelRetry()
        idleDisconnect?.let { h.removeCallbacks(it) }; idleDisconnect = null
        pingTask?.let { h.removeCallbacks(it) }
        ws?.close(1000, reason); ws = null
        clients = 0
    }

    private fun shutdown() {
        stopped = true
        stopSocket("off")
        publish("off", "")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    // ---------- on-demand mode ----------
    /** In on_demand mode the watch stays connected only while a client (browser) is connected or the watch app is open;
     *  otherwise it disconnects after 30 s and looks again every 2 minutes. */
    private fun evaluateOnDemand() {
        idleDisconnect?.let { h.removeCallbacks(it) }; idleDisconnect = null
        if (prefs.mode != Prefs.MODE_ON_DEMAND || ws == null) return
        if (clients > 0 || uiVisible) return
        idleDisconnect = Runnable {
            idleDisconnect = null
            if (clients == 0 && !uiVisible && sender?.hasPending() != true && prefs.mode == Prefs.MODE_ON_DEMAND) {
                stopSocket("idle")
                publish("idle", "No devices open · next check in 2 min")
                retry = Runnable { retry = null; connect() }.also { h.postDelayed(it, CHECK_EVERY_MS) }
                scheduleAlarm()
            }
        }.also { h.postDelayed(it, 30_000) }
    }

    private fun scheduleAlarm() {
        val am = getSystemService(AlarmManager::class.java) ?: return
        val pi = PendingIntent.getService(this, 7, Intent(this, TetherService::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_EVERY_MS, pi)
    }

    fun uiChanged() = h.post {
        if (uiVisible && (state == "idle" || state == "retry")) { cancelRetry(); attempt = 0; connect() }
        evaluateOnDemand()
    }

    // ---------- frames ----------
    private fun onFrame(text: String) {
        val f = try { JSONObject(text) } catch (e: Exception) { return }
        when (f.optString("t")) {
            "pong" -> {}
            "relay" -> when (f.optString("ev")) {
                "hello" -> { clients = f.optInt("clients", 0); publish("connected", ""); evaluateOnDemand() }
                "peer" -> if (f.optString("role") == "client") {
                    clients = f.optInt("clients", clients)
                    event(if (f.optBoolean("online")) "A device connected" else "A device disconnected")
                    publish("connected", ""); evaluateOnDemand()
                }
                "error" -> event("Relay: " + f.optString("message", f.optString("code")))
            }
            "msg" -> {
                val k = keys ?: return
                val plain = try { TetherCrypto.open(k.encKey, "client", f.getString("iv"), f.getString("ct")) } catch (e: Exception) { return } // not for us
                val from = f.optString("from").ifEmpty { null }
                val msg = try { JSONObject(plain) } catch (e: Exception) { return }
                withWakeLock { handle(msg, from) }
            }
        }
    }

    private fun handle(m: JSONObject, from: String?) {
        when (m.optString("type")) {
            "hello" -> {
                send(helloAck(), from)
                send(watchStatus(), from)
            }
            "sync.request" -> send(JSONObject().put("type", "sync").put("threads", repo.threads(m.optInt("limit", 50).coerceIn(1, 200))), from)
            "thread.request" -> {
                val tid = m.optString("threadId")
                val before = if (m.has("before") && !m.isNull("before")) m.optLong("before") else null
                val (msgs, more) = repo.messages(tid, before, m.optInt("limit", 50).coerceIn(1, 200))
                send(JSONObject().put("type", "thread").put("threadId", tid).put("messages", msgs).put("hasMore", more), from)
            }
            "contacts.request" -> send(JSONObject().put("type", "contacts").put("contacts", repo.contacts()), from)
            "sms.send" -> {
                val id = m.optString("clientMsgId")
                if (id.isEmpty()) { send(err("bad_request", "Missing clientMsgId", "sms.send"), from); return }
                if (prefs.seenSend(id)) return // replayed or retried frame: never send the same text twice
                sender?.send(id, m.optString("to"), m.optString("body"))
            }
            "thread.read" -> { /* non-default SMS apps can't mark messages read */ }
            else -> send(err("unknown_type", "The watch doesn't know \"${m.optString("type")}\" (Tether watch ${BuildConfig.VERSION_NAME}).", m.optString("type")), from)
        }
    }

    private fun err(code: String, message: String, ref: String?) = JSONObject().put("type", "error").put("code", code).put("message", message).apply { if (ref != null) put("ref", ref) }

    /** Seal and send; `to` = one client, null = every client in the room. */
    private fun send(payload: JSONObject, to: String?) {
        val k = keys ?: return
        val sock = ws ?: return
        val fr = TetherCrypto.seal(k.encKey, "watch", payload.toString())
        val o = JSONObject().put("t", "msg").put("iv", fr.ivB64).put("ct", fr.ctB64)
        if (to != null) o.put("to", to)
        sock.send(o.toString())
    }

    private fun perms() = JSONObject()
        .put("send", has(Manifest.permission.SEND_SMS)).put("read", has(Manifest.permission.READ_SMS))
        .put("receive", has(Manifest.permission.RECEIVE_SMS)).put("contacts", has(Manifest.permission.READ_CONTACTS))

    private fun has(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    private fun helloAck() = JSONObject().put("type", "hello.ack").put("device", deviceName()).put("appVersion", BuildConfig.VERSION_NAME)
        .put("perms", perms()).put("mode", prefs.mode).apply { ownNumber()?.let { put("number", it) } }

    private fun watchStatus(): JSONObject {
        val o = JSONObject().put("type", "watch.status")
        try { o.put("battery", getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)) } catch (e: Exception) { }
        networkName()?.let { o.put("network", it) }
        val blocked = blockedDetail ?: if (!has(Manifest.permission.SEND_SMS)) "Permission to send texts is off on the watch." else null
        o.put("sending", if (blocked != null) "blocked" else "ok")
        if (blocked != null) o.put("detail", blocked)
        return o
    }

    private fun setBlocked(blocked: Boolean, d: String?) {
        val next = if (blocked) d else null
        if (next == blockedDetail) return
        blockedDetail = next
        publish(state, detail)
        val st = watchStatus()
        if (st.toString() != lastStatusJson) { lastStatusJson = st.toString(); send(st, null) }
    }

    fun onIncomingSms(from: String, body: String, at: Long) {
        event("Text from ${repo.nameFor(from) ?: from}")
        if (ws == null) return
        withWakeLock {
            // Give the default SMS app a moment to write the row, so the client gets the real id/thread.
            h.postDelayed({
                val row = repo.findRecent(from, body, true, at)
                val msg = row ?: JSONObject().put("id", "in:$at").put("address", from).put("body", body).put("date", at).put("dir", "in").put("read", false)
                    .put("threadId", repo.threadIdFor(from)?.toString() ?: "new:${from.filter { it.isDigit() }}")
                val tid = msg.optString("threadId").toLongOrNull()
                val th = if (tid != null) repo.thread(tid, from) else JSONObject().put("id", msg.optString("threadId")).put("address", from)
                    .put("name", repo.nameFor(from) ?: JSONObject.NULL).put("snippet", body).put("date", at).put("unread", 1).put("lastDir", "in").put("lastStatus", JSONObject.NULL)
                send(JSONObject().put("type", "sms.incoming").put("message", msg).put("thread", th), null)
            }, 1500)
        }
    }

    private fun withWakeLock(block: () -> Unit) {
        val wl = getSystemService(PowerManager::class.java)?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tether:work")
        try { wl?.acquire(10_000); block() } finally { if (wl?.isHeld == true) wl.release() }
    }

    // ---------- device info ----------
    private fun deviceName(): String {
        val model = Build.MODEL ?: ""
        return if (model.startsWith("SM-R8")) "Galaxy Watch4 ($model)" else "${Build.MANUFACTURER} $model".trim()
    }

    @Suppress("DEPRECATION")
    private fun ownNumber(): String? = try {
        val ok = has(Manifest.permission.READ_PHONE_NUMBERS) || has(Manifest.permission.READ_PHONE_STATE)
        if (!ok) null else getSystemService(TelephonyManager::class.java)?.line1Number?.takeIf { it.isNotBlank() }
    } catch (e: Exception) { null }

    private fun networkName(): String? {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return null
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return "offline"
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "LTE"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH) -> "Bluetooth (via phone)"
            else -> "online"
        }
    }

    private fun isOnline(): Boolean {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return true
        return cm.getNetworkCapabilities(cm.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    }

    private fun registerNetwork() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { h.post { if (state == "retry") { cancelRetry(); attempt = 0; connect() } } }
        }
        try { cm.registerDefaultNetworkCallback(cb); netCallback = cb } catch (e: Exception) { }
    }

    private fun unregisterNetwork() {
        val cb = netCallback ?: return
        try { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) } catch (e: Exception) { }
    }

    // ---------- status, events, notification ----------
    private fun publish(s: String, d: String) {
        state = s; detail = d
        val st = Status(s, d, clients, blockedDetail)
        main.post {
            current = st
            listeners.forEach { it() }
        }
        if (s != "off") updateNotification()
    }

    private fun event(text: String) {
        main.post {
            events.addFirst(Event(System.currentTimeMillis(), text))
            while (events.size > 30) events.removeLast()
            listeners.forEach { it() }
        }
    }

    private fun notifText(): String = when (state) {
        "connected" -> if (clients > 0) "Connected · $clients device${if (clients == 1) "" else "s"}" else "Connected · waiting for a device"
        "idle" -> "Standing by · checks every 2 min"
        "retry" -> "Reconnecting…"
        "waking" -> "Waking the relay…"
        else -> "Connecting…"
    }

    private fun createChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Tether connection", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Shown while Tether keeps your watch connected to your laptop or phone"
            setShowBadge(false)
        })
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_tether)
            .setContentTitle("Tether")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setColor(0xFF2DD4BF.toInt())
            .build()
    }

    private fun startFg(text: String) {
        val n = buildNotification(text)
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
        else startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    }

    private fun updateNotification() {
        try { getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification(notifText())) } catch (e: Exception) { }
    }

    companion object {
        const val ACTION_STOP = "com.greywolf.tether.STOP"
        const val ACTION_RECONNECT = "com.greywolf.tether.RECONNECT"
        private const val CHANNEL = "tether"
        private const val NOTIF_ID = 1
        private const val CHECK_EVERY_MS = 120_000L

        @Volatile var instance: TetherService? = null
            private set
        @Volatile var uiVisible = false
        private val main = Handler(Looper.getMainLooper())
        var current = Status("off", "", 0, null)
            internal set
        val events = ArrayDeque<Event>()
        val listeners = mutableListOf<() -> Unit>()

        fun start(ctx: Context) = ctx.startForegroundService(Intent(ctx, TetherService::class.java))
        fun reconnect(ctx: Context) = ctx.startForegroundService(Intent(ctx, TetherService::class.java).setAction(ACTION_RECONNECT))
        fun stop(ctx: Context) {
            instance?.post { it.shutdown() } ?: ctx.stopService(Intent(ctx, TetherService::class.java))
        }

        fun httpBase(url: String): String = RelayUrl.httpBase(url)
    }
}
