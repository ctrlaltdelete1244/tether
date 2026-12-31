package com.greywolf.tether

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.view.View
import android.view.ViewGroup
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File

/** Renders the watch screen in a few states on a round 450 px Galaxy Watch4 display (outside the circle is grey). */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w225dp-h225dp-round-watch-xhdpi")
class WatchScreenshotTest {
    private val size = 450

    private fun save(v: View, name: String, scrollY: Int = 0, full: Boolean = false) {
        val content = (v as ViewGroup).getChildAt(0)
        val h = if (full) content.height else size
        val bmp = Bitmap.createBitmap(size, h, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        c.drawColor(Color.BLACK)
        c.translate(0f, -scrollY.toFloat())
        content.draw(c)
        c.translate(0f, scrollY.toFloat())
        if (!full) {
            val mask = Path().apply {
                addRect(0f, 0f, size.toFloat(), size.toFloat(), Path.Direction.CW)
                addCircle(size / 2f, size / 2f, size / 2f, Path.Direction.CCW)
            }
            c.drawPath(mask, Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFF3A3A3A.toInt() })
        }
        val dir = File(System.getProperty("tether.shots") ?: "build/shots"); dir.mkdirs()
        File(dir, "$name.png").outputStream().use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    @Test fun shots() {
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        val sh = Shadows.shadowOf(app)
        sh.grantPermissions(android.Manifest.permission.SEND_SMS, android.Manifest.permission.RECEIVE_SMS,
            android.Manifest.permission.READ_SMS, android.Manifest.permission.READ_CONTACTS)
        Prefs(app).setCode("7K2M9QXA4TPD")
        Prefs(app).enabled = false
        val act = Robolectric.buildActivity(MainActivity::class.java).setup().get()
        val root = act.window.decorView.findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
        fun relayout() {
            val ws = View.MeasureSpec.makeMeasureSpec(size, View.MeasureSpec.EXACTLY)
            root.measure(ws, ws); root.layout(0, 0, size, size)
        }
        val render = MainActivity::class.java.getDeclaredMethod("render").apply { isAccessible = true }
        relayout(); save(root, "01-off")

        Prefs(app).enabled = true
        TetherService.current = TetherService.Status("connected", "", 1, null)
        TetherService.events.clear()
        val now = System.currentTimeMillis()
        TetherService.events.addFirst(TetherService.Event(now - 600_000, "Connected to relay"))
        TetherService.events.addFirst(TetherService.Event(now - 300_000, "A device connected"))
        TetherService.events.addFirst(TetherService.Event(now - 120_000, "Sent to Mom"))
        TetherService.events.addFirst(TetherService.Event(now - 60_000, "Text from Sam Carter"))
        render.invoke(act); relayout(); save(root, "02-connected")
        save(root, "03-connected-full", full = true)

        TetherService.current = TetherService.Status("connected", "", 1,
            "Samsung or your carrier blocked Tether from sending texts on this watch (the system refused even though SMS permission is on).")
        TetherService.events.addFirst(TetherService.Event(now, "Send failed: Samsung or your carrier blocked Tether…"))
        render.invoke(act); relayout(); save(root, "04-blocked")

        sh.denyPermissions(android.Manifest.permission.SEND_SMS)
        TetherService.current = TetherService.Status("retry", "Relay didn't answer · retrying in 8 s", 0, null)
        render.invoke(act); relayout(); save(root, "05-reconnecting-noperm")
    }
}
