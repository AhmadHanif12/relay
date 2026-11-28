package app.relay.ui.chat

import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.util.LruCache
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.Crossfade
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import app.relay.data.OutImage
import app.relay.data.RelayApi
import app.relay.ui.G
import app.relay.ui.Glyph
import app.relay.ui.Skeleton
import app.relay.ui.pressable
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlin.math.max

// ---------------------------------------------------------------- decode / encode

const val MAX_IMAGES = 8
private const val MAX_SIDE = 2000
private const val MAX_BYTES = 10_000_000
private val SENDABLE = setOf("image/png", "image/jpeg", "image/gif", "image/webp")
const val THUMB_PX = 360
const val FULL_PX = 2048

/** Decode at a power-of-two sample so the longest side is >= [maxPx] (and < 2x it). */
fun decodeSampled(bytes: ByteArray, maxPx: Int): Bitmap? {
    val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
    var s = 1
    while (max(o.outWidth, o.outHeight) / (s * 2) >= maxPx) s *= 2
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = s })
}

private fun exifRotation(bytes: ByteArray): Int = runCatching {
    when (ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
        ExifInterface.ORIENTATION_ROTATE_90 -> 90; ExifInterface.ORIENTATION_ROTATE_180 -> 180; ExifInterface.ORIENTATION_ROTATE_270 -> 270; else -> 0
    }
}.getOrDefault(0)

/** Read [uri] and make it sendable: small png/jpeg/webp and any GIF go as-is, the rest become a <=2000px JPEG q85. */
suspend fun encodeImage(ctx: Context, uri: Uri): OutImage = withContext(Dispatchers.IO) {
    // A stale clipboard/share URI (source app gone) throws here; the raw message is a long content:// path.
    val bytes = runCatching { ctx.contentResolver.openInputStream(uri)?.use { it.readBytes() } }.getOrNull() ?: throw IOException("Couldn't read that image")
    val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
    val mime = o.outMimeType ?: throw IOException("Not an image")
    val rot = if (mime == "image/jpeg") exifRotation(bytes) else 0
    when {
        mime == "image/gif" -> if (bytes.size > MAX_BYTES) throw IOException("GIF is over 10 MB") else OutImage(mime, bytes)
        mime in SENDABLE && bytes.size < 1_000_000 && max(o.outWidth, o.outHeight) <= MAX_SIDE && rot == 0 -> OutImage(mime, bytes)
        else -> {
            var bmp = decodeSampled(bytes, MAX_SIDE) ?: throw IOException("Couldn't decode image")
            val k = MAX_SIDE.toFloat() / max(bmp.width, bmp.height)
            val m = Matrix().apply { if (k < 1f) postScale(k, k); if (rot != 0) postRotate(rot.toFloat()) }
            if (!m.isIdentity) bmp = Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, m, true)
            if (bmp.hasAlpha()) bmp = Bitmap.createBitmap(bmp.width, bmp.height, Bitmap.Config.ARGB_8888).also { // JPEG has no alpha: flatten on white
                Canvas(it).apply { drawColor(android.graphics.Color.WHITE); drawBitmap(bmp, 0f, 0f, null) }
            }
            OutImage("image/jpeg", ByteArrayOutputStream().also { bmp.compress(Bitmap.CompressFormat.JPEG, 85, it) }.toByteArray())
        }
    }
}

/** Decoded images: uploads (immutable, keyed base+path+size) and local attachments (keyed OutImage.key). */
object Images {
    private val cache = object : LruCache<String, ImageBitmap>(48 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ImageBitmap) = value.width * value.height * 4
    }
    private fun key(api: RelayApi, src: String, maxPx: Int) = if (src.startsWith("/")) "${api.base}$src@$maxPx" else src
    fun put(key: String, bmp: ImageBitmap) { cache.put(key, bmp) }
    fun peek(api: RelayApi, src: String, maxPx: Int): ImageBitmap? = cache[key(api, src, maxPx)]
    suspend fun load(api: RelayApi, src: String, maxPx: Int): ImageBitmap? {
        peek(api, src, maxPx)?.let { return it }
        if (!src.startsWith("/")) return null
        val bytes = api.bytes(src)
        return withContext(Dispatchers.Default) { decodeSampled(bytes, maxPx)?.asImageBitmap() }?.also { cache.put(key(api, src, maxPx), it) }
    }
}

/** [src] = upload path or local key; shimmer until it decodes. */
@Composable
fun RemoteImage(api: RelayApi, src: String, maxPx: Int, modifier: Modifier, scale: ContentScale = ContentScale.Crop, placeholder: Boolean = true) {
    val bmp by produceState(Images.peek(api, src, maxPx) ?: if (maxPx > THUMB_PX) Images.peek(api, src, THUMB_PX) else null, api, src, maxPx) {
        runCatching { Images.load(api, src, maxPx) }.getOrNull()?.let { value = it }
    }
    Crossfade(bmp, modifier, Motion.soft(), label = "img") { b ->
        if (b != null) Image(b, null, Modifier.fillMaxSize(), contentScale = scale)
        else if (placeholder) Skeleton(Modifier.fillMaxSize(), 0.dp)
    }
}

// ---------------------------------------------------------------- user bubble grid + viewer

/** Up to 3 per row, right-aligned above the bubble text. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BubbleImages(api: RelayApi, images: List<String>, onOpen: (String) -> Unit) {
    val side = when (images.size) { 1 -> 180.dp; 2 -> 120.dp; else -> 96.dp }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End), verticalArrangement = Arrangement.spacedBy(6.dp), maxItemsInEachRow = 3) {
        images.forEach { src ->
            RemoteImage(api, src, THUMB_PX, Modifier.size(side).clip(RoundedCornerShape(14.dp)).background(Relay.Sand)
                .pressable { onOpen(src) }.semantics { contentDescription = "Image" })
        }
    }
}

/** Full-screen image: pinch / double-tap to zoom, tap or back to close. */
@Composable
fun ImageViewer(api: RelayApi, src: String, onDismiss: () -> Unit) {
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        var zoom by remember { mutableFloatStateOf(1f) }
        var pan by remember { mutableStateOf(Offset.Zero) }
        Box(Modifier.fillMaxSize().background(Color.Black)
            .pointerInput(Unit) { detectTransformGestures { _, p, z, _ -> zoom = (zoom * z).coerceIn(1f, 5f); pan = if (zoom == 1f) Offset.Zero else pan + p } }
            .pointerInput(Unit) { detectTapGestures(onTap = { onDismiss() }, onDoubleTap = { zoom = if (zoom > 1f) 1f else 2.5f; pan = Offset.Zero }) }
            .semantics { contentDescription = "Image viewer" }) {
            RemoteImage(api, src, FULL_PX, Modifier.fillMaxSize().graphicsLayer { scaleX = zoom; scaleY = zoom; translationX = pan.x; translationY = pan.y },
                ContentScale.Fit, placeholder = false)
        }
    }
}

// ---------------------------------------------------------------- composer attachments

class Attached(val out: OutImage, val thumb: ImageBitmap)

/** Images queued in a composer, encoded as they're added. */
class Attachments(private val ctx: Context, private val scope: CoroutineScope) {
    val items = mutableStateListOf<Attached>()
    var encoding by mutableIntStateOf(0)
        private set
    var error by mutableStateOf<String?>(null)
    var pick: () -> Unit = {}
    val busy get() = encoding > 0
    fun add(uris: List<Uri>) {
        val room = MAX_IMAGES - items.size - encoding
        if (uris.size > room) error = "Up to $MAX_IMAGES images"
        uris.take(room.coerceAtLeast(0)).forEach { u ->
            encoding++
            scope.launch {
                try {
                    val o = encodeImage(ctx, u)
                    val t = withContext(Dispatchers.Default) { decodeSampled(o.bytes, THUMB_PX)?.asImageBitmap() } ?: throw IOException("Couldn't decode image")
                    Images.put(o.key, t)
                    items += Attached(o, t)
                } catch (e: CancellationException) { throw e } catch (e: Exception) { error = e.message ?: "Couldn't add image" }
                finally { encoding-- }
            }
        }
    }
    /** Clear and return what was queued (put it back with [restore] if the send fails). */
    fun take(): List<Attached> = items.toList().also { items.clear() }
    fun restore(a: List<Attached>) { items.addAll(0, a) }
}

@Composable
fun rememberAttachments(): Attachments {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val a = remember { Attachments(ctx.applicationContext, scope) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_IMAGES)) { a.add(it) }
    a.pick = { launcher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
    return a
}

/**
 * Whether the clipboard holds an image we haven't pasted yet. Reads only the clip description (no "pasted" toast);
 * rechecked on clip change, window focus (clipboard reads need it, so not ON_RESUME) and [recheck] (pass the field's focus).
 */
// ponytail: chip instead of Modifier.contentReceiver: that needs the TextFieldState BasicTextField (foundation 1.7),
// and the composers use the value-based one (mention editing hooks onValueChange). Revisit when migrating.
private var used by mutableLongStateOf(-2L) // timestamp of the clip last pasted (any composer)

@Composable
fun rememberClipImage(recheck: Any?): Pair<Boolean, () -> List<Uri>> {
    val cm = LocalContext.current.getSystemService(ClipboardManager::class.java)
    var stamp by remember { mutableLongStateOf(-1L) }    // timestamp of the image clip on the clipboard, -1 = none
    val check = {
        val d = runCatching { cm.primaryClipDescription }.getOrNull()
        stamp = if (d != null && (0 until d.mimeTypeCount).any { d.getMimeType(it).startsWith("image/") }) d.timestamp else -1L
    }
    DisposableEffect(cm) {
        val l = ClipboardManager.OnPrimaryClipChangedListener { check() }
        cm.addPrimaryClipChangedListener(l); check()
        onDispose { cm.removePrimaryClipChangedListener(l) }
    }
    val windowFocused = LocalWindowInfo.current.isWindowFocused
    LaunchedEffect(recheck, windowFocused) { check() }
    return (stamp >= 0 && stamp != used) to {
        used = stamp
        runCatching { cm.primaryClip }.getOrNull()?.let { c -> (0 until c.itemCount).mapNotNull { c.getItemAt(it).uri } }.orEmpty()
    }
}

/** 56dp thumbnails with an x, plus shimmer slots for images still encoding. */
@Composable
fun AttachmentStrip(a: Attachments, modifier: Modifier = Modifier) {
    AnimatedVisibility(a.items.isNotEmpty() || a.busy, modifier,
        enter = expandVertically(Motion.snappy(), expandFrom = Alignment.Bottom) + fadeIn(Motion.snappy()),
        exit = shrinkVertically(Motion.snappy(), shrinkTowards = Alignment.Bottom) + fadeOut(Motion.snappy())) {
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(bottom = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            a.items.forEach { at ->
                key(at.out.key) {
                    Box(Modifier.size(62.dp)) {
                        Image(at.thumb, null, Modifier.align(Alignment.BottomStart).size(56.dp).clip(RoundedCornerShape(12.dp))
                            .border(1.dp, Relay.Line, RoundedCornerShape(12.dp)), contentScale = ContentScale.Crop)
                        Box(Modifier.align(Alignment.TopEnd).pressable { a.items.remove(at) }.size(22.dp).clip(CircleShape).background(Relay.Ink)
                            .border(1.5.dp, Relay.Ivory, CircleShape).semantics { contentDescription = "Remove image" }, contentAlignment = Alignment.Center) {
                            Glyph(G.X, Relay.Ivory, 12.dp, 2.4f)
                        }
                    }
                }
            }
            repeat(a.encoding) { Box(Modifier.size(62.dp)) { Skeleton(Modifier.align(Alignment.BottomStart).size(56.dp), 12.dp) } }
        }
    }
}

/** "Paste image" pill shown above a focused composer when the clipboard has one. */
@Composable
fun PasteChip(visible: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    AnimatedVisibility(visible, modifier,
        enter = expandVertically(Motion.snappy(), expandFrom = Alignment.Bottom) + scaleIn(Motion.bouncy(), 0.9f) + fadeIn(Motion.snappy()),
        exit = shrinkVertically(Motion.snappy(), shrinkTowards = Alignment.Bottom) + scaleOut(Motion.snappy(), 0.9f) + fadeOut(Motion.snappy())) {
        Row(Modifier.padding(bottom = 8.dp).clip(CircleShape).background(Relay.RustTint).border(1.dp, Relay.RustLine, CircleShape)
            .pressable(onClick = onClick).padding(horizontal = 12.dp, vertical = 7.dp), verticalAlignment = Alignment.CenterVertically) {
            Glyph(G.IMAGE, Relay.RustText, 16.dp)
            Spacer(Modifier.width(6.dp))
            Text("Paste image", style = Type.small.copy(color = Relay.RustText, fontWeight = FontWeight.Medium))
        }
    }
}
