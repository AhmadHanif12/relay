package app.relay.ui

import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.animation.AnimatedVisibilityScope
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.core.*
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.text.font.FontWeight
import app.relay.data.FALLBACK_MODELS
import app.relay.data.ModelInfo
import app.relay.data.Option
import app.relay.data.RelayApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import app.relay.ui.theme.*

/** Clickable with a 0.97 spring press-scale and no ripple. Use on every tappable thing. */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
fun Modifier.pressable(enabled: Boolean = true, role: Role = Role.Button, onLongClick: (() -> Unit)? = null, onClick: () -> Unit): Modifier = composed {
    val src = remember { MutableInteractionSource() }
    val pressed by src.collectIsPressedAsState()
    val s by animateFloatAsState(if (pressed) Motion.PRESS_SCALE else 1f, Motion.bouncy(), label = "press")
    this.graphicsLayer { scaleX = s; scaleY = s }
        .combinedClickable(interactionSource = src, indication = null, enabled = enabled, role = role, onLongClick = onLongClick, onClick = onClick)
}

/** Surface rounded card with hairline border, as in the mock. */
fun Modifier.card(radius: Dp = 16.dp) =
    clip(RoundedCornerShape(radius)).background(Relay.Surface).border(1.dp, Relay.Line, RoundedCornerShape(radius))

/** Code/terminal block: dark in both themes; in dark it sits below the page tone, so it gets a hairline. */
fun Modifier.codeBox(radius: Dp) = RoundedCornerShape(radius).let { sh ->
    clip(sh).background(Relay.Code).then(if (Relay.dark) Modifier.border(1.dp, Relay.Line, sh) else Modifier)
}

@Composable
fun SectionLabel(text: String, modifier: Modifier = Modifier) =
    Text(text.uppercase(), style = Type.sectionLabel, modifier = modifier)

/** Shimmering placeholder block (skeletons, never spinners). */
@Composable
fun Skeleton(modifier: Modifier, radius: Dp = 8.dp) {
    val t = rememberInfiniteTransition(label = "sk")
    val x by t.animateFloat(-1f, 2f, infiniteRepeatable(tween(1300, easing = LinearEasing)), label = "x")
    Box(modifier.clip(RoundedCornerShape(radius)).drawBehind {
        drawRect(Relay.Sand)
        drawRect(Brush.linearGradient(
            listOf(Color.Transparent, (if (Relay.dark) Color.White.copy(alpha = 0.06f) else Color.White.copy(alpha = 0.55f)), Color.Transparent),
            start = Offset(size.width * x - size.width, 0f), end = Offset(size.width * x, size.height)))
    })
}

/** Clay spark glyph from the mock (asterisk of four strokes). */
@Composable
fun Spark(size: Dp = 20.dp, color: Color = Relay.Clay, modifier: Modifier = Modifier) {
    Box(modifier.size(size).drawBehind {
        val w = this.size.width; val c = w / 2; val r = w * 0.375f; val d = r * 0.707f
        val st = w * 0.083f
        drawLine(color, Offset(c, c - r), Offset(c, c + r), st, StrokeCap.Round)
        drawLine(color, Offset(c - r, c), Offset(c + r, c), st, StrokeCap.Round)
        drawLine(color, Offset(c - d, c - d), Offset(c + d, c + d), st, StrokeCap.Round)
        drawLine(color, Offset(c + d, c - d), Offset(c - d, c + d), st, StrokeCap.Round)
    })
}

/** Spinning clay arc around a breathing spark: a live/running session. */
@Composable
fun RunningRing(size: Dp = 36.dp) {
    val t = rememberInfiniteTransition(label = "ring")
    val rot by t.animateFloat(0f, 360f, infiniteRepeatable(tween(1400, easing = LinearEasing)), label = "rot")
    val breathe by t.animateFloat(1f, 0.82f, infiniteRepeatable(tween(700, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "b")
    Box(Modifier.size(size), contentAlignment = Alignment.Center) {
        Box(Modifier.matchParentSize().rotate(rot).drawBehind {
            val st = 2.5.dp.toPx()
            drawArc(Relay.RustTint, 0f, 360f, false, style = Stroke(st), topLeft = Offset(st / 2, st / 2), size = Size(this.size.width - st, this.size.height - st))
            drawArc(Relay.Clay, -90f, 100f, false, style = Stroke(st, cap = StrokeCap.Round), topLeft = Offset(st / 2, st / 2), size = Size(this.size.width - st, this.size.height - st))
        })
        Spark(size * 0.45f, modifier = Modifier.scale(breathe))
    }
}

/** Primary rust button (white text), 52dp tall, full width by default. */
@Composable
fun PrimaryButton(text: String, enabled: Boolean = true, modifier: Modifier = Modifier.fillMaxWidth(), trailing: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    val bg by animateColorAsState(if (enabled) Relay.Rust else Relay.Rust.copy(alpha = 0.45f), label = "bg")
    Row(modifier.height(52.dp).clip(RoundedCornerShape(16.dp)).background(bg).pressable(enabled, onClick = onClick),
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
        Text(text, color = Color.White, fontFamily = Inter, fontSize = 15.sp, fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold)
        if (trailing != null) { Spacer(Modifier.width(8.dp)); trailing() }
    }
}

@Composable
fun rememberHaptics(): (HapticFeedbackType) -> Unit { val h = LocalHapticFeedback.current; return { h.performHapticFeedback(it) } }

// ---- Shared element plumbing (session title flies from its row into the chat header) ----

@OptIn(ExperimentalSharedTransitionApi::class)
val LocalSharedScope = staticCompositionLocalOf<SharedTransitionScope?> { null }
val LocalNavScope = staticCompositionLocalOf<AnimatedVisibilityScope?> { null }

@OptIn(ExperimentalSharedTransitionApi::class)
@Composable
fun Modifier.sharedTitle(sessionId: String): Modifier {
    val shared = LocalSharedScope.current ?: return this
    val nav = LocalNavScope.current ?: return this
    return with(shared) {
        this@sharedTitle.sharedBounds(rememberSharedContentState("title-$sessionId"), nav,
            boundsTransform = { _, _ -> Motion.snappy() }, resizeMode = SharedTransitionScope.ResizeMode.ScaleToBounds())
    }
}

// ---- Settings pickers (shared by New session and Chat) ----

@Composable
fun PickerRow(label: String, value: String, hint: String?, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).pressable(onClick = onClick).padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(label, style = Type.rowTitle)
            if (hint != null) AnimatedContent(hint, transitionSpec = { fadeIn(Motion.soft()) togetherWith fadeOut(Motion.soft()) }, label = "hint") {
                Text(it, style = Type.small)
            }
        }
        AnimatedContent(value, label = "value", transitionSpec = {
            (slideInHorizontally(Motion.snappy()) { it / 2 } + fadeIn(Motion.snappy())) togetherWith
                (slideOutHorizontally(Motion.snappy()) { -it / 2 } + fadeOut(Motion.snappy())) using SizeTransform(clip = false)
        }) {
            Text(it, style = Type.body.copy(fontWeight = FontWeight.Medium, color = Relay.Rust))
        }
        Glyph(G.CHEVRON, size = 16.dp)
    }
}

/** Radio with a rust ring that springs in/out. */
@Composable
fun Radio(on: Boolean) {
    val s by animateFloatAsState(if (on) 1f else 0f, Motion.bouncy(), label = "radio")
    Box(Modifier.size(22.dp).border(1.5.dp, Relay.Faint, CircleShape)) {
        Box(Modifier.matchParentSize().graphicsLayer { scaleX = s; scaleY = s; alpha = s.coerceIn(0f, 1f) }
            .border(7.dp, Relay.Rust, CircleShape))
    }
}

/** Staggered rise-and-fade entrance for the first dozen items; later (scrolled-in) items appear instantly. */
@Composable
fun Modifier.stagger(index: Int): Modifier {
    val a = remember { Animatable(if (index < 12) 0f else 1f) }
    LaunchedEffect(Unit) { if (a.value < 1f) { delay(40L + index * 35L); a.animateTo(1f, Motion.snappy()) } }
    return graphicsLayer { alpha = a.value.coerceIn(0f, 1f); translationY = (1f - a.value) * 10.dp.toPx() }
}

/** Animate the sheet away, then drop it from composition. */
@OptIn(ExperimentalMaterial3Api::class)
fun CoroutineScope.hideThen(state: SheetState, done: () -> Unit) {
    launch { state.hide() }.invokeOnCompletion { done() }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun OptionSheet(title: String, options: List<Option>, value: String, onDismiss: () -> Unit, onPick: (String) -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Text(title, style = Type.sheetTitle, color = Relay.Ink, modifier = Modifier.padding(start = 20.dp, end = 20.dp, bottom = 14.dp))
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 24.dp).fillMaxWidth().card()) {
            options.forEachIndexed { i, o ->
                if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).stagger(i)
                    .pressable(role = Role.RadioButton) {
                        haptic(HapticFeedbackType.TextHandleMove)
                        onPick(o.key)
                        scope.hideThen(state, onDismiss)
                    }.padding(horizontal = 14.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        // off: greyed, saying why; a tap still reaches onPick (the caller offers a way round).
                        Text(o.label, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold), color = if (o.off != null) Relay.Muted else Color.Unspecified)
                        (o.off ?: o.desc).takeIf { it.isNotEmpty() }?.let { Text(it, style = Type.small) }
                    }
                    Radio(o.key == value)
                }
            }
        }
    }
}

/** Search field row: focused on open, [trailing] slots in before the close button. */
@Composable
fun SearchBar(query: String, onQuery: (String) -> Unit, placeholder: String, onClose: () -> Unit, modifier: Modifier = Modifier, onSearch: () -> Unit = {}, trailing: @Composable RowScope.() -> Unit = {}) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.weight(1f).height(44.dp).clip(CircleShape).background(Relay.Surface).border(1.dp, Relay.Line, CircleShape).padding(start = 14.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Glyph(G.SEARCH, Relay.Muted, 18.dp)
            Spacer(Modifier.width(8.dp))
            BasicTextField(query, onQuery, Modifier.weight(1f).focusRequester(focus), singleLine = true,
                textStyle = Type.body.copy(fontSize = 15.sp), cursorBrush = SolidColor(Relay.Clay),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), keyboardActions = KeyboardActions(onSearch = { onSearch() }),
                decorationBox = { inner -> Box { if (query.isEmpty()) Text(placeholder, style = Type.body.copy(fontSize = 15.sp, color = Relay.Muted.copy(alpha = 0.7f)), maxLines = 1); inner() } })
            trailing()
        }
        Box(Modifier.size(44.dp).clip(CircleShape).pressable(onClick = onClose).semantics { contentDescription = "Close search" }, contentAlignment = Alignment.Center) {
            Glyph(G.X, Relay.Ink, 20.dp)
        }
    }
}

/** [text] with every case-insensitive occurrence of [q] in semibold on a soft highlight. */
fun highlight(text: String, q: String): androidx.compose.ui.text.AnnotatedString = androidx.compose.ui.text.buildAnnotatedString {
    append(text)
    if (q.isBlank()) return@buildAnnotatedString
    var i = text.indexOf(q, ignoreCase = true)
    while (i >= 0) {
        addStyle(androidx.compose.ui.text.SpanStyle(fontWeight = FontWeight.SemiBold, color = Relay.Ink, background = Relay.RustTint), i, i + q.length)
        i = text.indexOf(q, i + q.length, ignoreCase = true)
    }
}

// ---- Stroke icons on a 24-unit grid (no material-icons dependency) ----

object G {
    const val X = "M18 6L6 18M6 6L18 18"
    const val FOLDER = "M3 6.5C3 5.67 3.67 5 4.5 5H9L11 7.5H19.5C20.33 7.5 21 8.17 21 9V17.5C21 18.33 20.33 19 19.5 19H4.5C3.67 19 3 18.33 3 17.5Z"
    const val CHEVRON = "M9 6L15 12L9 18"
    const val UP = "M12 19V5M5 12L12 5L19 12"
    const val PLUS = "M12 5V19M5 12H19"
    const val ARROW = "M5 12H19M12 5L19 12L12 19"
    const val SERVER = "M4 5.5C4 4.67 4.67 4 5.5 4H18.5C19.33 4 20 4.67 20 5.5V9.5C20 10.33 19.33 11 18.5 11H5.5C4.67 11 4 10.33 4 9.5ZM4 14.5C4 13.67 4.67 13 5.5 13H18.5C19.33 13 20 13.67 20 14.5V18.5C20 19.33 19.33 20 18.5 20H5.5C4.67 20 4 19.33 4 18.5ZM7.5 7.5H8M7.5 16.5H8"
    const val CHECK = "M5 12.5L10 17L19 7"
    const val IMAGE = "M4 6.5C4 5.67 4.67 5 5.5 5H18.5C19.33 5 20 5.67 20 6.5V17.5C20 18.33 19.33 19 18.5 19H5.5C4.67 19 4 18.33 4 17.5ZM4 16L9 11L15 17M13.5 15.5L16 13L20 17M16.5 9.5A1.5 1.5 0 1 1 13.5 9.5A1.5 1.5 0 1 1 16.5 9.5"
    const val MIC = "M9 6A3 3 0 0 1 15 6V11A3 3 0 0 1 9 11ZM5 11A7 7 0 0 0 19 11M12 18V21"
    const val MONITOR = "M4 5H20V15H4ZM9 19H15M12 15V19"
    const val SHARE = "M12 4V15M7.5 8.5L12 4L16.5 8.5M5 13V19H19V13"
    const val CLIP = "M20 11.5L11.9 19.6A5 5 0 0 1 4.8 12.5L13.3 4A3.3 3.3 0 0 1 18 8.7L9.5 17.2A1.7 1.7 0 0 1 7.1 14.8L15 7"
    const val DOC = "M14 3H7A2 2 0 0 0 5 5V19A2 2 0 0 0 7 21H17A2 2 0 0 0 19 19V8ZM14 3V8H19M9 13H15M9 17H13"
    const val DOWNLOAD = "M12 4V15M7.5 10.5L12 15L16.5 10.5M5 19H19"
    const val SEARCH = "M11 18A7 7 0 1 1 11 4A7 7 0 1 1 11 18ZM16 16L20 20"
    const val CARET_UP = "M6 15L12 9L18 15"
    const val CARET_DOWN = "M6 9L12 15L18 9"
    const val UNDO = "M9 14L4 9L9 4M4 9H14.5A5.5 5.5 0 0 1 14.5 20H11"
    const val COPY = "M9 9H18.5C19.33 9 20 9.67 20 10.5V18.5C20 19.33 19.33 20 18.5 20H10.5C9.67 20 9 19.33 9 18.5ZM15 9V5.5C15 4.67 14.33 4 13.5 4H5.5C4.67 4 4 4.67 4 5.5V13.5C4 14.33 4.67 15 5.5 15H9"
}

/** Machine accents (index = Machine.accent mod size). */
val ACCENTS = listOf(Color(0xFFB4532F), Color(0xFF2F6B45), Color(0xFF3B5B8C), Color(0xFF8A4B12), Color(0xFF6B4A8C), Color(0xFF2F6B6B))
fun accent(i: Int) = ACCENTS[i.mod(ACCENTS.size)]

/** Online (green) / offline (grey) / unknown (sand) dot. */
@Composable
fun OnlineDot(online: Boolean?, size: Dp = 7.dp) {
    val c by animateColorAsState(when (online) { true -> Relay.Live; false -> Relay.Offline; null -> Relay.Line }, Motion.soft(), label = "online")
    Box(Modifier.size(size).background(c, CircleShape))
}

@Composable
fun Glyph(d: String, color: Color = Relay.Muted, size: Dp = 18.dp, stroke: Float = 1.8f) {
    val path = remember(d) { PathParser().parsePathString(d).toPath() }
    Canvas(Modifier.size(size)) {
        scale(this.size.minDimension / 24f, pivot = Offset.Zero) {
            drawPath(path, color, style = Stroke(stroke, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
    }
}

/** [api]'s /api/models for [agent]; for Claude, the hardcoded fallback until (or if never) it answers. */
@Composable
fun rememberModels(api: RelayApi, agent: String = "claude"): List<ModelInfo> = rememberModelsState(api, agent).first

/** Models for [agent], plus the error that stopped them loading (e.g. Codex not installed on that computer). */
@Composable
fun rememberModelsState(api: RelayApi, agent: String = "claude"): Pair<List<ModelInfo>, String?> {
    val start = api.cachedModels(agent) ?: if (agent == "claude") FALLBACK_MODELS else emptyList()
    return produceState(start to null as String?, api, agent) {
        value = start to null
        value = try { api.models(agent) to null } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { start to (e.message ?: "Couldn't load models") }
    }.value
}

/** Rename: prefilled field, Save PATCHes {title} (optimistic, via the caller). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RenameSheet(current: String, onDismiss: () -> Unit, onSave: (String) -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    var tf by remember { mutableStateOf(TextFieldValue(current, TextRange(0, current.length))) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    val t = tf.text.replace(Regex("\\s+"), " ").trim()
    val ok = t.isNotEmpty() && t != current
    fun save() { if (ok) { onSave(t.take(120)); scope.hideThen(state, onDismiss) } }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.imePadding().padding(start = 20.dp, end = 20.dp, bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text("Rename session", style = Type.sheetTitle, color = Relay.Ink)
            BasicTextField(
                tf, { tf = it.copy(text = it.text.take(120)) },
                Modifier.fillMaxWidth().focusRequester(focus).clip(RoundedCornerShape(14.dp)).background(Relay.Surface)
                    .border(1.5.dp, Relay.Clay, RoundedCornerShape(14.dp)).padding(horizontal = 14.dp, vertical = 13.dp),
                textStyle = Type.body.copy(fontSize = 15.sp), singleLine = true, cursorBrush = SolidColor(Relay.Clay),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { save() }),
            )
            PrimaryButton("Save", enabled = ok) { save() }
        }
    }
}
