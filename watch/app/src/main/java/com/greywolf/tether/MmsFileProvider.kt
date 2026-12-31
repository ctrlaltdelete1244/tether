package com.greywolf.tether

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.File
import java.io.FileNotFoundException

/**
 * Serves the m-send-req PDU files Tether writes to cache/mms/ so the system MMS service can read them
 * (SmsManager.sendMultimediaMessage needs a content:// Uri; the system grants itself read access).
 * Not exported; read-only; only plain file names inside cache/mms/.
 */
class MmsFileProvider : ContentProvider() {
    override fun onCreate() = true

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val ctx = context ?: throw FileNotFoundException()
        val f = fileFor(ctx, uri) ?: throw FileNotFoundException("bad uri")
        if (!f.exists()) throw FileNotFoundException("gone")
        if (mode.contains('w')) throw SecurityException("read-only")
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun getType(uri: Uri) = "application/vnd.wap.mms-message"
    override fun query(uri: Uri, p: Array<out String>?, s: String?, a: Array<out String>?, o: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, s: String?, a: Array<out String>?) = 0
    override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<out String>?) = 0

    companion object {
        fun authority(ctx: Context) = ctx.packageName + ".mms"
        fun dir(ctx: Context) = File(ctx.cacheDir, "mms").apply { mkdirs() }
        fun uriFor(ctx: Context, f: File): Uri = Uri.Builder().scheme("content").authority(authority(ctx)).appendPath(f.name).build()
        fun fileFor(ctx: Context, uri: Uri): File? {
            val name = uri.lastPathSegment ?: return null
            if (uri.pathSegments.size != 1 || !Regex("^[A-Za-z0-9_.-]{1,80}$").matches(name) || name.startsWith(".")) return null
            return File(dir(ctx), name)
        }
    }
}
