package app.relay.ui.chat

import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import app.relay.data.ChatItem
import app.relay.data.ChatStore
import app.relay.data.RelayApi
import app.relay.data.Session
import app.relay.data.modeLabel
import app.relay.data.modelLabel
import app.relay.data.tilde
import app.relay.ui.Skeleton
import app.relay.ui.Spark
import app.relay.ui.card
import app.relay.ui.pressable
import app.relay.ui.rememberHaptics
import app.relay.ui.sharedTitle
import app.relay.ui.theme.Inter
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlin.math.PI
import kotlin.math.sin

@Composable
fun ChatScreen(sessionId: String, onBack: () -> Unit) {
    // ponytail: remember, not ViewModel; a config change reconnects and replays, which the store handles.
    val store = remember(sessionId) { ChatStore(sessionId) }
    DisposableEffect(store) { store.start(); onDispose { store.stop() } }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { store.poke() }
    val state by store.state.collectAsState()
    val session by produceState<Session?>(null, sessionId) { value = runCatching { RelayApi.session(sessionId) }.getOrNull() }
    val home by produceState<String?>(null) { value = runCatching { RelayApi.home() }.getOrNull() }

    val haptic = rememberHaptics()
    val scope = rememberCoroutineScope()
    val list = rememberLazyListState()
    val thresh = with(LocalDensity.current) { 120.dp.toPx() }

    var everCaught by remember { mutableStateOf(false) }
    var baseline by remember { mutableIntStateOf(Int.MAX_VALUE) } // items at index >= baseline arrived live
    val animated = remember { HashSet<Int>() }                    // live items whose entrance already played
    var pinned by remember { mutableStateOf(true) }
    val auto = remember { mutableStateOf(false) }                 // a programmatic scroll is running

    val streaming = state.streaming.isNotEmpty()
    val end = state.items.size + state.pending.size + (if (streaming) 1 else 0) + (if (state.running) 1 else 0) // "end" row index

    suspend fun toBottom() {
        auto.value = true
        try { list.animateScrollToItem(end) } finally { auto.value = false }
    }

    LaunchedEffect(state.caughtUp) {
        if (state.caughtUp && !everCaught) {
            baseline = state.items.size
            everCaught = true
            list.scrollToItem(end)
        }
    }
    val viewportH by remember { derivedStateOf { list.layoutInfo.viewportSize.height } }
    LaunchedEffect(end, state.streaming.length, viewportH) { if (everCaught && pinned) toBottom() }

    val nearBottom by remember {
        derivedStateOf {
            val info = list.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()
            last == null || (last.index == info.totalItemsCount - 1 && last.offset + last.size - info.viewportEndOffset < thresh)
        }
    }
    // Only user scrolls change pinning; content growing under a pinned list must not unpin it.
    LaunchedEffect(list) {
        snapshotFlow { (list.isScrollInProgress && !auto.value) to nearBottom }.collect { (user, nb) -> if (user) pinned = nb }
    }

    var wasRunning by remember { mutableStateOf(false) }
    LaunchedEffect(state.running) {
        if (everCaught && wasRunning && !state.running) haptic(HapticFeedbackType.LongPress)
        wasRunning = state.running
    }

    var toastText by remember { mutableStateOf("") }
    var toastOn by remember { mutableStateOf(false) }
    var dropped by remember { mutableStateOf(false) }
    var hadConn by remember { mutableStateOf(false) }
    LaunchedEffect(state.connected) {
        if (state.connected) {
            hadConn = true
            if (dropped) { dropped = false; toastText = "Back online"; toastOn = true; delay(1800); toastOn = false }
        } else if (hadConn) {
            toastOn = false
            delay(700) // brief blips (resume) stay silent
            dropped = true; toastText = "Reconnecting…"; toastOn = true
        }
    }

    Column(Modifier.fillMaxSize().background(Relay.Ivory)) {
        Header(sessionId, session, home, state.connected, state.connects, onBack)
        Box(Modifier.weight(1f).fillMaxWidth()) {
            val listAlpha by animateFloatAsState(if (everCaught) 1f else 0f, Motion.soft(), label = "list")
            LazyColumn(
                state = list,
                modifier = Modifier.fillMaxSize().graphicsLayer { alpha = listAlpha },
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                itemsIndexed(state.items, key = { i, _ -> i }, contentType = { _, it -> it::class }) { i, it ->
                    val fresh = remember { i >= baseline && animated.add(i) }
                    ItemView(it, fresh, Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null))
                }
                items(state.pending, key = { "p${it.id}" }) {
                    UserBubble(it.text, Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null)
                        .entrance(true, alpha = 0.75f, rise = 16.dp, from = 0.96f, origin = TransformOrigin(1f, 1f)))
                }
                if (streaming) item(key = "stream") {
                    StreamingText(state.streaming, Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null).entrance(true, rise = 10.dp, from = 1f))
                }
                if (state.running) item(key = "working") {
                    Working(Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null).entrance(true, rise = 8.dp, from = 1f))
                }
                item(key = "end") { Spacer(Modifier.height(1.dp)) }
            }

            // Qualified on purpose: inside Box-in-Column the ColumnScope overload would be picked (DslMarker error).
            androidx.compose.animation.AnimatedVisibility(!everCaught, enter = fadeIn(), exit = fadeOut(Motion.soft())) { ChatSkeleton() }

            androidx.compose.animation.AnimatedVisibility(
                toastOn, Modifier.align(Alignment.TopCenter).padding(top = 10.dp),
                enter = slideInVertically(Motion.bouncy()) { -it * 2 } + fadeIn(Motion.snappy()),
                exit = slideOutVertically(Motion.snappy()) { -it * 2 } + fadeOut(Motion.snappy()),
            ) {
                AnimatedContent(toastText, label = "toast") { t ->
                    Row(
                        Modifier.shadow(8.dp, CircleShape, ambientColor = Relay.Ink.copy(alpha = 0.2f), spotColor = Relay.Ink.copy(alpha = 0.2f))
                            .clip(CircleShape).background(Relay.Ink).padding(horizontal = 14.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(Modifier.size(7.dp).background(if (t == "Back online") Relay.Live else Relay.Offline, CircleShape))
                        Spacer(Modifier.width(8.dp))
                        Text(t, color = Relay.Ivory, fontFamily = Inter, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    }
                }
            }

            androidx.compose.animation.AnimatedVisibility(
                everCaught && !pinned, Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp),
                enter = slideInVertically(Motion.bouncy()) { it } + scaleIn(Motion.bouncy(), 0.9f) + fadeIn(Motion.snappy()),
                exit = slideOutVertically(Motion.snappy()) { it } + scaleOut(Motion.snappy(), 0.9f) + fadeOut(Motion.snappy()),
            ) {
                Row(
                    Modifier.pressable { pinned = true; scope.launch { toBottom() } }
                        .height(40.dp)
                        .shadow(10.dp, CircleShape, ambientColor = Relay.Ink.copy(alpha = 0.2f), spotColor = Relay.Ink.copy(alpha = 0.2f))
                        .clip(CircleShape).background(Relay.Ink).padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Glyph(DOWN, 16.dp, Relay.Ivory)
                    Spacer(Modifier.width(6.dp))
                    Text("Jump to latest", color = Relay.Ivory, fontFamily = Inter, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                }
            }
        }
        Composer(
            running = state.running,
            onSend = { store.send(it) },
            onStop = { store.interrupt() },
        )
    }
}

// ---------------------------------------------------------------- header

@Composable
private fun Header(sessionId: String, session: Session?, home: String?, connected: Boolean, connects: Int, onBack: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().background(Relay.Ivory)
            .drawBehind { val y = size.height - 0.5.dp.toPx(); drawLine(Relay.Sand, Offset(0f, y), Offset(size.width, y), 1.dp.toPx()) }
            .statusBarsPadding().padding(start = 4.dp, end = 12.dp, top = 4.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.pressable(onClick = onBack).size(44.dp).semantics { contentDescription = "Back to sessions" },
            contentAlignment = Alignment.Center,
        ) { Glyph(BACK, 22.dp, Relay.Ink) }
        Column(Modifier.weight(1f)) {
            Text(
                session?.title ?: " ", Modifier.sharedTitle(sessionId),
                style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Relay.Ink),
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                ConnDot(connected, connects)
                Spacer(Modifier.width(6.dp))
                Text(
                    session?.let { "${tilde(it.cwd, home)} · ${modelLabel(it.model)} · ${modeLabel(it.permissionMode)}" } ?: "",
                    style = Type.small, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun ConnDot(connected: Boolean, connects: Int) {
    val color by animateColorAsState(if (connected) Relay.Live else Relay.Offline, Motion.soft(), label = "dot")
    val ring = remember { Animatable(1f) }
    LaunchedEffect(connects) {
        if (connects > 0) { ring.snapTo(0f); ring.animateTo(1f, tween(900, easing = FastOutSlowInEasing)) }
    }
    val pulse = if (!connected) rememberInfiniteTransition(label = "off")
        .animateFloat(1f, 0.65f, infiniteRepeatable(tween(550, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "p") else null
    Canvas(Modifier.size(7.dp)) {
        val r = size.minDimension / 2
        val p = ring.value
        if (p < 1f) drawCircle(Relay.Live.copy(alpha = 0.7f * (1f - p)), radius = r * (1f + 2f * p))
        drawCircle(color, radius = r * (pulse?.value ?: 1f))
    }
}

// ---------------------------------------------------------------- rows

/** Fade + rise + scale in once, on a spring. Not fresh = already in place. */
@Composable
private fun Modifier.entrance(
    fresh: Boolean, alpha: Float = 1f, rise: Dp = 12.dp, from: Float = 0.98f, origin: TransformOrigin = TransformOrigin.Center,
): Modifier {
    val p = remember { Animatable(if (fresh) 0f else 1f) }
    LaunchedEffect(Unit) { if (p.value < 1f) p.animateTo(1f, Motion.snappy()) }
    return graphicsLayer {
        val v = p.value
        this.alpha = alpha * v.coerceIn(0f, 1f)
        translationY = (1f - v) * rise.toPx()
        val s = from + (1f - from) * v
        scaleX = s; scaleY = s
        transformOrigin = origin
    }
}

@Composable
private fun ItemView(it: ChatItem, fresh: Boolean, modifier: Modifier) {
    // User/Text replace the optimistic bubble / streamed text in place, so they never animate in.
    when (it) {
        is ChatItem.User -> UserBubble(it.text, modifier)
        is ChatItem.Text -> Markdown(it.text, modifier)
        is ChatItem.Tool -> ToolCard(it, modifier.entrance(fresh))
        is ChatItem.Note -> Text(
            it.text, modifier.fillMaxWidth().entrance(fresh), textAlign = TextAlign.Center,
            style = Type.small.copy(color = if (it.bad) Relay.Bad else Relay.Muted),
        )
    }
}

private val BubbleShape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp, bottomEnd = 4.dp, bottomStart = 18.dp)

@Composable
private fun UserBubble(text: String, modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
        Box(Modifier.fillMaxWidth(0.82f), contentAlignment = Alignment.CenterEnd) {
            Text(text, Modifier.clip(BubbleShape).background(Relay.Sand).padding(horizontal = 14.dp, vertical = 10.dp), style = Type.bubble)
        }
    }
}

/** Streamed prose: each new chunk fades in. Text arriving mid-fade joins it at the current alpha (never darkens back). */
@Composable
private fun StreamingText(text: String, modifier: Modifier) {
    val latest by rememberUpdatedState(text)
    var tail by remember { mutableIntStateOf(0) }
    val a = remember { Animatable(0f) }
    LaunchedEffect(Unit) {
        snapshotFlow { latest.length }.collect { len ->
            if (len > tail) {
                a.animateTo(1f, tween(320, easing = LinearOutSlowInEasing))
                tail = latest.length
                a.snapTo(0f)
            } else if (len < tail) tail = len
        }
    }
    Markdown(text, modifier, if (text.length > tail) Fade(tail, a.value) else null)
}

@Composable
private fun Working(modifier: Modifier) {
    val t = rememberInfiniteTransition(label = "work")
    val rot by t.animateFloat(0f, 360f, infiniteRepeatable(tween(2400, easing = LinearEasing)), label = "rot")
    val sc by t.animateFloat(1f, 0.8f, infiniteRepeatable(tween(600, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "sc")
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Spark(18.dp, modifier = Modifier.graphicsLayer { rotationZ = rot; scaleX = sc; scaleY = sc })
        Spacer(Modifier.width(8.dp))
        Text("Working", color = Relay.Muted, fontFamily = Inter, fontSize = 13.sp)
        Spacer(Modifier.width(4.dp))
        Row(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
            repeat(3) { i ->
                val v = t.animateFloat(0f, 1f, infiniteRepeatable(tween(1000, easing = LinearEasing), RepeatMode.Restart, StartOffset(i * 150)), label = "d$i")
                Box(Modifier.graphicsLayer {
                    val s = sin(PI * v.value).toFloat()
                    alpha = 0.25f + 0.75f * s
                    translationY = -2.dp.toPx() * s
                }.size(4.dp).background(Relay.Muted, CircleShape))
            }
        }
    }
}

@Composable
private fun ChatSkeleton() {
    Column(Modifier.fillMaxSize().background(Relay.Ivory).padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Skeleton(Modifier.align(Alignment.End).fillMaxWidth(0.6f).height(48.dp), 18.dp)
        Skeleton(Modifier.fillMaxWidth().height(44.dp), 14.dp)
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf(0.92f, 0.8f, 0.66f).forEach { Skeleton(Modifier.fillMaxWidth(it).height(16.dp)) }
        }
    }
}

// ---------------------------------------------------------------- tool card

private val prettyJson = Json { prettyPrint = true }
private fun pretty(s: String) = runCatching { prettyJson.encodeToString(JsonElement.serializer(), Json.parseToJsonElement(s)) }.getOrDefault(s)

@Composable
private fun ToolCard(t: ChatItem.Tool, modifier: Modifier) {
    var open by rememberSaveable { mutableStateOf(false) }
    val status = when { t.result == null -> 0; t.result.error -> 2; else -> 1 }
    val rot by animateFloatAsState(if (open) 90f else 0f, Motion.snappy(), label = "chev")
    Column(modifier.fillMaxWidth().card(14.dp)) {
        Row(
            Modifier.pressable { open = !open }.fillMaxWidth().heightIn(min = 44.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(26.dp).clip(RoundedCornerShape(8.dp)).background(Relay.Paper), contentAlignment = Alignment.Center) {
                Glyph(if (t.isEdit) FILE else TERMINAL, 15.dp, Relay.Muted)
            }
            Spacer(Modifier.width(10.dp))
            Text(t.name, fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Relay.Ink, maxLines = 1)
            Spacer(Modifier.width(8.dp))
            Text(t.summary, Modifier.weight(1f), style = Type.code.copy(fontSize = 12.sp, color = Relay.Muted), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.width(8.dp))
            StatusPill(status)
            Spacer(Modifier.width(6.dp))
            Glyph(CHEVRON, 14.dp, Relay.Muted, Modifier.graphicsLayer { rotationZ = rot })
        }
        AnimatedVisibility(
            open,
            enter = expandVertically(Motion.soft()) + fadeIn(Motion.soft()),
            exit = shrinkVertically(Motion.snappy()) + fadeOut(Motion.snappy()),
        ) {
            Column(Modifier.fillMaxWidth().drawBehind { drawLine(Relay.Sand, Offset.Zero, Offset(size.width, 0f), 1.dp.toPx()) }) {
                val input = remember(t.inputJson) { pretty(t.inputJson) }
                Text(
                    input, Modifier.fillMaxWidth().heightIn(max = 240.dp).background(Relay.Paper)
                        .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 8.dp),
                    style = Type.code.copy(color = Relay.Body),
                )
                t.result?.let { r ->
                    // ponytail: capped so a 1MB log can't stall layout; add "show all" if anyone misses the tail.
                    Text(
                        r.text.ifEmpty { "(no output)" }.take(20_000),
                        Modifier.fillMaxWidth().heightIn(max = 380.dp).background(Relay.Code)
                            .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 10.dp),
                        style = Type.code.copy(color = Relay.Line),
                    )
                }
            }
        }
    }
}

@Composable
private fun StatusPill(status: Int) {
    AnimatedContent(
        status,
        transitionSpec = {
            (scaleIn(Motion.bouncy(), 0.6f) + fadeIn(Motion.snappy())) togetherWith
                (scaleOut(Motion.snappy(), 0.6f) + fadeOut(Motion.snappy())) using SizeTransform(clip = false)
        },
        label = "pill",
    ) { s ->
        val (bg, fg, label) = when (s) {
            0 -> Triple(Relay.RustTint, Relay.Rust, "running")
            2 -> Triple(Relay.BadTint, Relay.Bad, "error")
            else -> Triple(Relay.OkTint, Relay.Ok, "done")
        }
        val pulse = if (s == 0) rememberInfiniteTransition(label = "run")
            .animateFloat(1f, 0.4f, infiniteRepeatable(tween(600, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "a") else null
        Text(
            label,
            Modifier.clip(CircleShape).background(bg).padding(horizontal = 8.dp, vertical = 2.dp).graphicsLayer { alpha = pulse?.value ?: 1f },
            color = fg, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 11.sp,
        )
    }
}

// ---------------------------------------------------------------- composer

@Composable
private fun Composer(running: Boolean, onSend: suspend (String) -> Unit, onStop: suspend () -> Unit) {
    var text by rememberSaveable { mutableStateOf("") }
    var err by remember { mutableStateOf<String?>(null) }
    var focused by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    val empty = text.isBlank()
    val border by animateColorAsState(if (focused) Relay.Clay else Relay.Line, Motion.soft(), label = "border")
    val sendScale by animateFloatAsState(if (empty) 0.92f else 1f, Motion.bouncy(), label = "ss")
    val sendAlpha by animateFloatAsState(if (empty) 0.45f else 1f, Motion.soft(), label = "sa")
    val field = TextStyle(fontFamily = Inter, fontSize = 15.sp, lineHeight = 21.sp, color = Relay.Ink)

    fun send() {
        val t = text.trim()
        if (t.isEmpty()) return
        text = ""; err = null
        haptic(HapticFeedbackType.TextHandleMove)
        scope.launch {
            try { onSend(t) } catch (e: CancellationException) { throw e } catch (e: Exception) {
                if (text.isEmpty()) text = t
                err = e.message ?: "Couldn't send"
            }
        }
    }

    Column(
        Modifier.fillMaxWidth().background(Relay.Ivory)
            .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 12.dp),
    ) {
        AnimatedVisibility(err != null, enter = expandVertically(Motion.snappy()) + fadeIn(), exit = shrinkVertically(Motion.snappy()) + fadeOut()) {
            Text(err ?: "", Modifier.padding(start = 8.dp, end = 8.dp, bottom = 6.dp), style = Type.small.copy(color = Relay.Bad))
        }
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp)).background(Color.White)
                .border(1.dp, border, RoundedCornerShape(22.dp)).padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            BasicTextField(
                value = text,
                onValueChange = { text = it; if (err != null) err = null },
                modifier = Modifier.weight(1f).heightIn(min = 40.dp).onFocusChanged { focused = it.isFocused },
                textStyle = field,
                maxLines = 6,
                cursorBrush = SolidColor(Relay.Clay),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                decorationBox = { inner ->
                    Box(Modifier.padding(vertical = 9.5.dp), contentAlignment = Alignment.CenterStart) {
                        if (text.isEmpty()) Text(if (running) "Queue a follow-up…" else "Reply…", style = field.copy(color = Relay.Muted))
                        inner()
                    }
                },
            )
            AnimatedVisibility(
                running,
                enter = expandHorizontally(Motion.snappy()) + scaleIn(Motion.bouncy()) + fadeIn(Motion.snappy()),
                exit = shrinkHorizontally(Motion.snappy()) + scaleOut(Motion.snappy()) + fadeOut(Motion.snappy()),
            ) {
                Box(
                    Modifier.pressable {
                        haptic(HapticFeedbackType.TextHandleMove)
                        scope.launch {
                            try { onStop() } catch (e: CancellationException) { throw e } catch (e: Exception) { err = e.message ?: "Couldn't stop" }
                        }
                    }.size(40.dp).clip(CircleShape).background(Relay.Ink).semantics { contentDescription = "Stop Claude" },
                    contentAlignment = Alignment.Center,
                ) { Box(Modifier.size(12.dp).clip(RoundedCornerShape(2.dp)).background(Color.White)) }
            }
            Box(
                Modifier.pressable(enabled = !empty) { send() }
                    .graphicsLayer { scaleX = sendScale; scaleY = sendScale; alpha = sendAlpha }
                    .size(40.dp).clip(CircleShape).background(Relay.Rust).semantics { contentDescription = "Send" },
                contentAlignment = Alignment.Center,
            ) { Glyph(UP, 18.dp, Color.White) }
        }
    }
}

// ---------------------------------------------------------------- icons (24-unit polylines)

private val BACK = listOf(floatArrayOf(15f, 5f, 8f, 12f, 15f, 19f))
private val CHEVRON = listOf(floatArrayOf(9f, 6f, 15f, 12f, 9f, 18f))
private val UP = listOf(floatArrayOf(12f, 19f, 12f, 5f), floatArrayOf(6f, 11f, 12f, 5f, 18f, 11f))
private val DOWN = listOf(floatArrayOf(12f, 5f, 12f, 19f), floatArrayOf(6f, 13f, 12f, 19f, 18f, 13f))
private val TERMINAL = listOf(floatArrayOf(5f, 8f, 9f, 12f, 5f, 16f), floatArrayOf(12f, 16f, 19f, 16f))
private val FILE = listOf(floatArrayOf(14f, 3f, 6f, 3f, 6f, 21f, 18f, 21f, 18f, 7f, 14f, 3f), floatArrayOf(14f, 3f, 14f, 7f, 18f, 7f))

@Composable
private fun Glyph(lines: List<FloatArray>, size: Dp, color: Color, modifier: Modifier = Modifier, weight: Dp = 2.dp) {
    Canvas(modifier.size(size)) {
        val k = this.size.width / 24f
        val st = Stroke(weight.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)
        for (l in lines) {
            val path = Path().apply {
                moveTo(l[0] * k, l[1] * k)
                for (i in 2 until l.size step 2) lineTo(l[i] * k, l[i + 1] * k)
            }
            drawPath(path, color, style = st)
        }
    }
}
