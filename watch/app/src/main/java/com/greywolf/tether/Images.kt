package com.greywolf.tether

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.io.ByteArrayOutputStream

/** Small picture helpers for history thumbnails (Android graphics). */
object Images {
    fun bounds(bytes: ByteArray): Pair<Int, Int>? {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
        return if (o.outWidth > 0 && o.outHeight > 0) o.outWidth to o.outHeight else null
    }

    /** JPEG no bigger than maxSide on its long edge (first frame for GIFs). Null if it can't be decoded. */
    fun scaledJpeg(bytes: ByteArray, maxSide: Int, quality: Int = 75): Triple<ByteArray, Int, Int>? = try {
        val (w, h) = bounds(bytes) ?: return null
        var sample = 1
        while (maxOf(w, h) / (sample * 2) >= maxSide) sample *= 2
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
        val s = minOf(1f, maxSide.toFloat() / maxOf(bmp.width, bmp.height))
        val tw = maxOf(1, (bmp.width * s).toInt()); val th = maxOf(1, (bmp.height * s).toInt())
        val scaled = if (tw != bmp.width || th != bmp.height) Bitmap.createScaledBitmap(bmp, tw, th, true) else bmp
        // JPEG has no alpha: paint on white first.
        val out = Bitmap.createBitmap(tw, th, Bitmap.Config.ARGB_8888)
        android.graphics.Canvas(out).apply { drawColor(android.graphics.Color.WHITE); drawBitmap(scaled, 0f, 0f, null) }
        val buf = ByteArrayOutputStream()
        out.compress(Bitmap.CompressFormat.JPEG, quality, buf)
        if (scaled !== bmp) scaled.recycle(); bmp.recycle(); out.recycle()
        Triple(buf.toByteArray(), tw, th)
    } catch (e: Throwable) { null }
}
