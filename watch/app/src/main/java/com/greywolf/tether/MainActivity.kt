package com.greywolf.tether

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.format.DateUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import kotlin.concurrent.thread

/** One scrolling screen sized for a round watch: on/off, status, pairing code, mode, recent activity. */
class MainActivity : Activity() {
    private lateinit var prefs: Prefs
    private lateinit var root: LinearLayout
    private lateinit var scroll: ScrollView
    private lateinit var toggle: PillToggle
    private lateinit var statusDot: View
    private lateinit var statusText: TextView
    private lateinit var statusDetail: TextView
    private lateinit var permCard: LinearLayout
    private lateinit var permText: TextView
    private lateinit var blockCard: LinearLayout
    private lateinit var blockText: TextView
    private lateinit var codeText: TextView
    private lateinit var newCodeBtn: TextView
    private lateinit var modeBtn: TextView
    private lateinit var modeHint: TextView
    private lateinit var activity: LinearLayout
    private var confirmNewCode = false
    private var making = false
    private val listener: () -> Unit = { render() }

    private val needed: Array<String> by lazy {
        val l = mutableListOf(Manifest.permission.SEND_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.READ_SMS,
            Manifest.permission.READ_CONTACTS, Manifest.permission.READ_PHONE_STATE, Manifest.permission.READ_PHONE_NUMBERS)
        if (Build.VERSION.SDK_INT >= 33) l += Manifest.permission.POST_NOTIFICATIONS
        l.toTypedArray()
    }
    private val core = arrayOf(Manifest.permission.SEND_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.READ_SMS, Manifest.permission.READ_CONTACTS)

    private fun dp(v: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, resources.displayMetrics)
    private fun dpi(v: Int) = dp(v.toFloat()).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        buildUi()
        if (prefs.code == null) makeCode()
        if (missing(core).isNotEmpty()) requestPermissions(needed, 1)
    }

    override fun onResume() {
        super.onResume()
        TetherService.uiVisible = true
        TetherService.listeners += listener
        TetherService.instance?.uiChanged()
        if (prefs.enabled && TetherService.instance == null && prefs.code != null) TetherService.start(this)
        render()
        scroll.requestFocus() // rotary crown scrolls the screen
    }

    override fun onPause() {
        TetherService.uiVisible = false
        TetherService.listeners -= listener
        TetherService.instance?.uiChanged()
        super.onPause()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        render()
        if (prefs.enabled) TetherService.reconnect(this) // re-announce perms to clients
    }

    private fun missing(list: Array<String>) = list.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }

    private fun makeCode() {
        making = true; render()
        thread {
            prefs.setCode(TetherCrypto.generateCode())
            runOnUiThread {
                making = false; render()
                if (prefs.enabled) TetherService.reconnect(this)
            }
        }
    }

    // ---------- UI ----------
    private fun buildUi() {
        window.decorView.setBackgroundColor(BG)
        val w = resources.displayMetrics.widthPixels
        val round = resources.configuration.isScreenRound
        val side = if (round) (w * 0.13f).toInt() else dpi(10)
        scroll = ScrollView(this).apply { isVerticalScrollBarEnabled = true; isFocusable = true; isFocusableInTouchMode = true }
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(side, if (round) (w * 0.12f).toInt() else dpi(8), side, if (round) (w * 0.22f).toInt() else dpi(16))
        }
        scroll.addView(root, ViewGroup.LayoutParams(-1, -2))
        setContentView(scroll)

        root.addView(text("Tether", 15f, ACCENT, bold = true).apply { letterSpacing = 0.06f })

        val statusRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER }
        statusDot = View(this).apply { background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(MUTED) } }
        statusRow.addView(statusDot, LinearLayout.LayoutParams(dpi(8), dpi(8)).apply { rightMargin = dpi(6) })
        statusText = text("Off", 13f, TEXT)
        statusRow.addView(statusText)
        root.addView(statusRow, lp(top = 4))
        statusDetail = text("", 11f, MUTED)
        root.addView(statusDetail, lp(top = 2))

        toggle = PillToggle(this).apply {
            setOnClickListener { onToggle() }
            contentDescription = "Tether on or off"
        }
        root.addView(toggle, LinearLayout.LayoutParams(dpi(120), dpi(48)).apply { topMargin = dpi(10); gravity = Gravity.CENTER_HORIZONTAL })

        permCard = card(WARN_BG)
        permText = text("", 12f, TEXT)
        permCard.addView(permText)
        permCard.addView(button("Allow", primary = true) { requestOrOpenSettings() }, lp(top = 8))
        root.addView(permCard, lp(top = 12, full = true))

        blockCard = card(DANGER_BG)
        blockCard.addView(text("Texts can't be sent", 13f, DANGER, bold = true))
        blockText = text("", 11.5f, TEXT)
        blockCard.addView(blockText, lp(top = 4))
        root.addView(blockCard, lp(top = 12, full = true))

        root.addView(text("PAIRING CODE", 10f, MUTED, bold = true).apply { letterSpacing = 0.12f }, lp(top = 16))
        codeText = text("", 16.5f, TEXT, bold = true).apply { typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD); letterSpacing = 0.02f; isSingleLine = true }
        root.addView(codeText, lp(top = 4))
        root.addView(text("Type this into Tether on your laptop or phone.", 11f, MUTED), lp(top = 4))
        newCodeBtn = button("New code") { onNewCode() }
        root.addView(newCodeBtn, lp(top = 8))

        root.addView(text("STAY CONNECTED", 10f, MUTED, bold = true).apply { letterSpacing = 0.12f }, lp(top = 18))
        modeBtn = button("") {
            prefs.mode = if (prefs.mode == Prefs.MODE_ALWAYS) Prefs.MODE_ON_DEMAND else Prefs.MODE_ALWAYS
            render(); if (prefs.enabled) TetherService.reconnect(this)
        }
        root.addView(modeBtn, lp(top = 6))
        modeHint = text("", 11f, MUTED)
        root.addView(modeHint, lp(top = 4))

        root.addView(text("RECENT", 10f, MUTED, bold = true).apply { letterSpacing = 0.12f }, lp(top = 18))
        activity = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(activity, lp(top = 4, full = true))

        root.addView(text("Tether ${BuildConfig.VERSION_NAME} · ${Uri.parse(TetherService.httpBase(prefs.relayUrl)).host}", 10f, FAINT), lp(top = 16))
    }

    private fun onToggle() {
        if (prefs.enabled) {
            prefs.enabled = false; TetherService.stop(this)
        } else {
            if (prefs.code == null) return
            prefs.enabled = true; TetherService.start(this)
        }
        render()
    }

    private fun onNewCode() {
        if (!confirmNewCode) {
            confirmNewCode = true; render()
            newCodeBtn.postDelayed({ confirmNewCode = false; render() }, 4000)
            return
        }
        confirmNewCode = false
        makeCode()
    }

    private fun requestOrOpenSettings() {
        val miss = missing(needed)
        if (miss.any { !shouldShowRequestPermissionRationale(it) } && miss.isNotEmpty() && askedBefore) {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
        } else requestPermissions(needed, 1)
        askedBefore = true
    }
    private var askedBefore = false

    private fun render() {
        val st = TetherService.current
        val on = prefs.enabled
        toggle.on = on
        val (label, color) = when {
            !on -> "Off" to MUTED
            st.state == "connected" && st.clients > 0 -> "Connected · ${st.clients} device${if (st.clients == 1) "" else "s"}" to ACCENT
            st.state == "connected" -> "Online · no device open" to ACCENT
            st.state == "idle" -> "Standing by" to MUTED
            st.state == "waking" -> "Waking relay…" to WARN
            st.state == "retry" -> "Reconnecting…" to WARN
            st.state == "error" -> "Problem" to DANGER
            else -> "Connecting…" to WARN
        }
        statusText.text = label
        (statusDot.background as GradientDrawable).setColor(color)
        statusDetail.text = if (on) st.detail else "Turn on to text from your laptop or phone"
        statusDetail.visibility = if (statusDetail.text.isNullOrEmpty()) View.GONE else View.VISIBLE

        val miss = missing(core)
        permCard.visibility = if (miss.isEmpty()) View.GONE else View.VISIBLE
        if (miss.isNotEmpty()) permText.text = "Tether needs SMS and Contacts permission to " +
            (if (Manifest.permission.SEND_SMS in miss) "send texts" else "show your texts and names") + "."

        blockCard.visibility = if (st.blocked != null) View.VISIBLE else View.GONE
        blockText.text = st.blocked ?: ""

        codeText.text = when { making -> "Making code…"; else -> prefs.code?.let { TetherCrypto.format(it) } ?: "—" }
        newCodeBtn.text = if (confirmNewCode) "Tap again: unpairs all devices" else "New code"

        modeBtn.text = if (prefs.mode == Prefs.MODE_ALWAYS) "Always" else "Only while a device is open"
        modeHint.text = if (prefs.mode == Prefs.MODE_ALWAYS)
            "Texts reach your laptop instantly. Uses more battery."
        else "Saves battery: checks every 2 min for an open laptop or phone, and stays connected while one is open."

        activity.removeAllViews()
        val evs = TetherService.events.take(8)
        if (evs.isEmpty()) activity.addView(text("Nothing yet", 11f, FAINT))
        for (e in evs) {
            val ago = DateUtils.getRelativeTimeSpanString(e.time, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE)
            activity.addView(text("${e.text} · $ago", 11f, if (e.text.startsWith("Send failed")) DANGER else TEXT).apply { gravity = Gravity.START }, lp(top = 3, full = true))
        }
    }

    // ---------- small view helpers ----------
    private fun text(s: String, sp: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
        text = s; setTextColor(color); setTextSize(TypedValue.COMPLEX_UNIT_SP, sp); gravity = Gravity.CENTER
        if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    }

    private fun button(s: String, primary: Boolean = false, onClick: () -> Unit) = text(s, 13f, if (primary) ACCENT_INK else TEXT, bold = true).apply {
        background = GradientDrawable().apply { cornerRadius = dp(20f); setColor(if (primary) ACCENT else SURFACE) }
        setPadding(dpi(16), dpi(9), dpi(16), dpi(9))
        minWidth = dpi(110)
        isClickable = true; isFocusable = true
        setOnClickListener { onClick() }
    }

    private fun card(bg: Int) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL
        background = GradientDrawable().apply { cornerRadius = dp(16f); setColor(bg) }
        setPadding(dpi(12), dpi(10), dpi(12), dpi(10))
    }

    private fun lp(top: Int = 0, full: Boolean = false) = LinearLayout.LayoutParams(if (full) -1 else -2, -2).apply {
        topMargin = dpi(top); gravity = Gravity.CENTER_HORIZONTAL
    }

    /** Big on/off switch drawn as a pill with a sliding knob. */
    class PillToggle(ctx: android.content.Context) : View(ctx) {
        var on = false
            set(v) { field = v; invalidate() }
        private val p = Paint(Paint.ANTI_ALIAS_FLAG)
        init { isClickable = true; isFocusable = true }
        override fun onDraw(c: Canvas) {
            val w = width.toFloat(); val h = height.toFloat(); val r = h / 2
            p.color = if (on) ACCENT else SURFACE
            c.drawRoundRect(0f, 0f, w, h, r, r, p)
            val pad = h * 0.12f
            val kr = r - pad
            val cx = if (on) w - pad - kr else pad + kr
            p.color = if (on) ACCENT_INK else MUTED
            c.drawCircle(cx, r, kr, p)
            p.color = if (on) ACCENT_INK else TEXT
            p.textSize = h * 0.36f; p.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD); p.textAlign = Paint.Align.CENTER
            val tx = if (on) (pad + (w - 2 * kr - 2 * pad) / 2) else (w - (w - 2 * kr - 2 * pad) / 2 - pad)
            c.drawText(if (on) "ON" else "OFF", tx, r - (p.descent() + p.ascent()) / 2, p)
        }
    }

    companion object {
        val BG = Color.BLACK
        val SURFACE = Color.parseColor("#1D222A")
        val TEXT = Color.parseColor("#E8ECF1")
        val MUTED = Color.parseColor("#8B95A3")
        val FAINT = Color.parseColor("#5D6672")
        val ACCENT = Color.parseColor("#2DD4BF")
        val ACCENT_INK = Color.parseColor("#04221E")
        val DANGER = Color.parseColor("#F87171")
        val DANGER_BG = Color.parseColor("#2A1416")
        val WARN = Color.parseColor("#FBBF24")
        val WARN_BG = Color.parseColor("#231D0E")
    }
}
