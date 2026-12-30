package app.relay.ui.chat

import app.relay.ui.SearchBar
import app.relay.data.findText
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
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import app.relay.ui.G
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Switch
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import androidx.compose.material3.SwitchDefaults
import androidx.compose.ui.draw.scale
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
import androidx.activity.compose.BackHandler
import androidx.core.content.ContextCompat
import android.content.Context
import android.content.pm.PackageManager
import android.Manifest
import androidx.compose.animation.Crossfade
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import app.relay.data.Command
import app.relay.data.PromptRef
import app.relay.data.DETACHED
import app.relay.data.ContextUsage
import app.relay.data.PlanUsage
import app.relay.data.Loop
import app.relay.data.Step
import app.relay.data.UsageWindow
import app.relay.data.agentName
import app.relay.data.modesFor
import app.relay.data.ModelInfo
import app.relay.data.RelayException
import app.relay.data.WINDOWS
import app.relay.data.effortLabel
import app.relay.data.effortOptions
import app.relay.data.modelOptions
import app.relay.data.speedLabel
import app.relay.data.speedOptions
import app.relay.data.windowLabel
import app.relay.data.insertCommand
import app.relay.data.slashQuery
import app.relay.data.encodeMentions
import app.relay.data.expired
import app.relay.data.mentionQuery
import androidx.compose.runtime.snapshots.SnapshotStateMap
import androidx.compose.ui.platform.LocalContext
import android.os.VibrationEffect
import android.os.Vibrator
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import app.relay.data.ChangedFile
import app.relay.data.baseName
import app.relay.ui.OptionSheet
import app.relay.ui.PickerRow
import app.relay.ui.PrimaryButton
import app.relay.ui.RenameSheet
import app.relay.ui.hideThen
import app.relay.data.OutImage
import app.relay.ui.SectionLabel
import app.relay.ui.rememberModels
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import app.relay.data.ChatItem
import app.relay.data.AGENTS
import app.relay.data.localLink
import app.relay.data.previewUrl
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import app.relay.data.BgTask
import app.relay.data.taskFor
import app.relay.data.taskLine
import app.relay.data.agentMessage
import app.relay.data.ChatStore
import app.relay.data.RelayApi
import app.relay.data.Machines
import app.relay.ui.RunningRing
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
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.text.style.TextDecoration
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlin.math.PI
import kotlin.math.sin

@Composable
fun ChatScreen(machineId: String, sessionId: String, onBack: () -> Unit, onOpen: (String) -> Unit, onParent: (String) -> Unit) {
    val api = remember(machineId) { Machines[machineId].api }
    // ponytail: remember, not ViewModel; a config change reconnects and replays, which the store handles.
    val store = remember(api, sessionId) { ChatStore(api, sessionId) }
    DisposableEffect(store) { store.start(); onDispose { store.stop() } }
    val ctx = LocalContext.current
    DisposableEffect(machineId, sessionId) {
        val key = "$machineId/$sessionId"
        app.relay.notify.Notices.viewing += key
        app.relay.notify.Notices.nm(ctx).cancel(sessionId, app.relay.notify.Notices.ID_DONE)
        onDispose { app.relay.notify.Notices.viewing -= key }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { store.poke() }
    val state by store.state.collectAsState()
    var session by remember(sessionId) { mutableStateOf<Session?>(null) }
    // Re-read every 10s too, so the "open on your computer" warning follows the desktop app / terminal.
    // Tasks too: a terminal / the desktop app (or a workflow's agents) only leave files, which send no events.
    LaunchedEffect(sessionId, state.settingsBump) { while (true) { runCatching { api.session(sessionId) }.getOrNull()?.let { session = it; if (!it.live || store.state.value.tasks.any { t -> t.running }) store.refreshTasks(0) }; delay(10_000) } }
    val parentId = session?.parentId
    val parent by produceState<Session?>(null, parentId) { if (parentId != null) value = runCatching { api.session(parentId) }.getOrNull() }
    val cwd = session?.cwd
    val codex = session?.agent == "codex"
    val commands by produceState<List<Command>?>(null, cwd, codex) { if (cwd != null) value = runCatching { api.commands(cwd, if (codex) "codex" else "claude") }.getOrNull() ?: emptyList() }
    val models = rememberModels(api, session?.agent ?: "claude")
    var settingsOpen by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var rewinding by remember { mutableStateOf<ChatItem.User?>(null) }
    // Asked for something the computer's Claude Code can't take from the phone (bridge.lacks): the banner says why and
    // offers Take over (Relay's own Claude Code has it all).
    var offer by remember(sessionId) { mutableStateOf<String?>(null) }
    val rewindTo: (ChatItem.User) -> Unit = { u ->
        session?.bridge?.takeIf { "rewind" in it.lacks }?.let { offer = "Claude Code in ${it.where} is too old to rewind from the phone. Rewind there (Relay follows), or take this session over." }
            ?: run { rewinding = u }
    }
    var rewindList by remember { mutableStateOf(false) } // /rewind: pick the prompt from a list, no scrolling back
    var clearing by remember { mutableStateOf<String?>(null) } // /clear, while something still runs: what
    val prefill = remember { mutableStateOf<String?>(null) } // a rewound prompt's text, for the composer
    var viewing by remember { mutableStateOf<String?>(null) }
    var modesOpen by remember { mutableStateOf(false) }
    var modelsOpen by remember { mutableStateOf(false) }
    var btwOpen by remember { mutableStateOf(false) }
    val btwTurns = remember(sessionId) { mutableStateListOf<BtwTurn>() }
    var tasksOpen by remember { mutableStateOf(false) }
    var taskId by remember { mutableStateOf<String?>(null) } // open the sheet straight to this task
    val openTask: (String?) -> Unit = { taskId = it; tasksOpen = true }
    val home by produceState<String?>(null) { value = runCatching { api.home() }.getOrNull() }

    val haptic = rememberHaptics()
    val scope = rememberCoroutineScope()
    fun btw(q: String) { scope.launch { askBtw(api, sessionId, btwTurns, q) } }
    val list = rememberLazyListState()
    val density = LocalDensity.current
    val thresh = with(density) { 120.dp.toPx() }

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
            list.scrollToItem(end) // before everCaught, so the older-page trigger below doesn't see index 0
            everCaught = true
        }
    }
    val viewportH by remember { derivedStateOf { list.layoutInfo.viewportSize.height } }
    LaunchedEffect(end, state.streaming.length, state.output, viewportH) { if (everCaught && pinned) toBottom() }

    // Near the top with more history on the server: fetch the next older page.
    LaunchedEffect(list) {
        snapshotFlow { (everCaught && state.hasOlder && list.firstVisibleItemIndex < 5) to state.items.size }.collect { (go, _) -> if (go) store.loadOlder() }
    }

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
    var toastOk by remember { mutableStateOf(false) }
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

    fun flash(msg: String, ok: Boolean = false) {
        scope.launch { toastText = msg; toastOk = ok; toastOn = true; delay(2500); if (toastText == msg) toastOn = false }
    }

    var changesOpen by remember { mutableStateOf(false) }
    var previewOpen by remember { mutableStateOf(false) }
    var diff by remember { mutableStateOf<DiffTarget?>(null) }
    var fixErr by remember { mutableStateOf<String?>(null) }
    fun secondOpinion(seq: Long?) {
        scope.launch {
            try { val r = api.secondOpinion(sessionId, seq); flash("Second opinion from ${AGENTS.find { it.key == r.agent }?.label ?: r.agent} started", ok = true) }
            catch (e: CancellationException) { throw e } catch (e: Exception) { flash(e.message ?: "Couldn't start a second opinion") }
        }
    }
    // Links to a dev server on the computer (localhost:<port>) open through a private Tailscale preview of that port.
    val uriHandler = LocalUriHandler.current
    fun preview(port: Int, rest: String = "") {
        scope.launch {
            try { uriHandler.openUri(previewUrl(api.openPreview(port), rest)) }
            catch (e: CancellationException) { throw e } catch (e: Exception) {
                val fix = (e as? RelayException)?.fix
                if (fix != null) fixErr = fix else flash(e.message ?: "Couldn't open the preview")
            }
        }
    }
    val links = remember(uriHandler) { object : UriHandler { override fun openUri(uri: String) { localLink(uri)?.let { (p, r) -> preview(p, r) } ?: uriHandler.openUri(uri) } } }

    var settingErr by remember { mutableStateOf<String?>(null) }
    /** Optimistic PATCH: show [optimistic] now, settle on the server's row, roll back + toast on error (which the settings sheet would cover: said in it). */
    fun change(optimistic: (Session) -> Session, body: JsonObjectBuilder.() -> Unit) {
        val before = session ?: return
        session = optimistic(before)
        settingErr = null
        haptic(HapticFeedbackType.TextHandleMove)
        scope.launch {
            try { session = api.patch(sessionId, buildJsonObject(body)) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { session = before; (e.message ?: "Couldn't change settings").let { if (settingsOpen) settingErr = it else flash(it) } }
        }
    }
    /** A permission mode the computer's Claude Code can't take from the phone (Plan in the desktop app): say so instead. */
    fun pickMode(m: String) {
        session?.bridge?.takeIf { m in it.lacks }?.let { offer = "Plan mode can't be set from the phone in ${it.where}. Pick it there, or take this session over to use it here."; return }
        change({ it.copy(permissionMode = m) }) { put("permission_mode", m) }
    }

    /** Switch model; drop an effort level the new model doesn't support. Applies mid-turn too. */
    fun pickModel(m: String) {
        val s = session ?: return
        if (m == s.model) return
        val info = models.find { it.value == m }
        val drop = s.effort != null && info != null && s.effort !in info.efforts
        change({ it.copy(model = m, effort = if (drop) null else it.effort) }) { put("model", m); if (drop) put("effort", JsonNull) }
    }

    /** POST an approval answer; false (and a toast) on failure. 410 = it expired, so refetch what's still waiting. */
    suspend fun answer(aid: String, body: JsonObject): Boolean = try {
        api.answer(sessionId, aid, body); haptic(HapticFeedbackType.TextHandleMove); true
    } catch (e: CancellationException) { throw e } catch (e: Exception) {
        if ((e as? RelayException)?.code == 410) { flash("No longer waiting"); store.refreshWaiting() } else flash(e.message ?: "Couldn't answer")
        false
    }
    // Find in chat: loads the whole history once, then steps through rows whose text contains the query.
    var finding by remember { mutableStateOf(false) }
    var findQ by remember { mutableStateOf("") }
    var findAt by remember { mutableIntStateOf(0) }   // index into `found`
    var findReady by remember { mutableStateOf(false) }
    // After catch-up: before it the older-page cursor isn't known, so loadAll would think there's nothing to fetch.
    LaunchedEffect(finding, state.caughtUp) { if (finding && !findReady && state.caughtUp) { if (!store.loadAll()) flash("Couldn't load the whole chat"); findReady = true } }
    val fq = findQ.trim()
    val found = remember(state.items, fq) { if (fq.isEmpty()) emptyList() else state.items.indices.filter { state.items[it].findText()?.contains(fq, ignoreCase = true) == true } }
    val foundRow = if (finding) found.getOrNull(findAt) else null
    LaunchedEffect(fq, findReady) { findAt = found.lastIndex.coerceAtLeast(0) } // start at the newest match
    LaunchedEffect(foundRow) {
        foundRow ?: return@LaunchedEffect
        pinned = false; auto.value = true
        try { list.animateScrollToItem(foundRow, -with(density) { 80.dp.roundToPx() }) } finally { auto.value = false }
    }
    BackHandler(finding) { finding = false; findQ = "" }

    val waitingAt = state.items.indexOfFirst { it is ChatItem.Approval && it.result == null && !it.expired(state.waiting) }
    // Its buttons are on screen already: the pill would only cover them.
    val waitingSeen by remember(waitingAt) {
        derivedStateOf { list.layoutInfo.run { visibleItemsInfo.any { it.index == waitingAt && it.offset + it.size <= viewportEndOffset } } }
    }
    // Buzz for approvals that arrive live (not on replay).
    val seenApprovals = remember { HashSet<String>() }
    LaunchedEffect(state.items.size, everCaught) {
        if (!everCaught) return@LaunchedEffect
        state.items.forEachIndexed { i, it ->
            if (it is ChatItem.Approval && seenApprovals.add(it.id) && i - state.head >= baseline && it.result == null) {
                haptic(HapticFeedbackType.LongPress)
                ctx.getSystemService(Vibrator::class.java)?.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 50, 90, 50), -1))
            }
        }
    }

    val mdImages = remember(api, cwd) { MdImages(api, cwd) { viewing = it } }
    CompositionLocalProvider(LocalUriHandler provides links, LocalMdImages provides mdImages) {
    Column(Modifier.fillMaxSize().background(Relay.Ivory)) {
        if (finding) Box(Modifier.fillMaxWidth().background(Relay.Ivory)
            .drawBehind { val y = size.height - 0.5.dp.toPx(); drawLine(Relay.Sand, Offset(0f, y), Offset(size.width, y), 1.dp.toPx()) }
            .statusBarsPadding().padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 8.dp)) {
            SearchBar(findQ, { findQ = it }, "Find in chat", onClose = { finding = false; findQ = "" },
                onSearch = { if (found.isNotEmpty()) findAt = (findAt - 1).mod(found.size) }) {
                if (fq.isNotEmpty()) Text(if (!findReady) "…" else if (found.isEmpty()) "0" else "${findAt + 1}/${found.size}",
                    Modifier.padding(horizontal = 6.dp), style = Type.small.copy(fontSize = 12.sp, fontFeatureSettings = "tnum"))
                Box(Modifier.size(34.dp).clip(CircleShape).pressable(enabled = found.isNotEmpty()) { findAt = (findAt - 1).mod(found.size) }
                    .semantics { contentDescription = "Older match" }, contentAlignment = Alignment.Center) { app.relay.ui.Glyph(G.CARET_UP, if (found.isEmpty()) Relay.Line else Relay.Ink, 18.dp) }
                Box(Modifier.size(34.dp).clip(CircleShape).pressable(enabled = found.isNotEmpty()) { findAt = (findAt + 1).mod(found.size) }
                    .semantics { contentDescription = "Newer match" }, contentAlignment = Alignment.Center) { app.relay.ui.Glyph(G.CARET_DOWN, if (found.isEmpty()) Relay.Line else Relay.Ink, 18.dp) }
            }
        }
        else Header("$machineId/$sessionId", session, parent?.let { p -> { onParent(p.id) } }, parent?.label ?: parentId?.let { "parent session" }, session?.let { s -> models.find { it.value == s.model }?.displayName }, home, state.connected, state.connects, state.tasks, { openTask(null) }, { btwOpen = true }, { finding = true }, onBack) { if (session != null) settingsOpen = true }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            val listAlpha by animateFloatAsState(if (everCaught) 1f else 0f, Motion.soft(), label = "list")
            LazyColumn(
                state = list,
                modifier = Modifier.fillMaxSize().graphicsLayer { alpha = listAlpha },
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                // Keys stay put when older history is prepended (head grows), so the list holds its position.
                itemsIndexed(state.items, key = { i, _ -> i - state.head }, contentType = { _, it -> it::class }) { i, it ->
                    val fresh = remember { i - state.head >= baseline && animated.add(i - state.head) }
                    val hit by animateColorAsState(if (i == foundRow) Relay.RustTint else Color.Transparent, Motion.soft(), label = "hit")
                    androidx.compose.runtime.CompositionLocalProvider(LocalFindMark provides if (i == foundRow) fq else null) {
                        ItemView(api, it, fresh, onOpen, { viewing = it }, state.tasks, openTask, state.waiting, home, { b -> answer((it as ChatItem.Approval).id, b) }, session, { diff = it }, ::secondOpinion, { flash(it, ok = true) },
                            { t -> scope.launch { runCatching { store.send(t) }.onFailure { e -> flash("Couldn't send: ${e.message}") } } },
                            rewindTo,
                            Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null).background(hit, RoundedCornerShape(14.dp)),
                            onLimit = { l -> runCatching { if (l.state == "scheduled") api.cancelContinue(sessionId) else api.continueAtReset(sessionId, l.seq) }.onFailure { e -> flash(e.message ?: "Couldn't reach Relay") } },
                            live = (it as? ChatItem.Tool)?.takeIf { t -> t.result == null }?.let { t -> state.output[t.id]?.trimEnd()?.ifEmpty { null } }) { seq ->
                            scope.launch { runCatching { store.cancelQueued(seq) }.onFailure { e -> flash(if ((e as? RelayException)?.code == 409) "Already on your computer" else "Couldn't cancel: ${e.message}") } }
                        }
                    }
                }
                items(state.pending, key = { "p${it.id}" }) {
                    UserBubble(api, it.text, it.images.map { i -> i.key }, onOpen, { viewing = it }, Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null)
                        .entrance(true, alpha = 0.75f, rise = 16.dp, from = 0.96f, origin = TransformOrigin(1f, 1f)))
                }
                if (streaming) item(key = "stream") {
                    StreamingText(state.streaming, Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null).entrance(true, rise = 10.dp, from = 1f))
                }
                if (state.running) item(key = "working") {
                    Working(if (state.compacting) "Compacting conversation" else "Working", Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null).entrance(true, rise = 8.dp, from = 1f))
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
                        Box(Modifier.size(7.dp).background(when { t == "Back online" || toastOk -> Relay.Live; t == "Reconnecting…" -> Relay.Offline; else -> Relay.Bad }, CircleShape))
                        Spacer(Modifier.width(8.dp))
                        Text(t, color = Relay.Ivory, fontFamily = Inter, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    }
                }
            }

            androidx.compose.animation.AnimatedVisibility(
                everCaught && waitingAt >= 0 && !waitingSeen, Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp),
                enter = slideInVertically(Motion.bouncy()) { it } + scaleIn(Motion.bouncy(), 0.9f) + fadeIn(Motion.snappy()),
                exit = slideOutVertically(Motion.snappy()) { it } + scaleOut(Motion.snappy(), 0.9f) + fadeOut(Motion.snappy()),
            ) {
                Row(
                    Modifier.pressable { pinned = false; scope.launch { auto.value = true; try { list.animateScrollToItem(maxOf(waitingAt, 0)) } finally { auto.value = false } } }
                        .height(40.dp)
                        .shadow(10.dp, CircleShape, ambientColor = Relay.Amber.copy(alpha = 0.3f), spotColor = Relay.Amber.copy(alpha = 0.3f))
                        .clip(CircleShape).background(Relay.Amber).padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(7.dp).background(Relay.Ivory, CircleShape))
                    Spacer(Modifier.width(8.dp))
                    Text("${agentName(session?.agent)} needs your approval", color = Relay.Ivory, fontFamily = Inter, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                }
            }

            androidx.compose.animation.AnimatedVisibility(
                everCaught && !pinned && waitingAt < 0 && !finding, Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp),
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
        val agents = state.tasks.filter { it.isAgent && it.running }
        AnimatedVisibility(agents.isNotEmpty(), Modifier.fillMaxWidth(), enter = expandVertically(Motion.snappy()) + fadeIn(Motion.snappy()),
            exit = shrinkVertically(Motion.snappy()) + fadeOut(Motion.snappy())) {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { AgentsPill(agents) { openTask(agents.singleOrNull()?.id) } }
        }
        (state.loops ?: session?.loops)?.takeIf { it.isNotEmpty() }?.let { l ->
            LoopBar(l) { loop, what -> runCatching { store.loop(loop.id, what) }.onFailure { e -> flash(e.message ?: "Couldn't change it") } }
        }
        (state.plan ?: session?.plan)?.takeIf { it.isNotEmpty() }?.let { PlanBar(it) }
        // A Stop on the computer holds the phone's prompts until someone types there; nobody there: take it over.
        // Also an older mod there: taken over while idle, it loads the new one when opened there again.
        // Or not answering there (the desktop app not connected): take it over while no turn runs there.
        // Also something its Claude Code can't take from the phone, just asked for (offer).
        session?.bridge?.takeIf { it.held != null || it.oldMod || (it.offline && !it.running) || offer != null }?.let { b ->
            var confirm by remember { mutableStateOf(false) }
            var taking by remember { mutableStateOf(false) }
            val where = b.where
            Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp).fillMaxWidth().card().padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(if (b.held != null) "Stopped in $where on your computer. It takes no prompts from your phone until someone types there; yours wait."
                    else if (b.detached) DETACHED
                    else if (b.offline && !b.running) "Open in $where on your computer, which isn't answering right now. What you send waits for it, or take it over here."
                    else offer ?: "Running an older Relay mod. Restart this session on the computer, or use Take over, to get the new one.",
                    style = Type.small.copy(fontSize = 13.sp, color = Relay.Amber, lineHeight = 18.sp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (b.held != null || !b.running) Text(if (taking) "Taking over…" else "Take over here", Modifier.clip(CircleShape).background(Relay.AmberTint)
                        .pressable(enabled = !taking) { confirm = true }.padding(horizontal = 12.dp, vertical = 6.dp).semantics { contentDescription = "Take over here" },
                        style = Type.small.copy(fontSize = 13.sp, color = Relay.Ink, fontWeight = FontWeight.SemiBold))
                    if (b.held == null && offer != null) Text("Not now", Modifier.clip(CircleShape).pressable { offer = null }.padding(horizontal = 12.dp, vertical = 6.dp),
                        style = Type.small.copy(fontSize = 13.sp, color = Relay.Ink))
                }
            }
            if (confirm) AlertDialog(onDismissRequest = { confirm = false }, containerColor = Relay.Ivory,
                title = { Text("Take over from your computer?", style = Type.sheetTitle, color = Relay.Ink) },
                text = { Text("Closes Claude Code for this session in $where and runs your waiting prompts here. Opening it there again picks up the conversation, these turns included.",
                    style = Type.small, color = Relay.Body) },
                confirmButton = { TextButton(onClick = {
                    confirm = false; taking = true
                    scope.launch { runCatching { store.takeOver(); offer = null }.onFailure { e -> flash("Couldn't take over: ${e.message}") }; taking = false }
                }) { Text("Take over", color = Relay.Ink, fontWeight = FontWeight.SemiBold) } },
                dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancel", color = Relay.Ink) } })
        }
        session?.openIn?.let { where ->
            Text("This chat is also open in the $where on your computer. It won't see messages sent from here, so close it there first" +
                if (where == "desktop app") " (quit the app, then reopen it to continue there)." else ".",
                style = Type.small.copy(fontSize = 13.sp, color = Relay.Amber, lineHeight = 18.sp),
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp).fillMaxWidth().card().padding(horizontal = 14.dp, vertical = 10.dp))
        }
        Composer(
            api = api, sessionId = sessionId, codex = codex,
            running = state.running,
            suggestion = state.suggestion,
            commands = commands?.let { c -> if (c.any { it.name == "rewind" }) c else c + Command("rewind", "Go back to an earlier prompt", builtin = true) },
            onRewindList = { rewindList = true },
            mode = session?.permissionMode,
            onMode = { m -> pickMode(m); if (m == "bypassPermissions") flash("Bypass on: ${agentName(session?.agent)} won't ask before running anything") },
            onModes = { modesOpen = true },
            model = session?.let { s -> models.find { it.value == s.model }?.displayName ?: modelLabel(s.model) },
            onModels = { modelsOpen = true },
            onSend = { t, imgs, files ->
                // `/btw question` goes to the side chat, not the session.
                val q = t.trim().takeIf { imgs.isEmpty() && files.isEmpty() && it.startsWith("/btw ") }?.removePrefix("/btw ")?.trim()
                if (imgs.isEmpty() && files.isEmpty() && t.trim() == "/rewind") rewindList = true
                else if (q.isNullOrEmpty()) try { store.send(t, imgs, files) } catch (e: RelayException) { if (e.fix == "clear") clearing = e.message else throw e }
                else { btw(q); btwOpen = true }
            },
            onStop = { store.interrupt() },
            prefill = prefill,
        )
    }
    }

    val s = session
    if (modesOpen && s != null) OptionSheet("Permissions", modesFor(s.bridge, s.agent), s.permissionMode, onDismiss = { modesOpen = false }) { m ->
        modesOpen = false; pickMode(m)
    }
    if (modelsOpen && s != null) OptionSheet("Model", modelOptions(models), s.model, onDismiss = { modelsOpen = false }) { m ->
        modelsOpen = false; pickModel(m)
    }
    if (btwOpen) BtwSheet(btwTurns, onAsk = ::btw, onDismiss = { btwOpen = false })
    if (tasksOpen) TasksSheet(api, sessionId, state.tasks, taskId, onDismiss = { tasksOpen = false }, onStop = { store.stopTask(it) }, onMessage = { t, text -> store.send(agentMessage(t, text)) })
    viewing?.let { ImageViewer(api, it) { viewing = null } }
    // /clear while something still runs.
    clearing?.let { why ->
        AlertDialog(onDismissRequest = { clearing = null }, containerColor = Relay.Ivory,
            title = { Text("Stop and clear?", style = Type.sheetTitle, color = Relay.Ink) },
            text = { Text("$why ${agentName(session?.agent)} forgets this conversation; the messages stay here.", style = Type.small, color = Relay.Body) },
            confirmButton = { TextButton(onClick = {
                clearing = null
                scope.launch { try { store.send("/clear", stop = true) } catch (e: CancellationException) { throw e } catch (e: Exception) { flash("Couldn't clear: ${e.message}") } }
            }) { Text("Stop and clear", color = Relay.Bad, fontWeight = FontWeight.SemiBold) } },
            dismissButton = { TextButton(onClick = { clearing = null }) { Text("Cancel", color = Relay.Ink) } })
    }
    if (rewindList) PromptsSheet(api, sessionId, onDismiss = { rewindList = false }) { p -> rewindList = false; rewindTo(ChatItem.User(p.text, seq = p.seq)) }
    rewinding?.let { u ->
        RewindSheet(u.text, running = state.running, codex = codex, onDismiss = { rewinding = null }) { code ->
            try {
                val (text, files) = api.rewind(sessionId, u.seq!!, code)
                prefill.value = text
                flash(if (files == null) "Rewound" else "Rewound · $files file${if (files == 1) "" else "s"} restored", ok = true)
                true
            } catch (e: CancellationException) { throw e } catch (e: Exception) { flash(e.message ?: "Couldn't rewind"); false }
        }
    }
    if (renaming && s != null) RenameSheet(s.label, onDismiss = { renaming = false }) { t ->
        change({ it.copy(title = t) }) { put("title", t) }
    }
    if (settingsOpen && s != null) SettingsSheet(api, s, models, settingErr, onDismiss = { settingsOpen = false; settingErr = null }, onRename = { settingsOpen = false; renaming = true }, onModel = ::pickModel, onEffort = { e -> change({ it.copy(effort = e) }) { put("effort", e) } },
        onSpeed = { v -> change({ it.copy(speed = v) }) { put("speed", v) } },
        onMode = { m -> pickMode(m); if (m in s.bridge?.lacks.orEmpty()) settingsOpen = false },
        onWindow = { w -> change({ it.copy(compactWindow = w) }) { put("compact_window", w) } },
        onChanges = { settingsOpen = false; changesOpen = true }, onSecond = { settingsOpen = false; secondOpinion(null) }, onPreview = { settingsOpen = false; previewOpen = true },
        onCompact = { settingsOpen = false; scope.launch { try { api.prompt(sessionId, "/compact") } catch (e: CancellationException) { throw e } catch (e: Exception) { flash("Couldn't compact: ${e.message}") } } })
    if (changesOpen && s != null) ChangesSheet(api, s, home, onDismiss = { changesOpen = false }, onDiff = { diff = it }, onDone = { flash(it, ok = true) })
    if (previewOpen) PreviewSheet(api, onDismiss = { previewOpen = false }, onOpen = { preview(it) })
    diff?.let { DiffSheet(api, it, home) { diff = null } }
    fixErr?.let { FixDialog(it) { fixErr = null } }
}

// ---------------------------------------------------------------- session settings

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SettingsSheet(
    api: RelayApi, s: Session, models: List<ModelInfo>, error: String?, onDismiss: () -> Unit, onRename: () -> Unit,
    onModel: (String) -> Unit, onEffort: (String?) -> Unit, onSpeed: (String?) -> Unit, onMode: (String) -> Unit, onWindow: (String) -> Unit,
    onChanges: () -> Unit, onSecond: () -> Unit, onPreview: () -> Unit, onCompact: () -> Unit,
) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var sub by remember { mutableStateOf<String?>(null) }
    var ctx by remember { mutableStateOf<ContextUsage?>(null) }
    var ctxMsg by remember { mutableStateOf<String?>(null) }
    var plan by remember { mutableStateOf<PlanUsage?>(null) }
    var planMsg by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        try { plan = api.usage(s.agent) } catch (e: CancellationException) { throw e } catch (e: Exception) { planMsg = e.message ?: "Couldn't load usage" }
    }
    LaunchedEffect(Unit) {
        try { ctx = api.context(s.id) } catch (e: CancellationException) { throw e } catch (e: Exception) {
            ctxMsg = if ((e as? RelayException)?.code == 409) "Send a message to load context" else e.message ?: "Couldn't load context"
        }
    }
    val info = models.find { it.value == s.model }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Session settings", style = Type.sheetTitle, color = Relay.Ink, modifier = Modifier.padding(bottom = 4.dp))
            error?.let { Text("That didn't change: $it", style = Type.small.copy(color = Relay.Bad)) }
            Column(Modifier.fillMaxWidth().card()) { PickerRow("Name", s.label.take(28) + if (s.label.length > 28) "…" else "", null, onRename) }
            Column(Modifier.fillMaxWidth().card()) {
                PickerRow("Model", info?.displayName ?: modelLabel(s.model), null) { sub = "model" }
                HorizontalDivider(color = Relay.LineSoft)
                PickerRow("Effort", effortLabel(s.effort), null) { sub = "effort" }
                HorizontalDivider(color = Relay.LineSoft)
                if (s.bridge == null && !info?.tiers.isNullOrEmpty()) { // open on the computer: set there
                    PickerRow("Speed", speedLabel(s.speed), info?.tiers?.find { it.id == s.speed }?.description) { sub = "speed" }
                    HorizontalDivider(color = Relay.LineSoft)
                }
                PickerRow("Permissions", modeLabel(s.permissionMode), null) { sub = "mode" }
                if (s.agent != "codex") {
                    HorizontalDivider(color = Relay.LineSoft)
                    PickerRow("Auto-compact at", windowLabel(s.compactWindow), null) { sub = "window" }
                }
            }
            Column(Modifier.fillMaxWidth().card()) {
                PickerRow("Changes", "", "Review, commit, push, open a pull request", onChanges)
                HorizontalDivider(color = Relay.LineSoft)
                PickerRow("Second opinion", "", "Another agent reviews the latest work", onSecond)
                HorizontalDivider(color = Relay.LineSoft)
                PickerRow("Preview", "", "Open dev servers running on the computer", onPreview)
            }
            SectionLabel("Context", Modifier.padding(top = 10.dp))
            Box(Modifier.fillMaxWidth().card().padding(14.dp).animateContentSize(Motion.snappy())) {
                val c = ctx
                when {
                    c != null -> ContextSummary(c)
                    ctxMsg != null -> Text(ctxMsg!!, style = Type.small)
                    else -> Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Skeleton(Modifier.fillMaxWidth(0.4f).height(20.dp))
                        Skeleton(Modifier.fillMaxWidth().height(10.dp), 5.dp)
                        Skeleton(Modifier.fillMaxWidth(0.7f).height(14.dp))
                    }
                }
            }
            // Summarize the conversation so far to free context. Messages sent meanwhile wait their turn.
            Column(Modifier.fillMaxWidth().card()) {
                PickerRow("Compact conversation", "", "Summarize earlier messages to free up context", onCompact)
            }
            // Same conversation in a terminal on the computer: the CLI resumes it by its own id.
            // An older server doesn't send the command, and Codex refuses the plain one while Relay has the chat open.
            val codex = s.agent == "codex"
            (if (s.resume != "") s.resume else s.sdkSessionId?.takeIf { !codex }?.let { "cd \"${s.cwd}\"; claude --resume $it" })?.let { cmd ->
                SectionLabel("Continue on your computer", Modifier.padding(top = 10.dp))
                Column(Modifier.fillMaxWidth().card().padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("Run this in a terminal on the computer to pick up this conversation there. Copy puts it on the computer's clipboard too. " +
                        if (codex) "It joins the same live chat: what you say there shows here, and the other way round." else "Use one place at a time so the two don't drift apart.",
                        style = Type.small.copy(lineHeight = 18.sp))
                    app.relay.ui.machines.CommandBox(cmd,
                        alsoComputer = { api.copyResume(s.id) })
                }
            }
            SectionLabel("Plan usage", Modifier.padding(top = 10.dp))
            Column(Modifier.fillMaxWidth().card().padding(14.dp).animateContentSize(Motion.snappy()), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                val p = plan
                when {
                    p != null && p.windows.isNotEmpty() -> p.windows.forEach { UsageRow(it) }
                    p != null -> Text("Not available for this login (plan limits apply to Claude and ChatGPT subscriptions).", style = Type.small)
                    planMsg != null -> Text(planMsg!!, style = Type.small)
                    else -> Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Skeleton(Modifier.fillMaxWidth(0.5f).height(14.dp))
                        Skeleton(Modifier.fillMaxWidth().height(8.dp), 4.dp)
                    }
                }
            }
        }
    }
    when (sub) {
        "model" -> OptionSheet("Model", modelOptions(models), s.model, onDismiss = { sub = null }, onPick = onModel)
        "effort" -> OptionSheet("Effort", effortOptions(info), s.effort.orEmpty(), onDismiss = { sub = null }) { onEffort(it.ifEmpty { null }) }
        "speed" -> OptionSheet("Speed", speedOptions(info), s.speed.orEmpty(), onDismiss = { sub = null }) { onSpeed(it.ifEmpty { null }) }
        "mode" -> OptionSheet("Permissions", modesFor(s.bridge, s.agent), s.permissionMode, onDismiss = { sub = null }, onPick = onMode)
        "window" -> OptionSheet("Auto-compact at", WINDOWS, s.compactWindow ?: "auto", onDismiss = { sub = null }, onPick = onWindow)
    }
}

/** "3:40 PM", or "Tue 3:40 PM" when that isn't within the day. */
private fun clock(ms: Long): String = java.time.Instant.ofEpochMilli(ms).atZone(java.time.ZoneId.systemDefault())
    .format(java.time.format.DateTimeFormatter.ofPattern(if (kotlin.math.abs(ms - System.currentTimeMillis()) < 20 * 3_600_000L) "h:mm a" else "EEE h:mm a"))

/** One plan limit: label, % used and when it resets, and a bar (amber past 75%, red past 90%). */
@Composable
private fun UsageRow(w: UsageWindow) {
    val reset = remember(w.resetsAt) {
        runCatching {
            "resets " + clock(java.time.OffsetDateTime.parse(w.resetsAt).toInstant().toEpochMilli())
        }.getOrNull()
    }
    val color = when { w.used >= 90 -> Relay.Bad; w.used >= 75 -> Relay.Amber; else -> Relay.Clay }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.Bottom) {
            Text(w.label, style = Type.rowTitle.copy(color = Relay.Ink), modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("${w.used}% used", style = Type.small.copy(fontWeight = FontWeight.Medium, color = Relay.Ink))
        }
        Box(Modifier.fillMaxWidth().height(8.dp).clip(CircleShape).background(Relay.Sand)) {
            Box(Modifier.fillMaxWidth((w.used / 100f).coerceIn(0f, 1f)).fillMaxHeight().background(color))
        }
        if (reset != null) Text(reset, style = Type.small)
    }
}

// ---------------------------------------------------------------- header

@Composable
private fun Header(sharedKey: String, session: Session?, onParent: (() -> Unit)?, parentTitle: String?, modelName: String?, home: String?, connected: Boolean, connects: Int, tasks: List<BgTask>, onTasks: () -> Unit, onBtw: () -> Unit, onFind: () -> Unit, onBack: () -> Unit, onSettings: () -> Unit) {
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
            if (parentTitle != null) Text("↑ $parentTitle", Modifier.pressable(enabled = onParent != null) { onParent?.invoke() }.padding(bottom = 1.dp),
                style = Type.small.copy(fontSize = 12.sp, color = Relay.Rust, fontWeight = FontWeight.Medium), maxLines = 1, overflow = TextOverflow.Ellipsis)
        Column(Modifier.fillMaxWidth().pressable(onClick = onSettings).semantics { contentDescription = "Session settings" }) {
            Text(
                session?.label ?: " ", Modifier.sharedTitle(sharedKey),
                style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Relay.Ink),
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                ConnDot(connected, connects)
                Spacer(Modifier.width(6.dp))
                // Open on the computer: what you send runs there. Amber while its Claude Code isn't answering: it waits.
                session?.bridge?.let { b ->
                    Text((if (b.offline) "Waiting · " else if (b.by == "computer") "Busy · " else "Live · ") + when (b.surface) { "desktop" -> "Desktop"; "vscode" -> "VS Code"; else -> "Terminal" },
                        Modifier.clip(CircleShape).background(if (b.offline) Relay.AmberTint else Relay.OkTint).padding(horizontal = 6.dp, vertical = 1.dp),
                        style = Type.small.copy(fontSize = 10.5.sp, fontWeight = FontWeight.SemiBold, color = if (b.offline) Relay.Amber else Relay.Ok), maxLines = 1)
                    Spacer(Modifier.width(6.dp))
                }
                Text(
                    session?.let { s ->
                        listOfNotNull(tilde(s.cwd, home), modelName ?: modelLabel(s.model), s.effort, s.speed?.let { speedLabel(it).lowercase() }, modeLabel(s.permissionMode)).joinToString(" · ")
                    } ?: "",
                    style = Type.small, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
        }
        }
        AnimatedVisibility(tasks.isNotEmpty(), enter = scaleIn(Motion.bouncy(), 0.6f) + fadeIn(Motion.snappy()), exit = scaleOut(Motion.snappy(), 0.6f) + fadeOut(Motion.snappy())) {
            Box(Modifier.padding(start = 8.dp).widthIn(max = 168.dp)) { BackgroundChip(tasks, onTasks) } // leave the title room
        }
        Box(Modifier.padding(start = 4.dp).size(36.dp).clip(CircleShape).pressable(onClick = onFind).semantics { contentDescription = "Find in chat" },
            contentAlignment = Alignment.Center) { app.relay.ui.Glyph(G.SEARCH, Relay.Ink, 19.dp) }
        Text("btw", Modifier.padding(start = 4.dp).clip(CircleShape).pressable(onClick = onBtw).background(Relay.Sand)
            .padding(horizontal = 12.dp, vertical = 6.dp).semantics { contentDescription = "Side chat" },
            fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 12.sp, color = Relay.Muted)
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
private fun ItemView(api: RelayApi, it: ChatItem, fresh: Boolean, onOpen: (String) -> Unit, onImage: (String) -> Unit, tasks: List<BgTask>, onTask: (String) -> Unit, waiting: Set<String>?, home: String?, onAnswer: suspend (JsonObject) -> Boolean,
                     session: Session?, onDiff: (DiffTarget) -> Unit, onSecond: (Long) -> Unit, onDone: (String) -> Unit, onReply: (String) -> Unit, onRewind: ((ChatItem.User) -> Unit)?, modifier: Modifier, onLimit: suspend (ChatItem.Limit) -> Unit = {}, live: String? = null, onCancel: (Long) -> Unit = {}) {
    // User/Text replace the optimistic bubble / streamed text in place, so they never animate in.
    when (it) {
        is ChatItem.User -> UserBubble(api, it.text, it.images, onOpen, onImage, modifier, files = it.files, onRewind = onRewind?.takeIf { _ -> it.seq != null && !it.queued && !it.cancelled }?.let { f -> { f(it) } },
            it.queued, it.cancelled, it.seq?.takeIf { _ -> it.queued && !it.sent }?.let { s -> { onCancel(s) } },
            later = it.queued && !it.sent && session?.bridge?.let { b -> b.running && "midturn" in b.lacks } == true)
        is ChatItem.Text -> Column(modifier) { SelectionContainer { Markdown(it.text) }; CopyButton(it.text, Modifier.offset(x = (-8).dp)) }
        is ChatItem.Tool -> ToolCard(api, it, live, taskFor(it, tasks), onTask, onImage, onDiff, modifier.entrance(fresh))
        is ChatItem.Note -> if (it.mono) Text(
            it.text, modifier.fillMaxWidth().entrance(fresh).clip(RoundedCornerShape(10.dp)).background(Relay.Paper)
                .padding(horizontal = 12.dp, vertical = 9.dp),
            style = Type.code.copy(fontSize = 12.sp, color = if (it.bad) Relay.Bad else Relay.Body),
        ) else Text(
            it.text, modifier.fillMaxWidth().entrance(fresh), textAlign = TextAlign.Center,
            style = Type.small.copy(color = if (it.bad) Relay.Bad else Relay.Muted),
        )
        is ChatItem.Context -> ContextCard(it.report, modifier.entrance(fresh))
        is ChatItem.Child -> ChildCard(it, modifier.entrance(fresh)) { onOpen(it.id) }
        is ChatItem.Report -> ReportNote(it, modifier.entrance(fresh))
        is ChatItem.Thinking -> Thinking(it.text, modifier.entrance(fresh))
        is ChatItem.File -> app.relay.ui.FileRow(api, it.path, it.name, it.size, modifier.entrance(fresh).fillMaxWidth().card(14.dp).padding(horizontal = 12.dp, vertical = 10.dp))
        is ChatItem.Approval -> ApprovalCard(it, agentName(session?.agent), waiting, home, modifier.entrance(fresh), onAnswer)
        is ChatItem.Changes -> ChangesCard(api, session, home, it, modifier.entrance(fresh), onDiff, onSecond, onDone)
        is ChatItem.Checks -> ChecksCard(api, session?.id, it, modifier.entrance(fresh))
        is ChatItem.Next -> NextCard(it, modifier.entrance(fresh), onReply)
        is ChatItem.Limit -> LimitCard(it, modifier.entrance(fresh), onLimit)
    }
}

/** What goes on by itself, pinned above the composer: each with its own Stop, a goal with Pause too. */
@Composable
private fun LoopBar(loops: List<Loop>, onAct: suspend (Loop, String) -> Unit) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    val now by produceState(System.currentTimeMillis()) { while (true) { delay(30_000); value = System.currentTimeMillis() } }
    fun act(l: Loop, what: String) { if (!busy) { busy = true; scope.launch { try { onAct(l, what) } finally { busy = false } } } }
    Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp).fillMaxWidth().card().heightIn(max = 182.dp).verticalScroll(rememberScrollState())
        .padding(start = 14.dp, end = 6.dp)) {
        loops.forEach { l ->
            Row(Modifier.fillMaxWidth().heightIn(min = 50.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).padding(vertical = 6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(l.name, fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Relay.Ink)
                        Spacer(Modifier.width(8.dp))
                        Text(l.text, fontFamily = Inter, fontSize = 13.sp, color = Relay.Body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Text(loopNow(l, now), style = Type.small.copy(fontSize = 12.sp, color = if (l.state in setOf("working", "blocked", "limited")) Relay.Amber else Relay.Muted),
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (l.kind == "goal") LoopAction(if (l.state == "working") "Pause" else "Resume", Relay.Ink, !busy) { act(l, if (l.state == "working") "pause" else "resume") }
                LoopAction("Stop", Relay.Bad, !busy && l.state != "stopping") { act(l, "stop") }
            }
        }
    }
}

@Composable
private fun LoopAction(text: String, color: Color, enabled: Boolean, onClick: () -> Unit) {
    Box(Modifier.heightIn(min = 44.dp).clip(CircleShape).pressable(enabled = enabled, onClick = onClick).padding(horizontal = 10.dp), contentAlignment = Alignment.Center) {
        Text(text, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 13.sp, color = if (enabled) color else Relay.Muted)
    }
}

/** What it's doing, or when it runs next. */
private fun loopNow(l: Loop, now: Long): String = when (l.state) {
    "working" -> "Working now"
    "stopping" -> "Stopping…"
    "paused" -> if (l.held) "Paused for a moment" else "Paused"
    "blocked" -> "Can't get further by itself"
    "limited" -> l.at?.let { "Waits for the usage limit, until ${clock(it)}" } ?: "Stopped at a limit"
    else -> listOfNotNull(l.every, l.at?.takeIf { it > now }?.let { "next run ${clock(it)}" }).joinToString(" · ").ifEmpty { "Runs again soon" }
}

/** The task list, pinned above the composer and live: one line (progress + the step under way), tap for every step. */
@Composable
private fun PlanBar(steps: List<Step>) {
    val done = steps.count { it.status == "completed" }
    val now = steps.firstOrNull { it.status == "in_progress" } ?: steps.firstOrNull { it.status != "completed" }
    var open by remember { mutableStateOf(false) }
    Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp).fillMaxWidth().card().animateContentSize(Motion.snappy()).padding(horizontal = 14.dp, vertical = 6.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 36.dp).pressable { open = !open }, verticalAlignment = Alignment.CenterVertically) {
            Text("Tasks", fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Relay.Ink)
            Spacer(Modifier.width(8.dp))
            Text("$done/${steps.size}" + if (done == steps.size) " done" else "", style = Type.small.copy(fontSize = 13.sp))
            Spacer(Modifier.width(8.dp))
            Text(if (open) "" else now?.content.orEmpty(), fontFamily = Inter, fontSize = 13.sp, color = Relay.Body, maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Glyph(CHEVRON, 14.dp, Relay.Muted, Modifier.rotate(if (open) 90f else 0f))
        }
        Box(Modifier.fillMaxWidth().height(3.dp).clip(CircleShape).background(Relay.Line)) {
            Box(Modifier.fillMaxWidth(if (steps.isEmpty()) 0f else done / steps.size.toFloat()).fillMaxHeight().background(Relay.Ok))
        }
        if (open) Column(Modifier.heightIn(max = 280.dp).verticalScroll(rememberScrollState()).padding(top = 6.dp)) {
            steps.forEach { x ->
                Row(Modifier.padding(vertical = 3.dp), verticalAlignment = Alignment.Top) {
                    Box(Modifier.size(width = 16.dp, height = 19.dp), contentAlignment = Alignment.Center) {
                        when (x.status) {
                            "completed" -> Glyph(CHECK, 14.dp, Relay.Ok)
                            "in_progress" -> Box(Modifier.size(8.dp).clip(CircleShape).background(Relay.Rust))
                            else -> Box(Modifier.size(10.dp).border(1.5.dp, Relay.Faint, CircleShape))
                        }
                    }
                    Spacer(Modifier.width(8.dp))
                    Text(x.content, fontFamily = Inter, fontSize = 13.5.sp, lineHeight = 19.sp,
                        fontWeight = if (x.status == "in_progress") FontWeight.Medium else FontWeight.Normal,
                        color = when (x.status) { "completed" -> Relay.Muted; "in_progress" -> Relay.Ink; else -> Relay.Body },
                        textDecoration = if (x.status == "completed") TextDecoration.LineThrough else null)
                }
            }
        }
    }
}

/** The desktop app's next-step box: what's done, one question, and reply buttons while it's still the latest turn. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun NextCard(n: ChatItem.Next, modifier: Modifier, onReply: (String) -> Unit) {
    var sent by remember { mutableStateOf(false) }
    Column(modifier.fillMaxWidth().card(14.dp).padding(horizontal = 14.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (n.recap.isNotBlank()) Text(n.recap, style = Type.small.copy(fontSize = 13.sp, lineHeight = 18.sp))
        Text(n.ask, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 14.5.sp, color = Relay.Ink)
        if (n.open && !sent && n.actions.isNotEmpty())
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                n.actions.forEachIndexed { i, a -> Btn(a, primary = i == 0) { sent = true; onReply(a) } }
            }
    }
}

/** A plan limit stopped the turn: Relay can carry on by itself once it resets, if the user says so. */
@Composable
private fun LimitCard(l: ChatItem.Limit, modifier: Modifier, onTap: suspend (ChatItem.Limit) -> Unit) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    val now by produceState(System.currentTimeMillis()) { while (true) { delay(30_000); value = System.currentTimeMillis() } }
    val over = l.resetsAt <= now
    val on = l.state == "scheduled"
    Column(modifier.fillMaxWidth().card(14.dp).padding(horizontal = 14.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Limit reached, ${if (over) "reset" else "resets"} ${clock(l.resetsAt)}", fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 14.5.sp, color = Relay.Ink)
        val line = when (l.state) {
            "scheduled" -> (if (l.again) "The limit still held. " else "") + "Scheduled: Relay carries on at ${clock(l.at)}${if (l.again) ", one last try," else ""} and notifies you. Sending a message cancels it."
            "sent" -> "Relay carried on after the reset"
            else -> null
        }
        if (line != null) Text(line, style = Type.small.copy(fontSize = 13.sp, lineHeight = 18.sp))
        if (on || l.open) Row { Btn(if (on) "Cancel" else if (over) "Continue now" else "Continue then", primary = !on) {
            if (!busy) { busy = true; scope.launch { try { onTap(l) } finally { busy = false } } }
        } }
    }
}

/** A sub-session: status, title, 2-line summary (tap to expand); tap the header to open it. */
@Composable
private fun ChildCard(c: ChatItem.Child, modifier: Modifier, onOpen: () -> Unit) {
    var open by rememberSaveable(c.id) { mutableStateOf(false) }
    Column(modifier.fillMaxWidth().card(14.dp).animateContentSize(Motion.snappy())) {
        Row(Modifier.pressable(onClick = onOpen).fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(26.dp), contentAlignment = Alignment.Center) {
                AnimatedContent(c.status, label = "child", transitionSpec = { (scaleIn(Motion.bouncy(), 0.6f) + fadeIn()) togetherWith (scaleOut(Motion.snappy(), 0.6f) + fadeOut()) }) { st ->
                    when (st) {
                        "running" -> RunningRing(24.dp)
                        "error" -> Box(Modifier.size(22.dp).clip(CircleShape).background(Relay.BadTint), contentAlignment = Alignment.Center) { Glyph(X_MARK, 12.dp, Relay.Bad) }
                        else -> Box(Modifier.size(22.dp).clip(CircleShape).background(Relay.OkTint), contentAlignment = Alignment.Center) { Glyph(CHECK, 13.dp, Relay.Ok) }
                    }
                }
            }
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text("Sub-session", style = Type.small.copy(fontSize = 11.sp))
                Text(c.title, fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.5.sp, color = Relay.Ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Spacer(Modifier.width(8.dp))
            Glyph(CHEVRON, 14.dp, Relay.Muted)
        }
        if (c.summary.isNotEmpty()) Text(c.summary,
            Modifier.fillMaxWidth().drawBehind { drawLine(Relay.Sand, Offset.Zero, Offset(size.width, 0f), 1.dp.toPx()) }
                .pressable { open = !open }.padding(horizontal = 12.dp, vertical = 9.dp),
            style = Type.small.copy(fontSize = 13.sp, lineHeight = 18.sp, color = Relay.Body),
            maxLines = if (open) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
    }
}

/** The auto-delivered child report: the card above already shows it, so collapsed by default. */
@Composable
private fun ReportNote(r: ChatItem.Report, modifier: Modifier) {
    var open by rememberSaveable { mutableStateOf(false) }
    Column(modifier.fillMaxWidth().animateContentSize(Motion.snappy()), horizontalAlignment = Alignment.CenterHorizontally) {
        Text((if (open) "▾ " else "▸ ") + "Report from sub-session ${r.title}", Modifier.clip(CircleShape).pressable { open = !open }.padding(horizontal = 10.dp, vertical = 4.dp),
            style = Type.small, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (open) Text(r.text, Modifier.fillMaxWidth().padding(top = 4.dp).clip(RoundedCornerShape(10.dp)).background(Relay.Paper).padding(horizontal = 12.dp, vertical = 9.dp),
            style = Type.small.copy(fontSize = 13.sp, lineHeight = 18.sp, color = Relay.Body))
    }
}

/** Claude's thinking, one muted line until tapped, as in the desktop app. */
@Composable
private fun Thinking(text: String, modifier: Modifier) {
    var open by rememberSaveable { mutableStateOf(false) }
    Column(modifier.fillMaxWidth().animateContentSize(Motion.snappy())) {
        Row(Modifier.clip(CircleShape).pressable { open = !open }.padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Thinking", style = Type.small)
            Spacer(Modifier.width(4.dp))
            Glyph(CHEVRON, 14.dp, Relay.Muted, Modifier.rotate(if (open) 90f else 0f))
        }
        if (open) Text(text, Modifier.fillMaxWidth().padding(top = 4.dp).clip(RoundedCornerShape(10.dp)).background(Relay.Paper).padding(horizontal = 12.dp, vertical = 9.dp),
            style = Type.small.copy(fontSize = 13.sp, lineHeight = 18.sp, color = Relay.Body))
    }
}

private val BubbleShape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp, bottomEnd = 4.dp, bottomStart = 18.dp)

@Composable
private fun UserBubble(api: RelayApi, text: String, images: List<String>, onOpen: (String) -> Unit, onImage: (String) -> Unit, modifier: Modifier = Modifier, files: List<ChatItem.File> = emptyList(), onRewind: (() -> Unit)? = null,
                       queued: Boolean = false, cancelled: Boolean = false, onCancel: (() -> Unit)? = null, later: Boolean = false) { // later: goes when the computer's turn ends
    val open by rememberUpdatedState(onOpen)
    val mark = app.relay.ui.chat.LocalFindMark.current
    val shown = remember(text, mark) { mentionText(text) { open(it) }.marked(mark) }
    Box(modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
        Column(Modifier.fillMaxWidth(0.82f), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (images.isNotEmpty()) BubbleImages(api, images, onImage)
            files.forEach { f -> app.relay.ui.FileRow(api, f.path, f.name, f.size, Modifier.clip(BubbleShape).background(Relay.Bubble).padding(horizontal = 12.dp, vertical = 10.dp)) }
            if (text.isNotEmpty()) {
                SelectionContainer { Text(shown, Modifier.clip(BubbleShape).background(Relay.Bubble).padding(horizontal = 14.dp, vertical = 10.dp), style = Type.bubble) }
                Row(Modifier.offset(x = 8.dp, y = (-4).dp), verticalAlignment = Alignment.CenterVertically) {
                    if (queued) Text(if (later) "Will send when this turn ends" else "Queued", Modifier.padding(end = 4.dp), style = Type.small)
                    if (onCancel != null) Text("Cancel", Modifier.clip(CircleShape).pressable(onClick = onCancel).padding(horizontal = 8.dp, vertical = 6.dp),
                        style = Type.small.copy(color = Relay.Ink, fontWeight = FontWeight.Medium))
                    if (cancelled) Text("Cancelled", Modifier.padding(end = 4.dp), style = Type.small)
                    if (onRewind != null) Box(Modifier.size(32.dp).clip(CircleShape).pressable(onClick = onRewind).semantics { contentDescription = "Rewind to here" },
                        contentAlignment = Alignment.Center) { app.relay.ui.Glyph(G.UNDO, Relay.Muted, 15.dp) }
                    CopyButton(shown.text)
                }
            }
        }
    }
}

/** Copies the whole message; long-press the text itself to select part of it. */
@Composable
internal fun CopyButton(text: String, modifier: Modifier = Modifier, tint: Color = Relay.Muted, label: String = "Copy message") {
    val clipboard = LocalClipboardManager.current
    val haptic = rememberHaptics()
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }
    Box(
        modifier.size(32.dp).clip(CircleShape).pressable {
            clipboard.setText(AnnotatedString(text)); haptic(HapticFeedbackType.TextHandleMove)
            copied = true; scope.launch { delay(1500); copied = false }
        }.semantics { contentDescription = if (copied) "Copied" else label },
        contentAlignment = Alignment.Center,
    ) { app.relay.ui.Glyph(if (copied) G.CHECK else G.COPY, if (copied) Relay.Live else tint, 15.dp) }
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
    Markdown(text, modifier, if (text.length > tail) Fade(tail, a.value) else null, remember { System.nanoTime().toInt() })
}

@Composable
private fun Working(label: String, modifier: Modifier) {
    val t = rememberInfiniteTransition(label = "work")
    val rot by t.animateFloat(0f, 360f, infiniteRepeatable(tween(2400, easing = LinearEasing)), label = "rot")
    val sc by t.animateFloat(1f, 0.8f, infiniteRepeatable(tween(600, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "sc")
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Spark(18.dp, modifier = Modifier.graphicsLayer { rotationZ = rot; scaleX = sc; scaleY = sc })
        Spacer(Modifier.width(8.dp))
        Text(label, color = Relay.Muted, fontFamily = Inter, fontSize = 13.sp)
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
/** A tool's input as a person reads it: a command as written, other tools field by field, strings with their real newlines. */
internal fun readable(s: String): String {
    val o = runCatching { Json.parseToJsonElement(s) }.getOrNull() as? JsonObject ?: return s
    fun text(v: JsonElement) = (v as? JsonPrimitive)?.takeIf { it.isString }?.content ?: prettyJson.encodeToString(JsonElement.serializer(), v)
    o["command"]?.let { c -> return text(c) + (o["description"]?.let { "\n\n# " + text(it) } ?: "") }
    return o.entries.joinToString("\n") { (k, v) -> "$k: ${text(v)}" }
}
private fun filesLine(files: List<ChangedFile>) = files.map { baseName(it.path) }.let { n -> if (n.size > 3) n.take(3).joinToString(", ") + " +${n.size - 3}" else n.joinToString(", ") }

/** [live]: what a command still running has printed so far. */
@Composable
private fun ToolCard(api: RelayApi, t: ChatItem.Tool, live: String?, task: BgTask?, onTask: (String) -> Unit, onImage: (String) -> Unit, onDiff: (DiffTarget) -> Unit, modifier: Modifier) {
    // A command that changed files reads as the edit it was (relay_tool_changes), else by the look of it.
    val ch = t.changes
    val label = if (ch != null) "Changed ${ch.files.size}${if (ch.truncated) "+" else ""} file${if (ch.files.size == 1) "" else "s"}" else if (t.writes) "Edit" else t.name
    var open by rememberSaveable { mutableStateOf(false) }
    // A background task's tool_result lands at launch; its real state is the task's.
    val status = when {
        task != null -> when (task.status) { "running", "pending", "paused" -> 0; "completed" -> 1; "killed" -> 3; else -> 2 }
        t.result == null -> 0; t.result.error -> 2; else -> 1
    }
    val rot by animateFloatAsState(if (open) 90f else 0f, Motion.snappy(), label = "chev")
    Column(modifier.fillMaxWidth().card(14.dp)) {
        Row(
            Modifier.pressable { if (task != null) onTask(task.id) else open = !open }.fillMaxWidth().heightIn(min = 44.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(26.dp).clip(RoundedCornerShape(8.dp)).background(Relay.Paper), contentAlignment = Alignment.Center) {
                if (task?.isAgent == true) Spark(15.dp) else Glyph(if (t.isEdit) FILE else TERMINAL, 15.dp, Relay.Muted)
            }
            Spacer(Modifier.width(10.dp))
            Text(label, fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Relay.Ink, maxLines = 1)
            Spacer(Modifier.width(8.dp))
            Text(ch?.let { filesLine(it.files) } ?: t.summary, Modifier.weight(1f), style = Type.code.copy(fontSize = 12.sp, color = Relay.Muted), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.width(8.dp))
            StatusPill(status)
            Spacer(Modifier.width(6.dp))
            Glyph(CHEVRON, 14.dp, Relay.Muted, Modifier.graphicsLayer { rotationZ = rot })
        }
        if (task != null) AnimatedContent(taskLine(task), label = "tline", transitionSpec = { fadeIn(Motion.snappy()) togetherWith fadeOut(Motion.snappy()) }) { line ->
            Text(line, Modifier.fillMaxWidth().padding(start = 48.dp, end = 12.dp, bottom = 9.dp).offset(y = (-4).dp),
                style = Type.small.copy(fontSize = 12.sp, color = if (task.running) Relay.Rust else Relay.Muted), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (live != null && !open) Text(live.substringAfterLast('\n'), Modifier.fillMaxWidth().padding(start = 48.dp, end = 12.dp, bottom = 9.dp).offset(y = (-4).dp),
            style = Type.code.copy(fontSize = 11.5.sp, color = Relay.Muted), maxLines = 1, overflow = TextOverflow.Ellipsis)
        // Images the tool returned (screenshots, image reads) stay visible without expanding the card.
        t.result?.images?.takeIf { it.isNotEmpty() }?.let { BubbleImages(api, it, onImage, Modifier.padding(start = 12.dp, end = 12.dp, bottom = 10.dp), Alignment.Start) }
        AnimatedVisibility(
            open,
            enter = expandVertically(Motion.soft()) + fadeIn(Motion.soft()),
            exit = shrinkVertically(Motion.snappy()) + fadeOut(Motion.snappy()),
        ) {
            Column(Modifier.fillMaxWidth().drawBehind { drawLine(Relay.Sand, Offset.Zero, Offset(size.width, 0f), 1.dp.toPx()) }) {
                ch?.let { c -> FileRows(c.files) { f -> onDiff(DiffTarget(c.root, f.path, c.from, c.to)) }; HorizontalDivider(color = Relay.Sand) }
                val input = remember(t.inputJson) { readable(t.inputJson) }
                Text(
                    input, Modifier.fillMaxWidth().heightIn(max = 240.dp).background(Relay.Paper)
                        .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 8.dp),
                    style = Type.code.copy(color = Relay.Body),
                )
                if (live != null) {
                    // Stays at the newest line, unless scrolled up.
                    val scroll = rememberScrollState()
                    var seen by remember { mutableStateOf(0) }
                    LaunchedEffect(scroll.maxValue) { if (scroll.maxValue != Int.MAX_VALUE) { if (scroll.value >= seen - 40) scroll.scrollTo(scroll.maxValue); seen = scroll.maxValue } }
                    Text(
                        live, Modifier.fillMaxWidth().heightIn(max = 380.dp).background(Relay.Code).verticalScroll(scroll).padding(horizontal = 12.dp, vertical = 10.dp),
                        style = Type.code.copy(color = Relay.CodeText),
                    )
                }
                t.result?.let { r ->
                    // ponytail: capped so a 1MB log can't stall layout; add "show all" if anyone misses the tail.
                    Text(
                        r.text.ifEmpty { "(no output)" }.take(20_000),
                        Modifier.fillMaxWidth().heightIn(max = 380.dp).background(Relay.Code)
                            .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 10.dp),
                        style = Type.code.copy(color = Relay.CodeText),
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
            0 -> Triple(Relay.RustTint, Relay.RustText, "running")
            2 -> Triple(Relay.BadTint, Relay.Bad, "error")
            3 -> Triple(Relay.BadTint, Relay.Bad, "stopped")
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
private fun Composer(
    api: RelayApi, sessionId: String, codex: Boolean,
    running: Boolean, suggestion: String?, commands: List<Command>?, onRewindList: (() -> Unit)? = null, mode: String?, onMode: (String) -> Unit, onModes: () -> Unit,
    model: String?, onModels: () -> Unit,
    onSend: suspend (String, List<OutImage>, List<String>) -> Unit, onStop: suspend () -> Unit,
    prefill: MutableState<String?> = mutableStateOf(null),
) {
    val att = rememberAttachments()
    val ctx = LocalContext.current
    // Unsent text survives leaving the chat (and app restarts); one entry per session, cleared when sent or emptied.
    // ponytail: drafts of deleted sessions stay behind (a few bytes each); prune on delete if it ever matters.
    val drafts = remember { ctx.getSharedPreferences("relay.drafts", Context.MODE_PRIVATE) }
    val tf = rememberTextFieldState(drafts.getString(sessionId, null) ?: "")
    LaunchedEffect(sessionId) {
        snapshotFlow { tf.text.toString() }.collect { t ->
            drafts.edit().apply { if (t.isBlank()) remove(sessionId) else putString(sessionId, t) }.apply()
        }
    }
    val text = tf.text.toString()
    fun setText(s: String) = tf.setAll(s)
    var hidden by remember { mutableStateOf(false) }  // dismissed with back until the text changes
    // "/" typed at the start or after a space opens the picker for that word; mid-message only if a command matches
    // (so "/etc" in prose doesn't). Picking replaces just that word, so several skills can go in one message.
    val sq = if (tf.selection.collapsed) slashQuery(text, tf.selection.start) else null
    val slashing = sq != null && (text.trimStart().startsWith("/$sq") || commands.orEmpty().any { it.name.contains(sq, ignoreCase = true) })
    val picking = slashing && !hidden
    val mentions = remember { SnapshotStateMap<String, String>() } // shown "@Title" -> session id
    val mq = if (tf.selection.collapsed && !picking) mentionQuery(text, tf.selection.start) else null
    val mentioning = mq != null && !hidden
    val focus = remember { FocusRequester() }
    LaunchedEffect(prefill.value) { prefill.value?.let { tf.setAll(it); prefill.value = null; focus.requestFocus() } }
    BackHandler(picking || mentioning) { hidden = true }
    var err by remember { mutableStateOf<String?>(null) }
    var focused by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    val empty = text.isBlank() && att.items.isEmpty() && att.files.isEmpty()
    var sending by remember { mutableStateOf(false) } // posting images (text-only sends stay instant)
    val blocked = empty || att.busy || sending
    // Voice input, in-app: words stream into the box; the mic sits in the send slot while the box is empty.
    val dict = rememberDictation({ setText(it) }, { err = it })
    val askMic = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (ok) dict.start(text) else err = "Relay needs microphone access for voice input"
    }
    val mic = (empty && !sending) || dict.listening
    BackHandler(dict.listening) { dict.stop() }
    LaunchedEffect(att.error) { att.error?.let { err = it; att.error = null } }
    val border by animateColorAsState(if (focused) Relay.Clay else Relay.Line, Motion.soft(), label = "border")
    val sendScale by animateFloatAsState(if (blocked && !mic) 0.92f else 1f, Motion.bouncy(), label = "ss")
    val sendAlpha by animateFloatAsState(if (blocked && !mic) 0.45f else 1f, Motion.soft(), label = "sa")
    val field = TextStyle(fontFamily = Inter, fontSize = 15.sp, lineHeight = 21.sp, color = Relay.Ink)

    fun listen() {
        haptic(HapticFeedbackType.LongPress)
        err = null
        when {
            dict.listening -> dict.stop()
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED -> dict.start(text)
            else -> askMic.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    fun send() {
        val t = text.trim()
        if (blocked) return
        val m = mentions.toMap()
        val imgs = att.take()
        val fs = att.files.toList() // stay up while uploading, showing progress
        setText(""); err = null; mentions.clear()
        haptic(HapticFeedbackType.TextHandleMove)
        sending = imgs.isNotEmpty() || fs.isNotEmpty()
        scope.launch {
            try { onSend(encodeMentions(t, m), imgs.map { it.out }, att.upload(api, fs)); att.files.removeAll(fs) } catch (e: CancellationException) { throw e } catch (e: Exception) {
                if (tf.text.isEmpty()) { setText(t); mentions.putAll(m) }
                att.restore(imgs)
                err = e.message ?: "Couldn't send"
            } finally { sending = false }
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
        AttachmentStrip(att, Modifier.padding(start = 4.dp))
        // Suggested next prompt: tap to put it in the box (editable), never sent on its own.
        AnimatedVisibility(suggestion != null && text.isEmpty() && !running && !dict.listening, enter = expandVertically(Motion.snappy()) + fadeIn(), exit = shrinkVertically(Motion.snappy()) + fadeOut()) {
            Text(suggestion.orEmpty(), Modifier.padding(start = 4.dp, end = 4.dp, bottom = 8.dp).clip(RoundedCornerShape(14.dp))
                .border(1.dp, Relay.Line, RoundedCornerShape(14.dp)).pressable { haptic(HapticFeedbackType.TextHandleMove); setText(suggestion.orEmpty()) }
                .padding(horizontal = 12.dp, vertical = 8.dp).semantics { contentDescription = "Suggested prompt" },
                style = Type.small.copy(fontSize = 13.5.sp, color = Relay.Body), maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
        AnimatedVisibility(
            picking,
            enter = expandVertically(Motion.snappy(), expandFrom = Alignment.Bottom) + slideInVertically(Motion.bouncy()) { it / 3 } + fadeIn(Motion.snappy()),
            exit = shrinkVertically(Motion.snappy(), shrinkTowards = Alignment.Bottom) + fadeOut(Motion.snappy()),
        ) {
            SkillPicker(commands, sq.orEmpty()) { c ->
                haptic(HapticFeedbackType.TextHandleMove)
                if (c.name == "rewind" && onRewindList != null) { // a list of the prompts, not a command for Claude
                    val at = tf.selection.start
                    setText((text.take((at - sq.orEmpty().length - 1).coerceAtLeast(0)) + text.drop(at)).trim())
                    onRewindList()
                    return@SkillPicker
                }
                val (t, at) = insertCommand(text, tf.selection.start, c.name)
                tf.edit { replace(0, length, t); selection = TextRange(at) }
                focus.requestFocus()
            }
        }
        AnimatedVisibility(
            mentioning,
            enter = expandVertically(Motion.snappy(), expandFrom = Alignment.Bottom) + slideInVertically(Motion.bouncy()) { it / 3 } + fadeIn(Motion.snappy()),
            exit = shrinkVertically(Motion.snappy(), shrinkTowards = Alignment.Bottom) + fadeOut(Motion.snappy()),
        ) {
            var last by remember { mutableStateOf(mq) }
            if (mq != null) last = mq
            last?.let { (at, q) ->
                MentionPicker(api, sessionId, q) { s ->
                    haptic(HapticFeedbackType.TextHandleMove)
                    val title = mentionTitle(s)
                    mentions[title] = s.id
                    tf.insertMention(at, q, title)
                    focus.requestFocus()
                }
            }
        }
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp)).background(Relay.Surface)
                .border(1.dp, border, RoundedCornerShape(22.dp)).padding(start = 6.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (dict.listening) {
                VoiceBars(dict.level, Relay.Rust, Modifier.padding(start = 10.dp, end = 4.dp).size(width = 72.dp, height = 40.dp))
            } else {
                val slashBg by animateColorAsState(if (picking) Relay.RustTint else Relay.Paper, Motion.soft(), label = "slash")
                Box(
                    Modifier.pressable {
                        haptic(HapticFeedbackType.TextHandleMove)
                        hidden = false
                        // Types "/" at the cursor, so what follows filters the list (tap again to take it back out).
                        val c = tf.selection.start
                        if (sq != null) tf.edit { replace(c - sq.length - 1, c, ""); selection = TextRange(c - sq.length - 1) }
                        else {
                            val ins = if (c == 0 || text[c - 1].isWhitespace()) "/" else " /"
                            tf.edit { replace(c, c, ins); selection = TextRange(c + ins.length) }
                        }
                        focus.requestFocus()
                    }.size(40.dp).clip(CircleShape).background(slashBg).semantics { contentDescription = "Skills and commands" },
                    contentAlignment = Alignment.Center,
                ) { Text("/", style = Type.code.copy(fontSize = 17.sp, fontWeight = FontWeight.Medium, color = if (picking) Relay.Rust else Relay.Muted)) }
                Box(
                    Modifier.pressable { haptic(HapticFeedbackType.TextHandleMove); att.pick() }
                        .size(40.dp).clip(CircleShape).background(Relay.Paper).semantics { contentDescription = "Attach files" },
                    contentAlignment = Alignment.Center,
                ) { app.relay.ui.Glyph(app.relay.ui.G.CLIP, Relay.Muted, 19.dp) }
            }
            BasicTextField(
                state = tf,
                readOnly = dict.listening,
                inputTransformation = remember { mentionInput({ mentions.keys }) { changed -> if (changed) hidden = false; if (err != null) err = null } },
                modifier = Modifier.weight(1f).heightIn(min = 40.dp).focusRequester(focus).onFocusChanged { focused = it.isFocused }.imageReceiver(att),
                textStyle = field,
                lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = 6),
                cursorBrush = SolidColor(Relay.Clay),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                decorator = { inner ->
                    Box(Modifier.padding(vertical = 9.5.dp), contentAlignment = Alignment.CenterStart) {
                        if (text.isEmpty()) Text(if (dict.listening) "Listening…" else if (running) "Queue a follow-up…" else "Reply…", style = field.copy(color = Relay.Muted))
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
                    }.size(40.dp).clip(CircleShape).background(Relay.Ink).semantics { contentDescription = "Stop ${agentName(if (codex) "codex" else null)}" },
                    contentAlignment = Alignment.Center,
                ) { Box(Modifier.size(12.dp).clip(RoundedCornerShape(2.dp)).background(Relay.Ivory)) }
            }
            Box(contentAlignment = Alignment.Center) {
                // Halo that breathes with the voice while listening.
                val halo by animateFloatAsState(if (dict.listening) 1.15f + dict.level * 0.45f else 0.8f, Motion.bouncy(), label = "halo")
                val haloAlpha by animateFloatAsState(if (dict.listening) 0.22f else 0f, Motion.soft(), label = "haloA")
                Box(Modifier.size(40.dp).graphicsLayer { scaleX = halo; scaleY = halo; alpha = haloAlpha }.clip(CircleShape).background(Relay.Rust))
                Box(
                    Modifier.pressable(enabled = mic || !blocked) { if (mic) listen() else send() }
                        .graphicsLayer { scaleX = sendScale; scaleY = sendScale; alpha = sendAlpha }
                        .size(40.dp).clip(CircleShape).background(Relay.Rust)
                        .semantics { contentDescription = when { dict.listening -> "Stop dictating"; mic -> "Voice input"; else -> "Send" } },
                    contentAlignment = Alignment.Center,
                ) {
                    Crossfade(if (dict.listening) 2 else if (mic) 1 else 0, animationSpec = Motion.soft(), label = "mic") { m ->
                        when (m) {
                            2 -> Box(Modifier.size(12.dp).clip(RoundedCornerShape(3.dp)).background(Color.White))
                            1 -> app.relay.ui.Glyph(app.relay.ui.G.MIC, Color.White, 20.dp, stroke = 2f)
                            else -> Glyph(UP, 18.dp, Color.White)
                        }
                    }
                }
            }
        }
        if (mode != null) ModeStrip(mode, model, onMode, onModes, onModels)
    }
}

/** Under the composer: model and permission mode (tap either for the list) and a one-tap bypass switch. */
@Composable
private fun ModeStrip(mode: String, model: String?, onMode: (String) -> Unit, onModes: () -> Unit, onModels: () -> Unit) {
    val bypass = mode == "bypassPermissions"
    var lastSafe by rememberSaveable { mutableStateOf("acceptEdits") }
    LaunchedEffect(mode) { if (!bypass) lastSafe = mode }
    val haptic = rememberHaptics()
    Row(Modifier.fillMaxWidth().padding(start = 10.dp, end = 4.dp, top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) { // what the switch leaves: a long model name gives way
            Row(
                Modifier.clip(RoundedCornerShape(10.dp)).pressable(onClick = onModes).padding(horizontal = 6.dp, vertical = 6.dp)
                    .semantics { contentDescription = "Permission mode" },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(modeLabel(mode), style = Type.small.copy(color = if (bypass) Relay.Bad else Relay.Muted, fontWeight = FontWeight.Medium), maxLines = 1)
                Spacer(Modifier.width(4.dp))
                Glyph(listOf(floatArrayOf(7f, 10f, 12f, 15f, 17f, 10f)), 14.dp, if (bypass) Relay.Bad else Relay.Muted)
            }
            if (model != null) Row(
                Modifier.clip(RoundedCornerShape(10.dp)).pressable(onClick = onModels).padding(horizontal = 6.dp, vertical = 6.dp)
                    .semantics { contentDescription = "Model" },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(model, Modifier.weight(1f, fill = false), style = Type.small.copy(color = Relay.Muted, fontWeight = FontWeight.Medium), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.width(4.dp))
                Glyph(listOf(floatArrayOf(7f, 10f, 12f, 15f, 17f, 10f)), 14.dp, Relay.Muted)
            }
        }
        val toggle = { on: Boolean -> haptic(HapticFeedbackType.LongPress); onMode(if (on) "bypassPermissions" else lastSafe) }
        Row(
            Modifier.clip(RoundedCornerShape(10.dp)).toggleable(bypass, role = Role.Switch, onValueChange = toggle).padding(start = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Bypass", Modifier.semantics { contentDescription = "Bypass permissions" }, maxLines = 1, style = Type.small.copy(color = if (bypass) Relay.Bad else Relay.Muted))
            Spacer(Modifier.width(8.dp))
            Switch(
                checked = bypass,
                onCheckedChange = null,
                modifier = Modifier.scale(0.8f),
                colors = SwitchDefaults.colors(
                    checkedTrackColor = Relay.Bad, checkedThumbColor = Color.White,
                    uncheckedTrackColor = Relay.Sand, uncheckedThumbColor = Relay.Muted, uncheckedBorderColor = Relay.Line,
                ),
            )
        }
    }
}

/** Commands for this cwd, filtered by [query] (name prefix, then name, then description); skills before built-ins. */
@Composable
private fun SkillPicker(commands: List<Command>?, query: String, onPick: (Command) -> Unit) {
    val q = query.lowercase()
    val ranked = remember(commands, q) {
        commands.orEmpty().mapNotNull { c ->
            val n = c.name.lowercase()
            when { n.startsWith(q) -> 0; q in n -> 1; q in c.description.lowercase() -> 2; else -> null }?.let { c to it }
        }.sortedBy { it.second }.map { it.first } // stable: keeps server order within a rank
    }
    val skills = ranked.filter { !it.builtin }
    val builtins = ranked.filter { it.builtin }
    LazyColumn(Modifier.padding(bottom = 8.dp).fillMaxWidth().heightIn(max = 300.dp).card(16.dp), contentPadding = PaddingValues(vertical = 6.dp)) {
        when {
            commands == null -> items(3) {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Skeleton(Modifier.fillMaxWidth(0.35f).height(14.dp)); Skeleton(Modifier.fillMaxWidth(0.8f).height(12.dp))
                }
            }
            ranked.isEmpty() -> item { Text("No matching commands", Modifier.padding(horizontal = 14.dp, vertical = 12.dp), style = Type.small) }
            else -> {
                if (skills.isNotEmpty()) item { SectionLabel("Skills", Modifier.padding(start = 14.dp, top = 6.dp, bottom = 2.dp)) }
                items(skills) { CommandRow(it, onPick) }
                if (builtins.isNotEmpty()) item { SectionLabel("Built-in", Modifier.padding(start = 14.dp, top = 10.dp, bottom = 2.dp)) }
                items(builtins) { CommandRow(it, onPick) }
            }
        }
    }
}

@Composable
private fun CommandRow(c: Command, onPick: (Command) -> Unit) {
    Column(Modifier.fillMaxWidth().pressable { onPick(c) }.heightIn(min = 44.dp).padding(horizontal = 14.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            // The name always shows in full; a long argument hint is what gets cut.
            Text("/${c.name}", style = Type.code.copy(fontSize = 13.sp, fontWeight = FontWeight.Medium, color = Relay.Ink))
            if (c.argumentHint.isNotEmpty()) {
                Spacer(Modifier.width(8.dp))
                Text(c.argumentHint, style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            }
        }
        if (c.description.isNotEmpty()) Text(c.description, style = Type.small, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

// ---------------------------------------------------------------- icons (24-unit polylines)

private val BACK = listOf(floatArrayOf(15f, 5f, 8f, 12f, 15f, 19f))
private val CHEVRON = listOf(floatArrayOf(9f, 6f, 15f, 12f, 9f, 18f))
private val UP = listOf(floatArrayOf(12f, 19f, 12f, 5f), floatArrayOf(6f, 11f, 12f, 5f, 18f, 11f))
private val DOWN = listOf(floatArrayOf(12f, 5f, 12f, 19f), floatArrayOf(6f, 13f, 12f, 19f, 18f, 13f))
private val TERMINAL = listOf(floatArrayOf(5f, 8f, 9f, 12f, 5f, 16f), floatArrayOf(12f, 16f, 19f, 16f))
private val CHECK = listOf(floatArrayOf(5f, 12.5f, 10f, 17f, 19f, 7f))
private val X_MARK = listOf(floatArrayOf(6f, 6f, 18f, 18f), floatArrayOf(18f, 6f, 6f, 18f))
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

/** /rewind: the prompts still in the chat, newest first, so an old one doesn't take scrolling back to. Picking one opens
 *  [RewindSheet]. The opening prompt can't be rewound to (nothing before it). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PromptsSheet(api: RelayApi, sessionId: String, onDismiss: () -> Unit, onPick: (PromptRef) -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val prompts by produceState<List<PromptRef>?>(null, sessionId) { value = runCatching { api.prompts(sessionId) }.getOrDefault(emptyList()) }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Text("Rewind to…", style = Type.sheetTitle, color = Relay.Ink, modifier = Modifier.padding(start = 20.dp, end = 20.dp, bottom = 14.dp))
        val list = prompts
        when {
            list == null -> Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                repeat(3) { Skeleton(Modifier.fillMaxWidth().height(36.dp)) }
            }
            list.isEmpty() -> Text("No prompts to go back to", style = Type.small, modifier = Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp))
            else -> LazyColumn(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp).fillMaxWidth().heightIn(max = 480.dp).card()) {
                itemsIndexed(list, key = { _, p -> p.seq }) { i, p ->
                    if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                    Column(Modifier.fillMaxWidth().heightIn(min = 52.dp).pressable(enabled = !p.first) { onPick(p) }
                        .padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(p.text.ifBlank { "(image)" }, style = Type.rowTitle, color = if (p.first) Relay.Muted else Relay.Ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        if (p.first) Text("The first prompt: start a new session instead", style = Type.small)
                    }
                }
            }
        }
    }
}

/** Back to just before a prompt, as /rewind does on the computer: the conversation, or the conversation and the files
 *  Claude edited since. The prompt's text comes back in the composer. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RewindSheet(text: String, running: Boolean, codex: Boolean, onDismiss: () -> Unit, onRewind: suspend (Boolean) -> Boolean) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Rewind to here", style = Type.sheetTitle, color = Relay.Ink)
            Text(text, style = Type.small, maxLines = 3, overflow = TextOverflow.Ellipsis)
            val who = agentName(if (codex) "codex" else null)
            if (running) Text("$who is working. Stop it first, then rewind.", style = Type.body)
            else Column(Modifier.fillMaxWidth().card()) {
                // Codex keeps no copies of the files it edits: the conversation only.
                listOf(false to ("Rewind conversation" to "$who forgets this prompt and everything after it. Files stay as they are."),
                    true to ("Rewind conversation and code" to "Also puts back the files Claude edited since (not changes made by commands).")).filter { !codex || !it.first }.forEachIndexed { i, (code, t) ->
                    if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                    Column(Modifier.fillMaxWidth().heightIn(min = 56.dp).pressable(enabled = !busy) {
                        busy = true
                        scope.launch { if (onRewind(code)) scope.hideThen(sheet, onDismiss) else busy = false }
                    }.padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(t.first, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold), color = if (busy) Relay.Muted else Relay.Ink)
                        Text(t.second, style = Type.small)
                    }
                }
            }
        }
    }
}
