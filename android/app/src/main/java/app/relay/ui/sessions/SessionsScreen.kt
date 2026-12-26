package app.relay.ui.sessions

import androidx.compose.runtime.saveable.rememberSaveable
import androidx.activity.compose.BackHandler
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.nativeCanvas
import app.relay.ui.SearchBar
import app.relay.ui.highlight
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
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import app.relay.ui.RenameSheet
import app.relay.ui.hideThen
import app.relay.ui.stagger
import app.relay.ui.card
import kotlinx.serialization.json.put
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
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
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import app.relay.data.Machine
import app.relay.data.Machines
import app.relay.data.Session
import app.relay.data.TreeRow
import app.relay.data.sessionTree
import app.relay.data.topLevel
import app.relay.data.withoutTrees
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import app.relay.data.modelLabel
import app.relay.data.baseName
import app.relay.data.tilde
import app.relay.ui.*
import app.relay.ui.theme.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.coroutines.cancellation.CancellationException
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// ---------------------------------------------------------------- state

/** One machine's last load. [error] set = offline (sessions are the last good list, if any). */
data class MachineSessions(val sessions: List<Session>?, val error: String?, val home: String?)

/** For calls that must go out whatever becomes of the screen. */
private val outlive = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
private const val UNDO_MS = 5000L

class SessionsViewModel : ViewModel() {
    var byMachine by mutableStateOf<Map<String, MachineSessions>>(emptyMap()); private set
    var loaded by mutableStateOf(false); private set
    var refreshing by mutableStateOf(false); private set
    var filter by mutableStateOf<String?>(null) // machine id, null = all
    val expanded = mutableStateListOf<String>() // parent session keys
    val toasts = Channel<String>(Channel.BUFFERED)

    /** Header/FAB entrance plays once per VM, not on every return from chat. */
    var intro = true
    /** Keys present in the first successful load get the staggered entrance; [entered] marks it done. */
    var staggerIds: Set<String> = emptySet(); private set
    val entered = HashSet<String>()
    // ponytail: keys archived this session stay hidden so an in-flight poll can't resurrect them.
    private val archived = HashSet<String>()
    /** Just archived, Undo still open. Archiving stops running work, so the call waits until that's over. */
    var undo by mutableStateOf<Session?>(null); private set
    private var undoTimer: Job? = null
    private var beforeUndo: MachineSessions? = null

    /** All machines in parallel. */
    suspend fun load() {
        val res = coroutineScope { Machines.list.value.map { m -> async { m.id to loadOne(m) } }.awaitAll().toMap() }
        if (!loaded && res.values.any { it.sessions != null }) {
            staggerIds = res.values.flatMap { it.sessions.orEmpty() }.mapTo(HashSet()) { it.key }
            loaded = true
        }
        byMachine = res
    }

    // Failed loads in a row, per machine. One slow answer (a tailnet path through a relay, a laptop waking up) isn't
    // "offline": the list stays as it was until a second load in a row fails, and even then stays on screen.
    private val fails = java.util.concurrent.ConcurrentHashMap<String, Int>()

    private suspend fun loadOne(m: Machine): MachineSessions {
        val prev = byMachine[m.id]
        return try {
            val home = prev?.home ?: m.api.home()
            MachineSessions(withoutTrees(m.api.sessions().map { it.copy(machineId = m.id) }, archived), null, home)
                .also { fails.remove(m.id) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val n = fails.merge(m.id, 1, Int::plus)!!
            if (n < 2 && prev?.sessions != null) prev
            else MachineSessions(prev?.sessions, e.message ?: e.javaClass.simpleName, prev?.home)
        }
    }

    fun refresh() {
        viewModelScope.launch { refreshing = true; load(); refreshing = false }
    }

    fun archive(s: Session) {
        archiveNow() // one Undo at a time
        archived += s.key
        beforeUndo = byMachine[s.machineId]
        byMachine = byMachine.mapValues { (_, v) -> v.copy(sessions = v.sessions?.let { withoutTrees(it, archived) }) }
        undo = s
        undoTimer = outlive.launch { delay(UNDO_MS); archiveNow() }
    }

    fun undoArchive() {
        val s = undo ?: return
        undo = null; undoTimer?.cancel()
        archived -= s.key
        beforeUndo?.let { byMachine = byMachine + (s.machineId to it) }
        viewModelScope.launch { load() }
    }

    /** Undo is over: its time is up, another one was archived, or the screen or app is going away. */
    fun archiveNow() {
        val s = undo ?: return
        undo = null; undoTimer?.cancel()
        outlive.launch {
            try {
                Machines[s.machineId].api.archive(s.id)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                archived -= s.key
                toasts.trySend("Couldn't archive: ${e.message ?: "unknown error"}")
                load()
            }
        }
    }

    fun delete(s: Session) {
        archived += s.key
        byMachine = byMachine.mapValues { (_, v) -> v.copy(sessions = v.sessions?.filter { it.key != s.key && it.parentId != s.id }) }
        viewModelScope.launch {
            try {
                Machines[s.machineId].api.delete(s.id)
                toasts.trySend("Deleted")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                archived -= s.key
                toasts.trySend("Couldn't delete: ${e.message ?: "unknown error"}")
                load()
            }
        }
    }

    /** Optimistic; a failed PATCH toasts and reloads. */
    fun rename(s: Session, title: String) {
        byMachine = byMachine.mapValues { (_, v) -> v.copy(sessions = v.sessions?.map { if (it.key == s.key) it.copy(title = title) else it }) }
        viewModelScope.launch {
            try {
                Machines[s.machineId].api.patch(s.id, kotlinx.serialization.json.buildJsonObject { put("title", title) })
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                toasts.trySend("Couldn't rename: ${e.message ?: "unknown error"}")
                load()
            }
        }
    }

    fun stop(s: Session) {
        viewModelScope.launch {
            try {
                Machines[s.machineId].api.interrupt(s.id)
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
fun SessionsScreen(onOpen: (Session) -> Unit, onNew: (machineId: String?, cwd: String?) -> Unit, onMachines: () -> Unit, onResume: () -> Unit) {
    val vm: SessionsViewModel = viewModel()
    val machines by Machines.list.collectAsState()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, machines) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) { vm.load(); delay(4000) }
        }
    }
    val snack = remember { SnackbarHostState() }
    LaunchedEffect(vm.undo) {
        val s = vm.undo ?: return@LaunchedEffect
        if (snack.showSnackbar("Archived \"${s.label.take(40)}\"", "Undo", duration = SnackbarDuration.Indefinite) == SnackbarResult.ActionPerformed) vm.undoArchive()
    }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { vm.archiveNow() }
    DisposableEffect(vm) { onDispose { vm.archiveNow() } }
    LaunchedEffect(Unit) { for (m in vm.toasts) snack.showSnackbar(m) }

    val intro = remember { vm.intro.also { vm.intro = false } }
    val sparkIn = remember { Animatable(if (intro) 0f else 1f) }
    val fabIn = remember { Animatable(if (intro) 0f else 1f) }
    LaunchedEffect(Unit) {
        launch { sparkIn.animateTo(1f, Motion.bouncy()) }
        if (fabIn.value < 1f) { delay(150); fabIn.animateTo(1f, spring(dampingRatio = 0.7f, stiffness = Spring.StiffnessMediumLow)) }
    }

    val multi = machines.size > 1
    val filter = vm.filter?.takeIf { f -> machines.any { it.id == f } }
    var openRow by remember { mutableStateOf<String?>(null) }
    var menuFor by remember { mutableStateOf<Session?>(null) }   // long-pressed row
    var renaming by remember { mutableStateOf<Session?>(null) }
    var deleting by remember { mutableStateOf<Session?>(null) }  // asks before deleting for good
    var newMenu by remember { mutableStateOf(false) }
    val onMenu: (Session) -> Unit = { menuFor = it }
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    val isOpen: (Session) -> Boolean = { it.key in vm.expanded }

    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    val q = query.trim()
    // null while a search is out. A machine that fails is skipped; if every one fails, the error shows instead.
    var searchError by remember { mutableStateOf<String?>(null) }
    val results by produceState<List<Session>?>(null, q, filter, machines) {
        value = null; searchError = null
        if (q.isEmpty()) return@produceState
        delay(250)
        val each = coroutineScope {
            machines.filter { filter == null || it.id == filter }.map { m ->
                async { runCatching { m.api.search(q).map { it.copy(machineId = m.id) } } }
            }.awaitAll()
        }
        if (each.isNotEmpty() && each.all { it.isFailure }) searchError = each.first().exceptionOrNull()?.message ?: "Search failed"
        value = each.flatMap { it.getOrDefault(emptyList()) }.sortedByDescending { it.updatedAt }
    }
    BackHandler(searching) { searching = false; query = "" }

    val pull = rememberPullToRefreshState()
    val spin = remember { Animatable(0f) }
    LaunchedEffect(vm.refreshing) {
        while (vm.refreshing) spin.animateTo(spin.value + 360f, tween(800, easing = LinearEasing))
    }

    Box(Modifier.fillMaxSize().background(Relay.Ivory)) {
        Column(Modifier.fillMaxSize()) {
            if (searching) SearchBar(query, { query = it }, "Search chats", onClose = { searching = false; query = "" },
                Modifier.statusBarsPadding().padding(start = 16.dp, end = 8.dp, top = 20.dp, bottom = 12.dp))
            else Row(
                Modifier.statusBarsPadding().padding(start = 20.dp, end = 12.dp, top = 20.dp, bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Spark(24.dp, modifier = Modifier.graphicsLayer {
                    val v = sparkIn.value
                    rotationZ = -90f * (1f - v); scaleX = 0.6f + 0.4f * v; scaleY = scaleX
                })
                Text("Relay", style = Type.screenTitle, color = Relay.Ink, modifier = Modifier.weight(1f))
                if (machines.isNotEmpty()) Box(Modifier.size(44.dp).clip(CircleShape).pressable { searching = true }.semantics { contentDescription = "Search" },
                    contentAlignment = Alignment.Center) { Glyph(G.SEARCH, Relay.Ink, 22.dp) }
                Box(Modifier.size(44.dp).clip(CircleShape).pressable(onClick = onMachines).semantics { contentDescription = "Machines" },
                    contentAlignment = Alignment.Center) { Glyph(G.SERVER, Relay.Ink, 22.dp) }
            }

            if (multi) FilterChips(machines, filter) { vm.filter = it }

            if (searching && q.isNotEmpty()) SearchResults(results, searchError, q, multi, vm, Modifier.weight(1f), navBottom, onOpen)
            else PullToRefreshBox(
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
                            .size(40.dp).shadow(6.dp, CircleShape).background(Relay.Surface, CircleShape).border(1.dp, Relay.Line, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) { Spark(20.dp) }
                },
            ) {
                LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 4.dp, bottom = 120.dp + navBottom),
                ) {
                    item("update") { app.relay.ui.UpdateBanner(Modifier.animateItem()) }
                    var gi = 0 // global row index, for the stagger delay
                    // Sessions grouped by working directory, newest folder first; each shows FOLDER_PREVIEW until expanded.
                    // Waiting and running ones lead their folder so they're never behind "more".
                    fun folders(mid: String, tops: List<Session>, all: List<Session>, home: String?, firstTop: Dp) {
                        tops.groupBy { it.cwd }.entries.forEachIndexed { fi, (cwd, unsorted) ->
                            val list = unsorted.sortedByDescending { if (it.waitingCount > 0) 2 else if (it.busy) 1 else 0 }
                            val fk = "fold:$mid:$cwd"; val mk = "more:$mid:$cwd"
                            val open = fk !in vm.expanded // folders start open; the set records collapsed ones
                            item("fh/$mid/$cwd") {
                                FolderHeader(cwd, home, list.size, list.count { it.busy }, open, if (fi == 0) firstTop else 18.dp, Modifier.animateItem(), onAdd = { onNew(mid, cwd) }) {
                                    if (!vm.expanded.remove(fk)) vm.expanded += fk
                                }
                            }
                            if (!open) return@forEachIndexed
                            val all3 = mk in vm.expanded
                            val shown = if (all3) list else list.take(FOLDER_PREVIEW)
                            val rows = sessionTree(shown, all, isOpen)
                            val hidden = list.size - shown.size
                            val needMore = list.size > FOLDER_PREVIEW
                            val base = gi; gi += rows.size
                            itemsIndexed(rows, key = { _, r -> "f/" + r.key }, contentType = { _, r -> if (r.kids != null) "toggle" else "row" }) { i, r ->
                                val md = Modifier.animateItem()
                                val last = i == rows.lastIndex && !needMore
                                if (r.kids != null) ToggleRow(r, i == 0, last, r.s.key in vm.expanded, md) {
                                    if (!vm.expanded.remove(r.s.key)) vm.expanded += r.s.key
                                } else ListRow(vm, r.s, r.depth, FOLDER, i, base + i, if (needMore) rows.size else rows.lastIndex, openRow, { openRow = it }, onOpen, onMenu, md)
                            }
                            if (needMore) item("fm/$mid/$cwd") {
                                MoreRow(hidden, Modifier.animateItem()) { if (!vm.expanded.remove(mk)) vm.expanded += mk }
                            }
                        }
                    }
                    if (machines.isEmpty()) item("welcome") { Welcome(onMachines, Modifier.animateItem()) }
                    else if (!multi) {
                        val m = machines.first()
                        val st = vm.byMachine[m.id]
                        val all = st?.sessions
                        val loading = all == null && st?.error == null
                        val tops = topLevel(all.orEmpty())
                        st?.error?.let { msg ->
                            item("error") { ErrorBanner(m.name, msg, Modifier.animateItem().padding(bottom = 20.dp)) }
                        }
                        if (loading) item("sk-recent") { SkeletonCard(3, Modifier.animateItem()) }
                        if (all != null && all.isEmpty()) item("empty") {
                            Text("No sessions on this machine yet.", style = Type.small.copy(fontSize = 13.sp),
                                modifier = Modifier.animateItem().fillMaxWidth().card().padding(16.dp))
                        }
                        folders(m.id, tops, all.orEmpty(), st?.home, 0.dp)
                    } else machines.filter { filter == null || it.id == filter }.forEachIndexed { mi, m ->
                        val st = vm.byMachine[m.id]
                        val all = st?.sessions.orEmpty()
                        val offline = st?.error != null
                        item("h/${m.id}") {
                            MachineHeader(m, online = st?.let { !offline }, running = all.count { it.running },
                                Modifier.animateItem().padding(start = 4.dp, top = if (mi == 0) 0.dp else 24.dp, bottom = 8.dp))
                        }
                        when {
                            st == null -> item("sk/${m.id}") { SkeletonCard(2, Modifier.animateItem()) }
                            offline && all.isNotEmpty() -> {
                                item("off/${m.id}") {
                                    Text("Not answering right now (${st?.error.orEmpty()}). This is the last list it sent.",
                                        style = Type.small.copy(fontSize = 12.sp, color = Relay.Muted), maxLines = 2, overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.animateItem().padding(start = 4.dp, bottom = 8.dp))
                                }
                                folders(m.id, topLevel(all), all, st?.home, 0.dp)
                            }
                            offline -> item("off/${m.id}") {
                                Column(Modifier.animateItem().fillMaxWidth().card().padding(16.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text("Offline", style = Type.body.copy(fontSize = 13.sp, color = Relay.Muted, fontWeight = FontWeight.Medium))
                                    Text(st.error.orEmpty(), style = Type.small, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            all.isEmpty() -> item("empty/${m.id}") {
                                Text("No sessions on this machine.", style = Type.small.copy(fontSize = 13.sp),
                                    modifier = Modifier.animateItem().fillMaxWidth().card().padding(16.dp))
                            }
                            else -> {
                                val tops = topLevel(all)
                                folders(m.id, tops, all, st.home, 0.dp)
                            }
                        }
                    }
                }
            }
        }

        // New pill: opens a menu with New session / Resume a session
        if (!searching) Row(
            Modifier.align(Alignment.BottomEnd)
                .navigationBarsPadding()
                .padding(end = 20.dp, bottom = 16.dp)
                .graphicsLayer {
                    val v = fabIn.value
                    translationY = (1f - v) * 100.dp.toPx(); alpha = v.coerceIn(0f, 1f)
                }
                .pressable(onClick = if (machines.isEmpty()) onMachines else ({ newMenu = true }))
                .glow(Relay.Rust)
                .background(Relay.Rust, CircleShape)
                .height(52.dp)
                .padding(start = 16.dp, end = 20.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Glyph(Color.White, 18.dp, plusPath)
            Text(if (machines.isEmpty()) "Add a machine" else "New", color = Color.White, fontFamily = Inter, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        }
        if (newMenu) NewMenu(onDismiss = { newMenu = false }, onNew = { onNew(null, null) }, onResume = onResume)

        menuFor?.let { s ->
            SessionMenu(s, onDismiss = { menuFor = null }, onNew = { onNew(s.machineId, s.cwd) }, onRename = { renaming = s }, onStop = { vm.stop(s) }, onArchive = { vm.archive(s) }, onDelete = { deleting = s })
        }
        deleting?.let { s ->
            AlertDialog(onDismissRequest = { deleting = null }, containerColor = Relay.Ivory,
                title = { Text("Delete this session?", style = Type.sheetTitle, color = Relay.Ink) },
                text = { Text("\"${s.label}\", its sub-sessions, chat history and images are removed from the computer for good. This can't be undone.", style = Type.small, color = Relay.Body) },
                confirmButton = { TextButton(onClick = { deleting = null; vm.delete(s) }) { Text("Delete", color = Relay.Bad, fontWeight = FontWeight.SemiBold) } },
                dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel", color = Relay.Ink) } })
        }
        renaming?.let { s -> RenameSheet(s.label, onDismiss = { renaming = null }) { vm.rename(s, it) } }

        SnackbarHost(snack, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 80.dp)) {
            // Type.body carries its own Ink colour, which would win over contentColor: Ink on Ink.
            androidx.compose.material3.MaterialTheme(typography = androidx.compose.material3.Typography(bodyMedium = Type.body.copy(color = Relay.Ivory))) {
                Snackbar(it, containerColor = Relay.Ink, contentColor = Relay.Ivory, actionColor = Relay.Clay, shape = RoundedCornerShape(14.dp))
            }
        }
    }
}

@Composable
private fun FilterChips(machines: List<Machine>, selected: String?, onSelect: (String?) -> Unit) {
    val haptic = rememberHaptics()
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        (listOf<Machine?>(null) + machines).forEach { m ->
            val on = selected == m?.id
            val bg by animateColorAsState(if (on) Relay.Ink else Relay.Surface, Motion.soft(), label = "chip")
            Text(m?.name ?: "All", Modifier.clip(CircleShape).background(bg).border(1.dp, if (on) Relay.Ink else Relay.Line, CircleShape)
                .pressable { haptic(HapticFeedbackType.TextHandleMove); onSelect(m?.id) }.padding(horizontal = 14.dp, vertical = 7.dp),
                style = Type.small.copy(fontWeight = FontWeight.Medium, color = if (on) Relay.Ivory else Relay.Body), maxLines = 1)
        }
    }
}

@Composable
private fun MachineHeader(m: Machine, online: Boolean?, running: Int, modifier: Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.size(8.dp).clip(RoundedCornerShape(2.dp)).background(accent(m.accent)))
        SectionLabel(m.name)
        OnlineDot(online)
        if (running > 0) Text("$running running", style = Type.small.copy(fontSize = 12.sp, color = Relay.Amber))
    }
}

/** "N sub-sessions · M running" under a parent; expands its children. */
@Composable
private fun ToggleRow(r: TreeRow, first: Boolean, last: Boolean, open: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val kids = r.kids.orEmpty()
    val run = kids.count { it.running }
    val rot by animateFloatAsState(if (open) 90f else 0f, Motion.snappy(), label = "chev")
    Row(modifier.fillMaxWidth().cardSlice(first, last).treeLine(r.depth).pressable(onClick = onClick).heightIn(min = 40.dp)
        .padding(start = 14.dp + INDENT * r.depth, end = 14.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("${kids.size} sub-session${if (kids.size == 1) "" else "s"}", style = Type.small.copy(fontWeight = FontWeight.Medium, color = Relay.Body))
        if (run > 0) Text("· $run running", style = Type.small.copy(color = Relay.Amber))
        Spacer(Modifier.weight(1f))
        Box(Modifier.graphicsLayer { rotationZ = rot }) { Glyph(G.CHEVRON, size = 14.dp) }
    }
}

private val INDENT = 28.dp
private const val FOLDER = "\u0000folder" // sentinel `home`: row sits under a folder header, so skip its path line
private const val FOLDER_PREVIEW = 3

/** Folder header: last path segment, ~/path, count; tap collapses the folder. */
@Composable
private fun FolderHeader(cwd: String, home: String?, count: Int, running: Int, open: Boolean, top: Dp, modifier: Modifier, onAdd: () -> Unit, onClick: () -> Unit) {
    val rot by animateFloatAsState(if (open) 90f else 0f, Motion.snappy(), label = "fchev")
    Row(modifier.fillMaxWidth().padding(top = top).clip(RoundedCornerShape(12.dp)).pressable(onClick = onClick)
        .padding(start = 4.dp, end = 6.dp, top = 6.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Glyph(Relay.Muted, 16.dp, folderPath)
        Column(Modifier.weight(1f)) {
            Text(baseName(cwd), style = Type.rowTitle.copy(fontSize = 15.sp, fontWeight = FontWeight.SemiBold),
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(tilde(cwd, home), style = Type.path.copy(fontSize = 11.5.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (running > 0) Text("$running running", style = Type.small.copy(fontSize = 12.sp, color = Relay.Amber))
        Text("$count", Modifier.clip(CircleShape).background(Relay.Sand).padding(horizontal = 8.dp, vertical = 2.dp),
            style = Type.small.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Relay.Body))
        Box(Modifier.graphicsLayer { rotationZ = rot }) { Glyph(G.CHEVRON, size = 14.dp) }
        Box(Modifier.size(36.dp).clip(CircleShape).pressable(onClick = onAdd), contentAlignment = Alignment.Center) {
            Glyph(G.PLUS, Relay.RustText, 18.dp)
        }
    }
}

private val folderPath: Path.(Float) -> Unit = { u ->
    moveTo(3f * u, 6f * u); lineTo(9f * u, 6f * u); lineTo(11f * u, 8f * u); lineTo(21f * u, 8f * u)
    lineTo(21f * u, 19f * u); lineTo(3f * u, 19f * u); close()
}

@Composable
private fun MoreRow(n: Int, modifier: Modifier, onClick: () -> Unit) {
    Row(modifier.fillMaxWidth().cardSlice(false, true).pressable(onClick = onClick).heightIn(min = 40.dp).padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Text(if (n > 0) "Show $n more" else "Show less", style = Type.small.copy(fontWeight = FontWeight.Medium, color = Relay.Rust))
    }
}
/** Thin vertical line under the parent's icon for rows at [depth] >= 1. */
private fun Modifier.treeLine(depth: Int): Modifier = if (depth == 0) this else drawBehind {
    val x = (32.dp + INDENT * (depth - 1)).toPx()
    drawLine(Relay.Line, Offset(x, 0f), Offset(x, size.height), 1.5.dp.toPx())
}

/** Glue between the list and [SessionRow]; keeps the LazyColumn DSL readable. */
@Composable
private fun ListRow(
    vm: SessionsViewModel, s: Session, depth: Int, home: String?, i: Int, globalIndex: Int, lastIndex: Int,
    openRow: String?, setOpenRow: (String?) -> Unit, onOpen: (Session) -> Unit, onMenu: (Session) -> Unit, modifier: Modifier,
) {
    val stagger = s.key in vm.staggerIds && s.key !in vm.entered
    SessionRow(
        s = s, depth = depth, home = home, first = i == 0, last = i == lastIndex,
        enterDelayMs = if (stagger) globalIndex * 45L else null,
        onEntered = { vm.entered += s.key },
        isOpenRow = openRow == s.key,
        onReveal = { open -> setOpenRow(if (open) s.key else if (openRow == s.key) null else openRow) },
        onOpen = { onOpen(s) }, onStop = { vm.stop(s) }, onArchive = { vm.archive(s) }, onMenu = { onMenu(s) },
        modifier = modifier,
    )
}

// ---------------------------------------------------------------- row

@Composable
private fun SessionRow(
    s: Session, depth: Int, home: String?, first: Boolean, last: Boolean,
    enterDelayMs: Long?, onEntered: () -> Unit,
    isOpenRow: Boolean, onReveal: (Boolean) -> Unit,
    onOpen: () -> Unit, onStop: () -> Unit, onArchive: () -> Unit, onMenu: () -> Unit,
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
    val run = s.busy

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
                .pressable(onLongClick = { if (open) snap(false); haptic(HapticFeedbackType.LongPress); onMenu() }) { if (open) snap(false) else onOpen() }
                .background(Relay.Surface)
                .treeLine(depth)
                .heightIn(min = 64.dp)
                .padding(start = 14.dp + INDENT * depth, top = 14.dp, end = 14.dp, bottom = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                Modifier.size(36.dp).clip(RoundedCornerShape(10.dp)).background(if (run) Color.Transparent else Relay.Paper),
                contentAlignment = Alignment.Center,
            ) { if (run) RunningRing(36.dp) else Glyph(Relay.Muted, 18.dp, chatPath) }

            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(s.label, style = Type.rowTitle.copy(fontWeight = if (run) FontWeight.SemiBold else FontWeight.Medium),
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.sharedTitle(s.key))
                if (home != FOLDER) Text(tilde(s.cwd, home), style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (s.waitingCount > 0) Text("Needs approval", Modifier.padding(top = 2.dp).clip(CircleShape).background(Relay.Amber)
                    .padding(horizontal = 8.dp, vertical = 2.dp), style = Type.small.copy(fontSize = 11.5.sp, color = Relay.Ivory, fontWeight = FontWeight.SemiBold))
                else if (s.wf > 0) Text(if (s.wf == 1) "Workflow running…" else "${s.wf} workflows running…", style = Type.small.copy(color = Relay.Amber))
                else if (s.running) Text("Working…", style = Type.small.copy(color = Relay.Amber))
                else if (s.bg > 0) Text(if (s.bg == 1) "Background task running…" else "${s.bg} background tasks running…", style = Type.small.copy(color = Relay.Amber))
                else s.loops.firstOrNull()?.let { Text(it.mark, style = Type.small) }
                if (s.status == "error") Text("Stopped with an error", style = Type.small.copy(color = Relay.Bad))
                s.bridge?.let { Text((if (it.offline) "Waiting for " else "Live in ") + it.where + (if (it.oldMod) " · old mod" else ""), style = Type.small.copy(fontSize = 12.sp, color = Relay.Muted)) }
            }

            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(if (s.agent == "codex") "Codex · ${s.model}" else modelLabel(s.model), fontFamily = Inter, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, color = Relay.Body,
                    modifier = Modifier.clip(CircleShape).background(Relay.Paper).padding(horizontal = 8.dp, vertical = 2.dp))
                Text(ago(s.updatedAt), style = Type.small.copy(fontSize = 12.sp, fontFeatureSettings = "tnum"))
            }
        }
    }
}

/** Soft glow centred under a pill. Elevation shadows light from above, so a coloured one pools low and off to the side. */
private fun Modifier.glow(color: Color, radius: Dp = 16.dp, dy: Dp = 3.dp) = drawBehind {
    val paint = android.graphics.Paint().apply {
        this.color = color.copy(alpha = 0.4f).toArgb()
        maskFilter = android.graphics.BlurMaskFilter(radius.toPx(), android.graphics.BlurMaskFilter.Blur.NORMAL)
    }
    val r = size.height / 2
    drawContext.canvas.nativeCanvas.drawRoundRect(0f, dy.toPx(), size.width, size.height + dy.toPx(), r, r, paint)
}

/** Search results: title, where it lives, and the matching line. */
@Composable
private fun SearchResults(results: List<Session>?, error: String?, q: String, multi: Boolean, vm: SessionsViewModel, modifier: Modifier, navBottom: Dp, onOpen: (Session) -> Unit) {
    LazyColumn(modifier.fillMaxSize(), contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 4.dp, bottom = 24.dp + navBottom)) {
        when {
            results == null -> item("sk") { SkeletonCard(3, Modifier) }
            results.isEmpty() -> item("none") {
                Text(if (error != null) "Couldn't search: $error" else "No chats match \"$q\".", style = Type.small.copy(fontSize = 13.sp), modifier = Modifier.fillMaxWidth().card().padding(16.dp))
            }
            else -> itemsIndexed(results, key = { _, s -> s.key }) { i, s ->
                val home = vm.byMachine[s.machineId]?.home
                Column(Modifier.animateItem().fillMaxWidth().cardSlice(i == 0, i == results.lastIndex).pressable { onOpen(s) }
                    .padding(horizontal = 16.dp, vertical = 13.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(highlight(s.label, q), Modifier.weight(1f), style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(ago(s.updatedAt), style = Type.small.copy(fontSize = 12.sp, fontFeatureSettings = "tnum"))
                    }
                    val where = listOfNotNull(tilde(s.cwd, home), if (multi) Machines.find(s.machineId)?.name else null).joinToString(" · ")
                    Text(where, style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    s.snippet?.let { Text(highlight(it, q), style = Type.small.copy(fontSize = 13.sp, color = Relay.Body), maxLines = 2, overflow = TextOverflow.Ellipsis) }
                }
            }
        }
    }
}

/** The New pill's menu: start a session, or pick up one from the terminal / desktop app. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NewMenu(onDismiss: () -> Unit, onNew: () -> Unit, onResume: () -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp).navigationBarsPadding().fillMaxWidth().card()) {
            listOf(
                Triple("New session", "Start a fresh chat in a folder", onNew),
                Triple("Resume a session", "Continue one from your terminal or desktop app", onResume),
            ).forEachIndexed { i, (title, desc, act) ->
                if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                Column(Modifier.fillMaxWidth().stagger(i).pressable { scope.hideThen(state) { onDismiss(); act() } }
                    .padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(title, style = Type.rowTitle, color = Relay.Ink)
                    Text(desc, style = Type.small.copy(fontSize = 13.sp))
                }
            }
        }
    }
}

/** Long-press menu: New session here, Rename, Stop (when running), Archive, Delete. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SessionMenu(s: Session, onDismiss: () -> Unit, onNew: () -> Unit, onRename: () -> Unit, onStop: () -> Unit, onArchive: () -> Unit, onDelete: () -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Text(s.label, style = Type.sheetTitle, color = Relay.Ink, maxLines = 2, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(start = 20.dp, end = 20.dp, bottom = 14.dp))
        Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp).fillMaxWidth().card()) {
            val rows = listOfNotNull("New session here" to onNew, "Rename" to onRename, if (s.running) "Stop" to onStop else null, "Archive" to onArchive, "Delete" to onDelete)
            rows.forEachIndexed { i, (label, act) ->
                if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                Text(label, Modifier.fillMaxWidth().stagger(i).pressable {
                    haptic(HapticFeedbackType.TextHandleMove)
                    scope.hideThen(state) { onDismiss(); act() }
                }.heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 15.dp),
                    style = Type.rowTitle.copy(color = if (label == "Delete") Relay.Bad else Relay.Ink))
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
    return clip(shape).background(Relay.Surface).drawWithContent {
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
private fun ErrorBanner(name: String, message: String, modifier: Modifier) {
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier.fillMaxWidth().clip(shape).background(Relay.Surface).border(1.dp, Relay.RustLine, shape).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text("Can't reach $name.", style = Type.body.copy(fontSize = 13.sp, color = Relay.Bad, fontWeight = FontWeight.Medium))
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
fun ago(ms: Long): String {
    val s = (System.currentTimeMillis() - ms) / 1000
    return when {
        s < 60 -> "now"
        s < 3600 -> "${s / 60}m"
        s < 86400 -> "${s / 3600}h"
        else -> Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault())
            .format(if (s < 7 * 86400) weekday else monthDay)
    }
}

/** First run: nothing to show until the user connects a computer running the Relay server. */
@Composable
private fun Welcome(onMachines: () -> Unit, modifier: Modifier) {
    Column(modifier.fillMaxWidth().padding(top = 8.dp).card().padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("Connect your computer", style = Type.sheetTitle, color = Relay.Ink)
        Text("Relay runs coding sessions on your own computer. Install the Relay server there, then add its address here.", style = Type.small.copy(fontSize = 14.sp, lineHeight = 20.sp))
        PrimaryButton("Add a machine", onClick = onMachines)
    }
}

/**
 * Claude Code and Codex sessions started outside Relay (terminal, desktop app) on every machine, newest first,
 * searchable. Picking one brings it into Relay and opens the chat; the server resumes the same conversation.
 */
@Composable
fun ResumeScreen(onBack: () -> Unit, onOpen: (machineId: String, id: String) -> Unit) {
    val machines by Machines.list.collectAsState()
    val multi = machines.size > 1
    var query by rememberSaveable { mutableStateOf("") }
    val q = query.trim()
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    fun open(m: Machine, o: app.relay.data.Outside, copy: Boolean) {
        busy = o.id
        scope.launch {
            runCatching { m.api.resumeOutside(o.id, copy) }
                .onSuccess { onOpen(m.id, it.id) }
                .onFailure { error = it.message ?: "Couldn't resume" }
            busy = null
        }
    }
    // Codex lets one program at a time have a conversation open; a copy works right away.
    var copying by remember { mutableStateOf<Pair<Machine, app.relay.data.Outside>?>(null) }
    copying?.let { (m, o) ->
        AlertDialog(onDismissRequest = { copying = null }, containerColor = Relay.Ivory,
            title = { Text("Continue in a copy?", style = Type.sheetTitle, color = Relay.Ink) },
            text = { Text("This is still open in the ${o.openIn}. The original stays as it is there.\n\nTo continue the original, close it there and wait about two minutes.", style = Type.small, color = Relay.Body) },
            confirmButton = { TextButton(onClick = { copying = null; open(m, o, true) }) { Text("Continue in a copy", color = Relay.Ink, fontWeight = FontWeight.SemiBold) } },
            dismissButton = { TextButton(onClick = { copying = null }) { Text("Cancel", color = Relay.Ink) } })
    }
    val results by produceState<List<Pair<Machine, app.relay.data.Outside>>?>(null, q, machines) {
        value = null; error = null
        if (q.isNotEmpty()) delay(250)
        val each = coroutineScope { machines.map { m -> async { runCatching { m.api.outsideSessions(q).map { m to it } } } }.awaitAll() }
        if (each.isNotEmpty() && each.all { it.isFailure }) error = each.first().exceptionOrNull()?.message ?: "Couldn't load sessions"
        value = each.flatMap { it.getOrDefault(emptyList()) }.distinctBy { it.first.id + it.second.id }.sortedByDescending { it.second.updatedAt }
    }
    Column(Modifier.fillMaxSize().background(Relay.Ivory)) {
        SearchBar(query, { query = it }, "Search terminal sessions", onClose = onBack,
            Modifier.statusBarsPadding().padding(start = 16.dp, end = 8.dp, top = 20.dp, bottom = 4.dp))
        Text("Claude Code and Codex sessions from your terminal or desktop app. Close it there before continuing here.",
            style = Type.small.copy(fontSize = 13.sp), modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
        val list = results
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 4.dp,
            bottom = 24.dp + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding())) {
            when {
                list == null -> item("sk") { SkeletonCard(3, Modifier) }
                list.isEmpty() -> item("none") {
                    Text(error?.let { "Couldn't load: $it" } ?: if (q.isEmpty()) "No sessions outside Relay yet." else "Nothing matches \"$q\".",
                        style = Type.small.copy(fontSize = 13.sp), modifier = Modifier.fillMaxWidth().card().padding(16.dp))
                }
                else -> itemsIndexed(list, key = { _, (m, o) -> m.id + o.id }) { i, (m, o) ->
                    Column(Modifier.animateItem().fillMaxWidth().cardSlice(i == 0, i == list.lastIndex)
                        .pressable(busy == null) { if (o.agent == "codex" && o.openIn != null) copying = m to o else open(m, o, false) }
                        .graphicsLayer { alpha = if (busy != null && busy != o.id) 0.5f else 1f }
                        .padding(horizontal = 16.dp, vertical = 13.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(highlight(o.title, q), Modifier.weight(1f), style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(if (busy == o.id) "Opening…" else ago(o.updatedAt), style = Type.small.copy(fontSize = 12.sp, fontFeatureSettings = "tnum"))
                        }
                        Text(listOfNotNull(o.source, if (multi) m.name else null, o.cwd).joinToString(" · "), style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        o.snippet?.let { Text(highlight(it, q), style = Type.small.copy(fontSize = 13.sp, color = Relay.Body), maxLines = 2, overflow = TextOverflow.Ellipsis) }
                        o.openIn?.let { Text("Open in the $it. " + if (o.agent == "codex") "Close it there, or continue in a copy." else "Close it there before continuing here.", style = Type.small.copy(fontSize = 12.5.sp, color = Relay.Amber)) }
                    }
                }
            }
        }
        if (list != null && list.isNotEmpty()) error?.let {
            Text(it, style = Type.small.copy(color = Relay.Bad), modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp).navigationBarsPadding())
        }
    }
}
