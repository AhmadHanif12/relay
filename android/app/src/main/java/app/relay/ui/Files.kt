package app.relay.ui

import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.relay.data.RelayApi
import app.relay.ui.theme.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request

/** Files from a machine: saved to Downloads/Relay, then opened in whatever app handles the type. */
object Downloads {
    /** url -> 0..1 while downloading (-1 when the size is unknown). */
    val progress = mutableStateMapOf<String, Float>()
    private val saved = mutableMapOf<String, Uri>() // this run's downloads: a second tap opens instead of saving a copy
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    fun mimeOf(name: String) = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

    fun get(ctx: Context, url: String, name: String) {
        val app = ctx.applicationContext
        saved[url]?.let { open(app, it, name); return }
        if (url in progress) return
        progress[url] = -1f
        scope.launch {
            try {
                val uri = withContext(Dispatchers.IO) { save(app, url, name) }
                saved[url] = uri
                open(app, uri, name)
            } catch (e: Exception) {
                Toast.makeText(app, "Couldn't download $name: ${e.message ?: e.javaClass.simpleName}", Toast.LENGTH_LONG).show()
            } finally { progress.remove(url) }
        }
    }

    private fun save(ctx: Context, url: String, name: String): Uri {
        val resolver = ctx.contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, mimeOf(name))
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Relay")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }) ?: error("no storage")
        try {
            RelayApi.http.newCall(Request.Builder().url(url).build()).execute().use { r ->
                if (!r.isSuccessful) error(if (r.code == 404) "it's no longer there" else "HTTP ${r.code}")
                val body = r.body!!
                val total = body.contentLength()
                resolver.openOutputStream(uri)!!.use { out ->
                    body.byteStream().use { inp ->
                        val buf = ByteArray(64 * 1024)
                        var done = 0L; var shown = 0f
                        while (true) {
                            val n = inp.read(buf); if (n < 0) break
                            out.write(buf, 0, n); done += n
                            if (total > 0) { val p = done.toFloat() / total; if (p - shown >= 0.02f) { shown = p; progress[url] = p } }
                        }
                    }
                }
            }
            resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
            return uri
        } catch (e: Exception) { resolver.delete(uri, null, null); throw e }
    }

    private fun open(ctx: Context, uri: Uri, name: String) {
        val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK
        try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, mimeOf(name)).addFlags(flags))
        } catch (e: ActivityNotFoundException) {
            // Nothing opens this type: offer to send it somewhere instead. It's in Downloads/Relay either way.
            ctx.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType(mimeOf(name)).putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "Saved to Downloads/Relay · open with").addFlags(flags))
        }
    }
}

fun sizeLabel(b: Long): String = when {
    b < 1024 -> "$b B"
    b < 1024 * 1024 -> "${(b / 1024.0).let { if (it < 10) "%.1f".format(it) else it.toInt().toString() }} KB"
    b < 1024L * 1024 * 1024 -> "%.1f MB".format(b / (1024.0 * 1024))
    else -> "%.1f GB".format(b / (1024.0 * 1024 * 1024))
}

/** One downloadable file: icon, name, size or progress. Tap downloads and opens it. */
@Composable
fun FileRow(api: RelayApi, path: String, name: String, size: Long, modifier: Modifier = Modifier, hint: String = "Tap to download") {
    val ctx = LocalContext.current
    val url = api.fileUrl(path)
    val p = Downloads.progress[url]
    Row(modifier.pressable { Downloads.get(ctx, url, name) }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(Modifier.size(36.dp).clip(RoundedCornerShape(10.dp)).background(Relay.RustTint), contentAlignment = Alignment.Center) {
            if (p == null) Glyph(G.DOC, Relay.RustText, 19.dp) else {
                val v by animateFloatAsState(p.coerceAtLeast(0f), label = "dl")
                if (p < 0f) CircularProgressIndicator(Modifier.size(20.dp), color = Relay.Rust, strokeWidth = 2.dp)
                else CircularProgressIndicator({ v }, Modifier.size(20.dp), color = Relay.Rust, strokeWidth = 2.dp, trackColor = Relay.RustLine)
            }
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(name, style = Type.rowTitle, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(sizeLabel(size) + " · " + when { p == null -> hint; p < 0f -> "Downloading…"; else -> "Downloading ${(p * 100).toInt()}%" },
                style = Type.small.copy(fontSize = 12.sp))
        }
        Glyph(G.DOWNLOAD, Relay.Muted, 18.dp)
    }
}
