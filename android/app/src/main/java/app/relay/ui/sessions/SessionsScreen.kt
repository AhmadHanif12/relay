package app.relay.ui.sessions

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import app.relay.data.RelayApi
import app.relay.data.Session
import app.relay.data.modelLabel
import app.relay.data.tilde
import app.relay.ui.*
import app.relay.ui.theme.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.coroutines.cancellation.CancellationException
import kotlin.math.roundToInt
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// ---------------------------------------------------------------- state

class SessionsViewModel : ViewModel() {
    var sessions by mutableStateOf<List<Session>?>(null); private set
    var error by mutableStateOf<String?>(null); private set
    var home by mutableStateOf<String?>(null); private set
    var refreshing by mutableStateOf(false); private set
    val toasts = Channel<String>(Channel.BUFFERED)

    /** Header/FAB entrance plays once per VM, not on every return from chat. */
    var intro = true
    /** Ids present in the first successful load get the staggered entrance; [entered] marks it done. */
    var staggerIds: Set<String> = emptySet(); private set
    val entered = HashSet<String>()
    // ponytail: ids archived this session stay hidden so an in-flight poll can't resurrect them.
    private val archived = HashSet<String>()

    suspend fun load() {
        try {
            if (home == null) home = RelayApi.home()
            val list = RelayApi.sessions().filter { it.id !in archived }
            if (sessions == null) staggerIds = list.mapTo(HashSet()) { it.id }
            sessions = list
            error = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e.message ?: e.javaClass.simpleName
        }
    }

    fun refresh() {
        viewModelScope.launch { refreshing = true; load(); refreshing = false }
    }

    fun archive(s: Session) {
        archived += s.id
        sessions = sessions?.filter { it.id != s.id }
        viewModelScope.launch {
            try {
                RelayApi.archive(s.id)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                archived -= s.id
                toasts.trySend("Couldn't archive: ${e.message ?: "unknown error"}")
                load()
            }
        }
    }

    fun stop(s: Session) {
        viewModelScope.launch {
            try {
                RelayApi.interrupt(s.id)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                toasts.trySend("Couldn't stop: ${e.message ?: "unknown error"}")
            }
            load()
        }
    }
}

// ---------------------------------------------------------------- screen

private val ACTIONS_W = 152.dp

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionsScreen(onOpen: (String) -> Unit, onNew: () -> Unit) {
    val vm: SessionsViewModel = viewModel()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) { vm.load(); delay(4000) }
        }
    }
    val snack = remember { SnackbarHostState() }
    LaunchedEffect(Unit) { for (m in vm.toasts) snack.showSnackbar(m) }

    val intro = remember { vm.intro.also { vm.intro = false } }
    val sparkIn = remember { Animatable(if (intro) 0f else 1f) }
    val fabIn = remember { Animatable(if (intro) 0f else 1f) }
    LaunchedEffect(Unit) {
        launch { sparkIn.animateTo(1f, Motion.bouncy()) }
        if (fabIn.value < 1f) { delay(150); fabIn.animateTo(1f, spring(dampingRatio = 0.7f, stiffness = Spring.StiffnessMediumLow)) }
    }

    val sessions = vm.sessions
    val loading = sessions == null && vm.error == null
    val running = sessions.orEmpty().filter { it.running }
    val recent = sessions.orEmpty().filter { !it.running }
    var openRow by remember { mutableStateOf<String?>(null) }
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

    val pull = rememberPullToRefreshState()
    val spin = remember { Animatable(0f) }
    LaunchedEffect(vm.refreshing) {
        while (vm.refreshing) spin.animateTo(spin.value + 360f, tween(800, easing = LinearEasing))
    }

    Box(Modifier.fillMaxSize().background(Relay.Ivory)) {
        Column(Modifier.fillMaxSize()) {
            Row(
                Modifier.statusBarsPadding().padding(start = 20.dp, end = 20.dp, top = 20.dp, bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Spark(24.dp, modifier = Modifier.graphicsLayer {
                    val v = sparkIn.value
                    rotationZ = -90f * (1f - v); scaleX = 0.6f + 0.4f * v; scaleY = scaleX
                })
                Text("Relay", style = Type.screenTitle, color = Relay.Ink)
            }

            PullToRefreshBox(
                isRefreshing = vm.refreshing,
                onRefresh = vm::refresh,
                state = pull,
                modifier = Modifier.weight(1f),
                indicator = {
                    Box(
                        Modifier.align(Alignment.TopCenter)
                            .graphicsLayer {
                                val f = pull.distanceFraction
                                translationY = f * 56.dp.toPx() - 44.dp.toPx()
                                alpha = f.coerceIn(0f, 1f)
                                scaleX = 0.6f + 0.4f * f.coerceAtMost(1f); scaleY = scaleX
                                rotationZ = f * 270f + spin.value
                            }
                            .size(40.dp).shadow(6.dp, CircleShape).background(Color.White, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) { Spark(20.dp) }
                },
            ) {
                LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 4.dp, bottom = 120.dp + navBottom),
                ) {
                    vm.error?.let { msg ->
                        item("error") { ErrorBanner(msg, Modifier.animateItem().padding(bottom = 20.dp)) }
                    }
                    item("label-running") { SectionLabel("Running", Modifier.animateItem().padding(start = 4.dp, bottom = 8.dp)) }
                    when {
                        loading -> item("sk-running") { SkeletonCard(1, Modifier.animateItem()) }
                        sessions != null && running.isEmpty() -> item("empty-running") {
                            Text("Nothing running on this machine.", style = Type.small.copy(fontSize = 13.sp),
                                modifier = Modifier.animateItem().fillMaxWidth().card().padding(16.dp))
                        }
                    }
                    itemsIndexed(running, key = { _, s -> s.id }, contentType = { _, _ -> "row" }) { i, s ->
                        ListRow(vm, s, i, i, running.lastIndex, openRow, { openRow = it }, onOpen, Modifier.animateItem())
                    }
                    if (loading || recent.isNotEmpty()) {
                        item("label-recent") { SectionLabel("Recent", Modifier.animateItem().padding(start = 4.dp, top = 24.dp, bottom = 8.dp)) }
                    }
                    if (loading) item("sk-recent") { SkeletonCard(3, Modifier.animateItem()) }
                    itemsIndexed(recent, key = { _, s -> s.id }, contentType = { _, _ -> "row" }) { i, s ->
                        ListRow(vm, s, i, running.size + i, recent.lastIndex, openRow, { openRow = it }, onOpen, Modifier.animateItem())
                    }
                }
            }
        }

        // New session pill
        Row(
            Modifier.align(Alignment.BottomEnd)
                .navigationBarsPadding()
                .padding(end = 20.dp, bottom = 16.dp)
                .graphicsLayer {
                    val v = fabIn.value
                    translationY = (1f - v) * 100.dp.toPx(); alpha = v.coerceIn(0f, 1f)
                }
                .pressable(onClick = onNew)
                .shadow(14.dp, CircleShape, ambientColor = Relay.Rust, spotColor = Relay.Rust)
                .background(Relay.Rust, CircleShape)
                .height(52.dp)
                .padding(start = 16.dp, end = 20.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Glyph(Color.White, 18.dp, plusPath)
            Text("New session", color = Color.White, fontFamily = Inter, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        }

        SnackbarHost(snack, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 80.dp)) {
            Snackbar(it, containerColor = Relay.Ink, contentColor = Relay.Ivory, shape = RoundedCornerShape(14.dp))
        }
    }
}

/** Glue between the list and [SessionRow]; keeps the LazyColumn DSL readable. */
@Composable
private fun ListRow(
    vm: SessionsViewModel, s: Session, i: Int, globalIndex: Int, lastIndex: Int,
    openRow: String?, setOpenRow: (String?) -> Unit, onOpen: (String) -> Unit, modifier: Modifier,
) {
    val stagger = s.id in vm.staggerIds && s.id !in vm.entered
    SessionRow(
        s = s, home = vm.home, first = i == 0, last = i == lastIndex,
        enterDelayMs = if (stagger) globalIndex * 45L else null,
        onEntered = { vm.entered += s.id },
        isOpenRow = openRow == s.id,
        onReveal = { open -> setOpenRow(if (open) s.id else if (openRow == s.id) null else openRow) },
        onOpen = onOpen, onStop = { vm.stop(s) }, onArchive = { vm.archive(s) },
        modifier = modifier,
    )
}

// ---------------------------------------------------------------- row

@Composable
private fun SessionRow(
    s: Session, home: String?, first: Boolean, last: Boolean,
    enterDelayMs: Long?, onEntered: () -> Unit,
    isOpenRow: Boolean, onReveal: (Boolean) -> Unit,
    onOpen: (String) -> Unit, onStop: () -> Unit, onArchive: () -> Unit,
    modifier: Modifier,
) {
    val density = LocalDensity.current
    val wPx = with(density) { ACTIONS_W.toPx() }
    val overshootPx = with(density) { 36.dp.toPx() }
    val risePx = with(density) { 12.dp.toPx() }
    val haptic = rememberHaptics()
    val scope = rememberCoroutineScope()

    var x by remember { mutableFloatStateOf(0f) }
    var open by remember { mutableStateOf(false) }
    var rowW by remember { mutableIntStateOf(0) }
    val job = remember { arrayOfNulls<Job>(1) }

    fun settle(target: Float, velocity: Float = 0f, spec: AnimationSpec<Float> = Motion.snappy(), then: () -> Unit = {}) {
        job[0]?.cancel()
        job[0] = scope.launch {
            animate(x, target, velocity, spec) { v, _ -> x = v }
            then()
        }
    }
    fun snap(toOpen: Boolean, velocity: Float = 0f) {
        if (toOpen && !open) haptic(HapticFeedbackType.TextHandleMove)
        open = toOpen
        onReveal(toOpen)
        settle(if (toOpen) -wPx else 0f, velocity)
    }
    LaunchedEffect(isOpenRow) { if (!isOpenRow && open) snap(false) }

    val enter = remember { Animatable(if (enterDelayMs != null) 0f else 1f) }
    LaunchedEffect(Unit) {
        if (enterDelayMs != null && enter.value < 1f) {
            delay(enterDelayMs)
            enter.animateTo(1f, spring(dampingRatio = 0.85f, stiffness = Spring.StiffnessLow))
            onEntered()
        }
    }

    val drag = rememberDraggableState { d ->
        // rubber-band past the action width
        val step = if (x + d < -wPx && d < 0) d * 0.3f else d
        x = (x + step).coerceIn(-wPx - overshootPx, 0f)
    }
    val run = s.running

    Box(
        modifier.fillMaxWidth()
            .graphicsLayer { alpha = enter.value; translationY = (1f - enter.value) * risePx }
            .cardSlice(first, last)
            .onSizeChanged { rowW = it.width },
    ) {
        // Actions behind the row; hidden at rest so the press-scale doesn't show their edges.
        Row(
            Modifier.matchParentSize().graphicsLayer { alpha = if (x < -0.5f) 1f else 0f },
            horizontalArrangement = Arrangement.End,
        ) {
            val reveal: () -> Float = { (-x / wPx).coerceIn(0f, 1f) }
            Action("Stop", Relay.Ink, Relay.Ivory, FontWeight.Medium, stopPath, enabled = run, reveal = reveal) {
                haptic(HapticFeedbackType.LongPress); snap(false); onStop()
            }
            Action("Archive", Relay.Rust, Color.White, FontWeight.SemiBold, archivePath, enabled = true, reveal = reveal) {
                haptic(HapticFeedbackType.LongPress)
                open = false // else the isOpenRow effect below snaps back and cancels the slide-off
                onReveal(false)
                settle(-rowW.toFloat(), spec = spring(stiffness = Spring.StiffnessMedium, visibilityThreshold = 4f), then = onArchive)
            }
        }

        Row(
            Modifier.fillMaxWidth()
                .offset { IntOffset(x.roundToInt(), 0) }
                .draggable(
                    drag, Orientation.Horizontal,
                    onDragStarted = { job[0]?.cancel() },
                    onDragStopped = { v -> snap(when { v < -1000f -> true; v > 1000f -> false; else -> x < -wPx * 0.35f }, v) },
                )
                .pressable { if (open) snap(false) else onOpen(s.id) }
                .background(Color.White)
                .heightIn(min = 64.dp)
                .padding(14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                Modifier.size(36.dp).clip(RoundedCornerShape(10.dp)).background(if (run) Color.Transparent else Relay.Paper),
                contentAlignment = Alignment.Center,
            ) { if (run) RunningRing(36.dp) else Glyph(Relay.Muted, 18.dp, chatPath) }

            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(s.title, style = Type.rowTitle.copy(fontWeight = if (run) FontWeight.SemiBold else FontWeight.Medium),
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.sharedTitle(s.id))
                Text(tilde(s.cwd, home), style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (run) Text("Working…", style = Type.small.copy(color = Relay.Amber))
                if (s.status == "error") Text("Stopped with an error", style = Type.small.copy(color = Relay.Bad))
            }

            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(modelLabel(s.model), fontFamily = Inter, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, color = Relay.Body,
                    modifier = Modifier.clip(CircleShape).background(Relay.Paper).padding(horizontal = 8.dp, vertical = 2.dp))
                Text(ago(s.updatedAt), style = Type.small.copy(fontSize = 12.sp, fontFeatureSettings = "tnum"))
            }
        }
    }
}

@Composable
private fun Action(
    label: String, bg: Color, fg: Color, weight: FontWeight, icon: Path.(Float) -> Unit,
    enabled: Boolean, reveal: () -> Float, onClick: () -> Unit,
) {
    Column(
        Modifier.width(ACTIONS_W / 2).fillMaxHeight().background(bg).pressable(enabled, onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
    ) {
        Column(
            Modifier.graphicsLayer {
                val p = reveal()
                alpha = p * (if (enabled) 1f else 0.4f); scaleX = 0.6f + 0.4f * p; scaleY = scaleX
            },
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Glyph(fg, 18.dp, icon)
            Text(label, color = fg, fontFamily = Inter, fontSize = 12.sp, fontWeight = weight)
        }
    }
}

/**
 * One slice of a white card list: rounded only on the outer ends, hairline border on the sides
 * (and top/bottom at the ends), LineSoft divider above every non-first slice. Lets each row be its
 * own LazyColumn item so animateItem() can move it between sections.
 */
private fun Modifier.cardSlice(first: Boolean, last: Boolean): Modifier {
    val r = 16.dp
    val shape = RoundedCornerShape(
        topStart = if (first) r else 0.dp, topEnd = if (first) r else 0.dp,
        bottomStart = if (last) r else 0.dp, bottomEnd = if (last) r else 0.dp,
    )
    return clip(shape).background(Color.White).drawWithContent {
        drawContent()
        val sw = 1.dp.toPx()
        val ext = 24.dp.toPx() // push the unwanted top/bottom edges out of the clip
        if (!first) drawLine(Relay.LineSoft, Offset(0f, sw / 2), Offset(size.width, sw / 2), sw)
        val top = if (first) 0f else -ext
        val bottom = if (last) size.height else size.height + ext
        drawRoundRect(
            Relay.Line, topLeft = Offset(sw / 2, top + sw / 2), size = Size(size.width - sw, bottom - top - sw),
            cornerRadius = CornerRadius(r.toPx() - sw / 2), style = Stroke(sw),
        )
    }
}

// ---------------------------------------------------------------- bits

@Composable
private fun SkeletonCard(rows: Int, modifier: Modifier) {
    Column(modifier.fillMaxWidth().card()) {
        repeat(rows) { i ->
            if (i > 0) HorizontalDivider(thickness = 1.dp, color = Relay.LineSoft)
            Row(Modifier.heightIn(min = 64.dp).padding(14.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Skeleton(Modifier.size(36.dp), radius = 10.dp)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Skeleton(Modifier.fillMaxWidth(0.75f).height(14.dp))
                    Skeleton(Modifier.fillMaxWidth(0.5f).height(12.dp))
                }
                Skeleton(Modifier.size(48.dp, 20.dp), radius = 10.dp)
            }
        }
    }
}

@Composable
private fun ErrorBanner(message: String, modifier: Modifier) {
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier.fillMaxWidth().clip(shape).background(Color.White).border(1.dp, Color(0xFFF0C9B4), shape).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text("Can't reach the Alienware.", style = Type.body.copy(fontSize = 13.sp, color = Relay.Bad, fontWeight = FontWeight.Medium))
        Text(message, style = Type.small, maxLines = 3, overflow = TextOverflow.Ellipsis)
    }
}

/** 24-unit stroke icon; [path] builds in units of `u` (= size/24). */
@Composable
private fun Glyph(color: Color, size: Dp, path: Path.(Float) -> Unit) {
    Canvas(Modifier.size(size)) {
        val u = this.size.width / 24f
        drawPath(Path().apply { path(u) }, color,
            style = Stroke(1.8.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
}

private val chatPath: Path.(Float) -> Unit = { u ->
    moveTo(7 * u, 4 * u); lineTo(17 * u, 4 * u); quadraticBezierTo(20 * u, 4 * u, 20 * u, 7 * u)
    lineTo(20 * u, 13 * u); quadraticBezierTo(20 * u, 16 * u, 17 * u, 16 * u); lineTo(12 * u, 16 * u)
    lineTo(8 * u, 19.5f * u); lineTo(8 * u, 16 * u); lineTo(7 * u, 16 * u)
    quadraticBezierTo(4 * u, 16 * u, 4 * u, 13 * u); lineTo(4 * u, 7 * u); quadraticBezierTo(4 * u, 4 * u, 7 * u, 4 * u); close()
}
private val plusPath: Path.(Float) -> Unit = { u ->
    moveTo(12 * u, 5 * u); lineTo(12 * u, 19 * u); moveTo(5 * u, 12 * u); lineTo(19 * u, 12 * u)
}
private val stopPath: Path.(Float) -> Unit = { u ->
    addRoundRect(RoundRect(6 * u, 6 * u, 18 * u, 18 * u, CornerRadius(2.5f * u)))
}
private val archivePath: Path.(Float) -> Unit = { u ->
    addRoundRect(RoundRect(3 * u, 4 * u, 21 * u, 8 * u, CornerRadius(1.5f * u)))
    moveTo(5 * u, 8 * u); lineTo(5 * u, 18 * u); quadraticBezierTo(5 * u, 20 * u, 7 * u, 20 * u)
    lineTo(17 * u, 20 * u); quadraticBezierTo(19 * u, 20 * u, 19 * u, 18 * u); lineTo(19 * u, 8 * u)
    moveTo(10 * u, 12 * u); lineTo(14 * u, 12 * u)
}

private val weekday = DateTimeFormatter.ofPattern("EEE")
private val monthDay = DateTimeFormatter.ofPattern("MMM d")

/** now / 5m / 3h / Tue / Mar 4, matching the web's ago(). updatedAt is epoch ms. */
private fun ago(ms: Long): String {
    val s = (System.currentTimeMillis() - ms) / 1000
    return when {
        s < 60 -> "now"
        s < 3600 -> "${s / 60}m"
        s < 86400 -> "${s / 3600}h"
        else -> Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault())
            .format(if (s < 7 * 86400) weekday else monthDay)
    }
}
