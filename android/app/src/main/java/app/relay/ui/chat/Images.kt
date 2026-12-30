package app.relay.ui.chat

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
import android.provider.OpenableColumns
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.layout.widthIn
import java.io.InputStream
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.content.MediaType
import androidx.compose.foundation.content.ReceiveContentListener
import androidx.compose.foundation.content.TransferableContent
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.hasMediaType
import kotlin.math.max

// ---------------------------------------------------------------- decode / encode

// 20: the Claude API's per-message count before its stricter 2000x2000 rule; encodeImage keeps each <= 2000 px.
const val MAX_IMAGES = 20
private const val MAX_SIDE = 2000
private const val MAX_BYTES = 5 * 1024 * 1024 // a GIF goes as-is: the API takes <= 5 MB per image
private val SENDABLE = setOf("image/png", "image/jpeg", "image/gif", "image/webp")
const val THUMB_PX = 360
const val FULL_PX = 2048
private const val MD_PX = 1080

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

/** Read [input] and make it sendable: small png/jpeg/webp and any GIF go as-is, the rest become a <=2000px JPEG q85. */
suspend fun encodeImage(input: InputStream): OutImage = withContext(Dispatchers.IO) {
    val bytes = input.use { it.readBytes() }
    val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
    val mime = o.outMimeType ?: throw IOException("Not an image")
    val rot = if (mime == "image/jpeg") exifRotation(bytes) else 0
    when {
        mime == "image/gif" -> if (bytes.size > MAX_BYTES) throw IOException("GIF is over 5 MB") else OutImage(mime, bytes)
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

/** Up to 3 per row; right-aligned above the bubble text by default, [align] Start for tool results. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BubbleImages(api: RelayApi, images: List<String>, onOpen: (String) -> Unit, modifier: Modifier = Modifier, align: Alignment.Horizontal = Alignment.End) {
    val side = when (images.size) { 1 -> 180.dp; 2 -> 120.dp; else -> 96.dp }
    FlowRow(modifier, horizontalArrangement = Arrangement.spacedBy(6.dp, align), verticalArrangement = Arrangement.spacedBy(6.dp), maxItemsInEachRow = 3) {
        images.forEach { src ->
            RemoteImage(api, src, THUMB_PX, Modifier.size(side).clip(RoundedCornerShape(14.dp)).background(Relay.Sand)
                .pressable { onOpen(src) }.semantics { contentDescription = "Image" })
        }
    }
}

/** An image file on the computer, inside a reply: as wide as the message, a tap opens it. */
@Composable
fun MdImage(m: MdImages, path: String, alt: String, version: Int) {
    val src = m.api.fileUrl(path).removePrefix(m.api.base) + "&v=$version"
    var failed by remember(src) { mutableStateOf(false) }
    val bmp by produceState(Images.peek(m.api, src, MD_PX), src) {
        if (value == null) { value = runCatching { Images.load(m.api, src, MD_PX) }.getOrNull(); failed = value == null }
    }
    val b = bmp
    when {
        b != null -> Image(b, alt.ifEmpty { "Image" }, Modifier.heightIn(max = 420.dp).aspectRatio(b.width.toFloat() / b.height, matchHeightConstraintsFirst = b.height > b.width)
            .clip(RoundedCornerShape(12.dp)).background(Relay.Sand).pressable { m.open(src) })
        failed -> Text("Couldn't load the image ${path.substringAfterLast('/')}", style = Type.small.copy(color = Relay.Muted))
        else -> Skeleton(Modifier.fillMaxWidth().height(180.dp), 12.dp)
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
/** Any other picked file: uploaded on send, then named to the agent by its path on the computer. [size] -1 = unknown. */
class PickedFile(val uri: Uri, val name: String, val size: Long) {
    /** Bytes uploaded so far; -1 = not uploading. */
    var sent by mutableLongStateOf(-1L)
}
private const val MAX_FILES = 100 // server attach.ts has the same caps
private const val MAX_FILE = 2L * 1024 * 1024 * 1024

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
            // Opened now: a keyboard's URI grant may not outlive onReceive. A stale clipboard URI (source app gone) fails here.
            val input = runCatching { ctx.contentResolver.openInputStream(u) }.getOrNull() ?: run { error = "Couldn't read that image"; return@forEach }
            encoding++
            scope.launch {
                try {
                    val o = encodeImage(input)
                    val t = withContext(Dispatchers.Default) { decodeSampled(o.bytes, THUMB_PX)?.asImageBitmap() } ?: throw IOException("Couldn't decode image")
                    Images.put(o.key, t)
                    items += Attached(o, t)
                } catch (e: CancellationException) { throw e } catch (e: Exception) { error = e.message ?: "Couldn't add image" }
                finally { encoding-- }
            }
        }
    }
    val files = mutableStateListOf<PickedFile>()
    /** Picker result: images go as images (encoded, shown), anything else as a file. */
    fun addAny(uris: List<Uri>) {
        val (imgs, rest) = uris.partition { u -> ctx.contentResolver.getType(u)?.let { it.startsWith("image/") && it != "image/svg+xml" } == true }
        if (imgs.isNotEmpty()) add(imgs)
        rest.forEach { u ->
            if (files.size >= MAX_FILES) { error = "Up to $MAX_FILES files"; return@forEach }
            val (name, size) = runCatching {
                ctx.contentResolver.query(u, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                    if (c.moveToFirst()) (c.getString(0) ?: "file") to (if (c.isNull(1)) -1L else c.getLong(1)) else null
                }
            }.getOrNull() ?: ("file" to -1L)
            if (size > MAX_FILE) error = "$name is over 2 GB" else files += PickedFile(u, name, size)
        }
    }
    /** Stores [list] on the computer; their paths there. */
    suspend fun upload(api: RelayApi, list: List<PickedFile>): List<String> =
        list.map { f ->
            try { api.upload(f.name, f.size, { f.sent = it }) { ctx.contentResolver.openInputStream(f.uri) ?: throw IOException("Couldn't read ${f.name}") } }
            finally { f.sent = -1 }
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
    // Any file (the picker's drawer reaches Photos too): images keep going as images, the rest as files.
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { a.addAny(it) }
    a.pick = { launcher.launch(arrayOf("*/*")) }
    return a
}

/** 56dp thumbnails with an x, plus shimmer slots for images still encoding. */
@Composable
fun AttachmentStrip(a: Attachments, modifier: Modifier = Modifier) {
    AnimatedVisibility(a.items.isNotEmpty() || a.files.isNotEmpty() || a.busy, modifier,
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
            a.files.forEach { f ->
                key(f.uri) {
                    Box(Modifier.height(62.dp)) {
                        Row(Modifier.align(Alignment.BottomStart).padding(end = 6.dp).height(56.dp).widthIn(max = 200.dp).clip(RoundedCornerShape(12.dp))
                            .border(1.dp, Relay.Line, RoundedCornerShape(12.dp)).background(Relay.Paper).padding(start = 10.dp, end = 14.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Glyph(G.DOC, Relay.RustText, 18.dp)
                            Column {
                                Text(f.name, style = Type.small.copy(color = Relay.Ink, fontWeight = androidx.compose.ui.text.font.FontWeight.Medium), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                val sub = if (f.sent >= 0) (if (f.size > 0) "Uploading ${f.sent * 100 / f.size}%" else "Uploading ${app.relay.ui.sizeLabel(f.sent)}")
                                    else if (f.size >= 0) app.relay.ui.sizeLabel(f.size) else null
                                if (sub != null) Text(sub, style = Type.small.copy(fontSize = 11.sp))
                            }
                        }
                        Box(Modifier.align(Alignment.TopEnd).pressable { a.files.remove(f) }.size(22.dp).clip(CircleShape).background(Relay.Ink)
                            .border(1.5.dp, Relay.Ivory, CircleShape).semantics { contentDescription = "Remove ${f.name}" }, contentAlignment = Alignment.Center) {
                            Glyph(G.X, Relay.Ivory, 12.dp, 2.4f)
                        }
                    }
                }
            }
            repeat(a.encoding) { Box(Modifier.size(62.dp)) { Skeleton(Modifier.align(Alignment.BottomStart).size(56.dp), 12.dp) } }
        }
    }
}

/** Images pasted (long-press Paste), dragged, or inserted by the keyboard (Gboard clipboard, GIFs, stickers) go to [a]; text passes through. */
@OptIn(ExperimentalFoundationApi::class)
fun Modifier.imageReceiver(a: Attachments) = contentReceiver(object : ReceiveContentListener {
    override fun onReceive(transferableContent: TransferableContent): TransferableContent? {
        if (!transferableContent.hasMediaType(MediaType.Image)) return transferableContent
        val uris = mutableListOf<Uri>()
        val rest = transferableContent.consume { item -> item.uri?.also { uris += it } != null }
        a.add(uris)
        return rest
    }
})
