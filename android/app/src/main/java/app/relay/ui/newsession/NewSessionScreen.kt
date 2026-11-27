package app.relay.ui.newsession

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetState
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.relay.data.Dir
import app.relay.data.MODELS
import app.relay.data.MODES
import app.relay.data.Option
import app.relay.data.RelayApi
import app.relay.data.tilde
import app.relay.ui.PrimaryButton
import app.relay.ui.SectionLabel
import app.relay.ui.Skeleton
import app.relay.ui.card
import app.relay.ui.pressable
import app.relay.ui.rememberHaptics
import app.relay.ui.theme.Inter
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private enum class SheetKind { Model, Mode, Folder }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewSessionScreen(onClose: () -> Unit, onStarted: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()

    var home by remember { mutableStateOf<String?>(null) }
    val recent = remember { mutableStateListOf<String>() }
    var loading by remember { mutableStateOf(true) }
    LaunchedEffect(Unit) {
        val h = launch { home = attempt { RelayApi.home() } }
        attempt { RelayApi.recentFolders() }?.let { recent.addAll(it) }
        h.join()
        loading = false
    }

    var picked by rememberSaveable { mutableStateOf<String?>(null) }   // explicit choice (row tap or browser)
    var browsed by rememberSaveable { mutableStateOf<String?>(null) }  // folder chosen in the browser, shown first
    var model by rememberSaveable { mutableStateOf("opus") }
    var mode by rememberSaveable { mutableStateOf("acceptEdits") }     // never default to bypass
    var prompt by rememberSaveable { mutableStateOf("") }
    var sheet by remember { mutableStateOf<SheetKind?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val folder = picked ?: recent.firstOrNull() ?: home
    val folders = (listOfNotNull(browsed) + recent + listOfNotNull(home)).distinct()
    val canStart = folder != null && prompt.isNotBlank() && !busy

    Column(Modifier.fillMaxSize().background(Relay.Ivory).imePadding()) {
        // Header
        Row(Modifier.statusBarsPadding().padding(start = 8.dp, end = 20.dp, top = 12.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(44.dp).clip(CircleShape).pressable(onClick = onClose), contentAlignment = Alignment.Center) {
                Glyph(G.X, Relay.Ink, 20.dp)
            }
            Spacer(Modifier.width(4.dp))
            Text("New session", style = Type.sheetTitle, color = Relay.Ink)
        }

        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)) {

            Section("Project folder") {
                Column(Modifier.fillMaxWidth().card().animateContentSize(Motion.snappy())) {
                    if (loading) { FolderSkeleton(); FolderSkeleton() }
                    else folders.forEachIndexed { i, f ->
                        key(f) {
                            if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                            FolderRow(
                                name = if (f == home) "Home folder" else f.substringAfterLast('/').ifEmpty { "/" },
                                path = tilde(f, home), selected = f == folder, index = i,
                            ) { haptic(HapticFeedbackType.TextHandleMove); picked = f }
                        }
                    }
                    HorizontalDivider(color = Relay.LineSoft)
                    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).pressable { sheet = SheetKind.Folder }.padding(horizontal = 14.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Glyph(G.PLUS, Relay.Rust, 18.dp)
                        Text("Browse folders on Alienware", style = Type.rowTitle, color = Relay.Rust)
                    }
                }
            }

            Section("Setup") {
                Column(Modifier.fillMaxWidth().card()) {
                    val m = MODELS.first { it.key == model }
                    val p = MODES.first { it.key == mode }
                    PickerRow("Model", m.label, null) { sheet = SheetKind.Model }
                    HorizontalDivider(color = Relay.LineSoft)
                    PickerRow("Permissions", p.label, p.desc) { sheet = SheetKind.Mode }
                }
            }

            Section("First message") {
                var focused by remember { mutableStateOf(false) }
                val border by animateColorAsState(if (focused) Relay.Clay else Relay.Line, Motion.snappy(), label = "border")
                val shape = RoundedCornerShape(16.dp)
                BasicTextField(
                    value = prompt, onValueChange = { prompt = it; error = null },
                    textStyle = Type.body.copy(fontSize = 15.sp, lineHeight = 21.75.sp),
                    cursorBrush = SolidColor(Relay.Clay), minLines = 4,
                    modifier = Modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused }
                        .clip(shape).background(Color.White).border(if (focused) 1.5.dp else 1.dp, border, shape)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    decorationBox = { inner ->
                        Box {
                            if (prompt.isEmpty()) Text("What should Claude work on?", style = Type.body.copy(fontSize = 15.sp, color = Relay.Muted.copy(alpha = 0.7f)))
                            inner()
                        }
                    },
                )
            }

            // Keep the last message around so the exit animation doesn't show an empty line.
            var shownError by remember { mutableStateOf("") }
            if (error != null) shownError = error!!
            AnimatedVisibility(error != null,
                enter = fadeIn(Motion.snappy()) + slideInVertically(Motion.bouncy()) { -it / 2 } + expandVertically(Motion.snappy()),
                exit = fadeOut(Motion.snappy()) + shrinkVertically(Motion.snappy())) {
                Text(shownError, style = Type.small.copy(fontSize = 13.sp, color = Relay.Bad))
            }
        }

        // Bottom bar: imePadding above consumes IME insets, so nav bar padding collapses while typing.
        Box(Modifier.fillMaxWidth().background(Relay.Ivory).navigationBarsPadding().padding(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 16.dp)) {
            StartButton(enabled = canStart, busy = busy) {
                val cwd = folder ?: return@StartButton
                haptic(HapticFeedbackType.LongPress)
                busy = true; error = null
                scope.launch {
                    try {
                        onStarted(RelayApi.create(cwd, model, mode, prompt.trim()).id)
                    } catch (e: CancellationException) { throw e } catch (e: Exception) {
                        error = e.message ?: "Couldn't start the session."
                        busy = false
                    }
                }
            }
        }
    }

    when (sheet) {
        SheetKind.Model -> OptionSheet("Model", MODELS, model, onDismiss = { sheet = null }) { model = it }
        SheetKind.Mode -> OptionSheet("Permissions", MODES, mode, onDismiss = { sheet = null }) { mode = it }
        SheetKind.Folder -> FolderSheet(start = folder, home = home, onDismiss = { sheet = null }) { browsed = it; picked = it }
        null -> {}
    }
}

@Composable
private fun Section(label: String, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { SectionLabel(label); content() }
}

@Composable
private fun FolderRow(name: String, path: String, selected: Boolean, index: Int, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).stagger(index).pressable(role = Role.RadioButton, onClick = onClick)
        .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Glyph(G.FOLDER)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(name, style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(path, style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Radio(selected)
    }
}

@Composable
private fun FolderSkeleton() {
    Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Skeleton(Modifier.size(18.dp), radius = 4.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Skeleton(Modifier.fillMaxWidth(0.35f).height(14.dp))
            Skeleton(Modifier.fillMaxWidth(0.55f).height(12.dp))
        }
    }
}

@Composable
private fun PickerRow(label: String, value: String, hint: String?, onClick: () -> Unit) {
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

/** Rust button like [PrimaryButton] but with a crossfading label (idle ↔ "Starting…"). */
@Composable
private fun StartButton(enabled: Boolean, busy: Boolean, onClick: () -> Unit) {
    val bg by animateColorAsState(if (enabled || busy) Relay.Rust else Relay.Rust.copy(alpha = 0.45f), label = "bg")
    Box(Modifier.fillMaxWidth().height(52.dp).clip(RoundedCornerShape(16.dp)).background(bg).pressable(enabled, onClick = onClick),
        contentAlignment = Alignment.Center) {
        AnimatedContent(busy, label = "start", transitionSpec = {
            (slideInVertically(Motion.snappy()) { it } + fadeIn(Motion.snappy())) togetherWith
                (slideOutVertically(Motion.snappy()) { -it } + fadeOut(Motion.snappy()))
        }) { b ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(if (b) "Starting…" else "Start on Alienware", color = Color.White, fontFamily = Inter, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                if (!b) Glyph(G.ARROW, Color.White, 18.dp, stroke = 2f)
            }
        }
    }
}

/** Radio with a rust ring that springs in/out. */
@Composable
private fun Radio(on: Boolean) {
    val s by animateFloatAsState(if (on) 1f else 0f, Motion.bouncy(), label = "radio")
    Box(Modifier.size(22.dp).border(1.5.dp, Color(0xFFC9C6BB), CircleShape)) {
        Box(Modifier.matchParentSize().graphicsLayer { scaleX = s; scaleY = s; alpha = s.coerceIn(0f, 1f) }
            .border(7.dp, Relay.Rust, CircleShape))
    }
}

/** Staggered rise-and-fade entrance for the first dozen items; later (scrolled-in) items appear instantly. */
@Composable
private fun Modifier.stagger(index: Int): Modifier {
    val a = remember { Animatable(if (index < 12) 0f else 1f) }
    LaunchedEffect(Unit) { if (a.value < 1f) { delay(40L + index * 35L); a.animateTo(1f, Motion.snappy()) } }
    return graphicsLayer { alpha = a.value.coerceIn(0f, 1f); translationY = (1f - a.value) * 10.dp.toPx() }
}

/** Animate the sheet away, then drop it from composition. */
@OptIn(ExperimentalMaterial3Api::class)
private fun CoroutineScope.hideThen(state: SheetState, done: () -> Unit) {
    launch { state.hide() }.invokeOnCompletion { done() }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun OptionSheet(title: String, options: List<Option>, value: String, onDismiss: () -> Unit, onPick: (String) -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Text(title, style = Type.sheetTitle, color = Relay.Ink, modifier = Modifier.padding(start = 20.dp, end = 20.dp, bottom = 14.dp))
        Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp).fillMaxWidth().card()) {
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
                        Text(o.label, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold))
                        Text(o.desc, style = Type.small)
                    }
                    Radio(o.key == value)
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun FolderSheet(start: String?, home: String?, onDismiss: () -> Unit, onPick: (String) -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()

    var path by remember { mutableStateOf(start) }          // null = $HOME
    var dir by remember { mutableStateOf<Dir?>(null) }
    var failed by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var reload by remember { mutableIntStateOf(0) }
    var forward by remember { mutableStateOf(true) }
    var hidden by remember { mutableStateOf(false) }

    LaunchedEffect(path, reload) {
        failed = false
        try { dir = RelayApi.fs(path) } catch (e: CancellationException) { throw e } catch (e: Exception) { failed = true }
        refreshing = false
    }
    fun go(p: String, fwd: Boolean) { haptic(HapticFeedbackType.TextHandleMove); forward = fwd; dir = null; failed = false; path = p }

    // On a failed open we still let the user climb out.
    val up = dir?.parent ?: path?.takeIf { failed && it != home }?.substringBeforeLast('/')?.ifEmpty { "/" }

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(0.88f)) {
            Text("Choose folder", style = Type.sheetTitle, color = Relay.Ink, modifier = Modifier.padding(start = 20.dp, end = 20.dp, bottom = 12.dp))

            Row(Modifier.padding(start = 20.dp, end = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                val upAlpha by animateFloatAsState(if (up != null) 1f else 0.4f, Motion.snappy(), label = "up")
                Row(Modifier.height(44.dp).graphicsLayer { alpha = upAlpha }.clip(RoundedCornerShape(12.dp)).background(Color.White)
                    .border(1.dp, Relay.Line, RoundedCornerShape(12.dp))
                    .pressable(enabled = up != null) { up?.let { go(it, fwd = false) } }.padding(horizontal = 14.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Glyph(G.UP, Relay.Ink, 16.dp, stroke = 2f)
                    Text("Up", style = Type.body.copy(fontWeight = FontWeight.Medium))
                }
                Text(dir?.let { tilde(it.path, home) } ?: path?.let { tilde(it, home) } ?: "…", style = Type.path,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Row(Modifier.height(44.dp).clip(RoundedCornerShape(12.dp)).pressable(role = Role.Checkbox) { hidden = !hidden },
                    verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = hidden, onCheckedChange = { hidden = it },
                        colors = CheckboxDefaults.colors(checkedColor = Relay.Rust, uncheckedColor = Color(0xFFC9C6BB)))
                    Text("Hidden", style = Type.body.copy(fontSize = 13.sp, color = Relay.Body), modifier = Modifier.padding(end = 8.dp))
                }
            }

            PullToRefreshBox(isRefreshing = refreshing, onRefresh = { refreshing = true; reload++ },
                modifier = Modifier.weight(1f).fillMaxWidth()) {
                // contentKey: only a change of folder slides; loading -> loaded swaps in place.
                AnimatedContent(targetState = BrowserView(path ?: "~", dir, failed), contentKey = { it.key },
                    modifier = Modifier.fillMaxSize(), label = "dir",
                    transitionSpec = {
                        val d = if (forward) 1 else -1
                        (slideInHorizontally(Motion.snappy()) { it * d / 3 } + fadeIn(Motion.snappy())) togetherWith
                            (slideOutHorizontally(Motion.snappy()) { -it * d / 3 } + fadeOut(Motion.snappy())) using SizeTransform(clip = false)
                    }) { v ->
                    val dirs = v.dir?.dirs?.filter { hidden || !it.startsWith(".") }.orEmpty()
                    // LazyColumn wraps its content height up to the box, so the card hugs short lists.
                    LazyColumn(Modifier.padding(horizontal = 20.dp).fillMaxWidth().card()) {
                        when {
                            v.failed -> item { Text("Can't open that folder.", style = Type.small.copy(fontSize = 13.sp, color = Relay.Bad), modifier = Modifier.padding(16.dp)) }
                            v.dir == null -> items(6) { FolderSkeleton() }
                            dirs.isEmpty() -> item { Text("No subfolders.", style = Type.small.copy(fontSize = 13.sp), modifier = Modifier.padding(16.dp)) }
                            else -> itemsIndexed(dirs, key = { _, d -> d }) { i, d ->
                                if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                                Row(Modifier.fillMaxWidth().heightIn(min = 50.dp).stagger(i)
                                    .pressable { go(v.dir.path.trimEnd('/') + "/" + d, fwd = true) }.padding(horizontal = 14.dp),
                                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    Glyph(G.FOLDER)
                                    Text(d, style = Type.body.copy(fontSize = 14.5.sp), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                    Glyph(G.CHEVRON, size = 16.dp)
                                }
                            }
                        }
                    }
                }
            }

            val current = dir
            val label = when {
                current == null -> "Use folder"
                current.path == home || current.parent == null -> "Use home folder"
                else -> "Use " + current.path.trimEnd('/').substringAfterLast('/')
            }
            PrimaryButton(label, enabled = current != null, modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 16.dp).fillMaxWidth()) {
                val p = current ?: return@PrimaryButton
                haptic(HapticFeedbackType.LongPress)
                onPick(p.path)
                scope.hideThen(state, onDismiss)
            }
        }
    }
}

private data class BrowserView(val key: String, val dir: Dir?, val failed: Boolean)

private suspend fun <T> attempt(block: suspend () -> T): T? =
    try { block() } catch (e: CancellationException) { throw e } catch (e: Exception) { null }

// ---- Stroke icons on a 24-unit grid (no material-icons dependency) ----

private object G {
    const val X = "M18 6L6 18M6 6L18 18"
    const val FOLDER = "M3 6.5C3 5.67 3.67 5 4.5 5H9L11 7.5H19.5C20.33 7.5 21 8.17 21 9V17.5C21 18.33 20.33 19 19.5 19H4.5C3.67 19 3 18.33 3 17.5Z"
    const val CHEVRON = "M9 6L15 12L9 18"
    const val UP = "M12 19V5M5 12L12 5L19 12"
    const val PLUS = "M12 5V19M5 12H19"
    const val ARROW = "M5 12H19M12 5L19 12L12 19"
}

@Composable
private fun Glyph(d: String, color: Color = Relay.Muted, size: Dp = 18.dp, stroke: Float = 1.8f) {
    val path = remember(d) { PathParser().parsePathString(d).toPath() }
    Canvas(Modifier.size(size)) {
        scale(this.size.minDimension / 24f, pivot = Offset.Zero) {
            drawPath(path, color, style = Stroke(stroke, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
    }
}
