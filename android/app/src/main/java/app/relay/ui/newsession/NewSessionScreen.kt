package app.relay.ui.newsession

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import app.relay.ui.chat.VoiceBars
import app.relay.ui.chat.rememberDictation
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
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.runtime.snapshots.SnapshotStateMap
import app.relay.data.encodeMentions
import app.relay.data.mentionQuery
import app.relay.ui.chat.MentionPicker
import app.relay.ui.chat.insertMention
import app.relay.ui.chat.imageReceiver
import app.relay.ui.chat.mentionInput
import app.relay.ui.chat.setAll
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import app.relay.ui.chat.mentionTitle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.relay.data.Dir
import app.relay.data.Command
import app.relay.data.WINDOWS
import app.relay.data.AGENTS
import app.relay.data.effortLabel
import app.relay.data.effortOptions
import app.relay.data.modelLabel
import app.relay.data.modelOptions
import app.relay.data.speedLabel
import app.relay.data.speedOptions
import app.relay.data.windowLabel
import app.relay.data.withCommand
import app.relay.ui.G
import app.relay.ui.Glyph
import app.relay.ui.OptionSheet
import app.relay.ui.PickerRow
import app.relay.ui.Radio
import app.relay.ui.hideThen
import app.relay.ui.rememberModelsState
import app.relay.ui.stagger
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import app.relay.data.agentName
import app.relay.data.modesOf
import app.relay.data.Option
import app.relay.data.RelayApi
import app.relay.data.Machines
import androidx.compose.runtime.collectAsState
import app.relay.data.baseName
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

private enum class SheetKind { Machine, Agent, Model, Effort, Speed, Window, Mode, Folder }

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NewSessionScreen(preMachine: String?, preFolder: String?, onClose: () -> Unit, onStarted: (machineId: String, sessionId: String) -> Unit) {
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    val machines by Machines.list.collectAsState()
    // No machines (e.g. last one removed): nothing to start a session on.
    if (machines.isEmpty()) { LaunchedEffect(Unit) { onClose() }; return }
    var machineId by rememberSaveable { mutableStateOf(machines.find { it.id == preMachine }?.id ?: machines.first().id) }
    val machine = Machines[machineId]
    val api = machine.api

    var home by remember { mutableStateOf<String?>(null) }
    val recent = remember { mutableStateListOf<String>() }
    var loading by remember { mutableStateOf(true) }
    var picked by rememberSaveable { mutableStateOf(preFolder) }   // explicit choice (row tap or browser)
    var browsed by rememberSaveable { mutableStateOf(preFolder) }  // folder chosen in the browser, shown first
    var lastMachine by rememberSaveable { mutableStateOf(machineId) }
    LaunchedEffect(api) {
        // Folders belong to a machine: switching drops the old choice.
        if (lastMachine != machine.id) { lastMachine = machine.id; picked = null; browsed = null }
        loading = true; home = null; recent.clear()
        val h = launch { home = attempt { api.home() } }
        attempt { api.recentFolders() }?.let { recent.addAll(it) }
        h.join()
        loading = false
    }

    // Starts from the last session's agent, model, effort, speed and mode. Never Bypass: that's picked each time.
    val ctx = LocalContext.current
    val last = remember { ctx.getSharedPreferences("relay.new", Context.MODE_PRIVATE) }
    var agent by rememberSaveable { mutableStateOf(last.getString("agent", null)?.takeIf { a -> AGENTS.any { it.key == a } } ?: "claude") }
    val claude = agent == "claude"
    var wantModel by rememberSaveable { mutableStateOf(last.getString("model", null)) }   // null = the agent's default
    var mode by rememberSaveable { mutableStateOf(last.getString("mode", null)?.takeIf { m -> m != "bypassPermissions" && modesOf(agent).any { it.key == m } } ?: "acceptEdits") }
    var wantEffort by rememberSaveable { mutableStateOf(last.getString("effort", null)) } // null = model default
    var wantSpeed by rememberSaveable { mutableStateOf(last.getString("speed", null)) }   // null = standard
    var window by rememberSaveable { mutableStateOf<String?>(null) }   // null = CLI default (auto)
    val (models, modelsError) = rememberModelsState(api, agent)
    // Not in the list (nothing picked, a remembered one that's gone, the list still loading): the agent's default.
    val model = wantModel?.takeIf { w -> models.any { it.value == w } } ?: if (claude) "opus" else (models.firstOrNull { it.isDefault } ?: models.firstOrNull())?.value.orEmpty()
    val pf = rememberTextFieldState()
    val prompt = pf.text.toString()
    val mentions = remember { SnapshotStateMap<String, String>() } // shown "@Title" -> session id
    val mq = if (pf.selection.collapsed) mentionQuery(prompt, pf.selection.start) else null
    var sheet by remember { mutableStateOf<SheetKind?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val folder = picked ?: recent.firstOrNull() ?: home
    val folders = (listOfNotNull(browsed) + recent + listOfNotNull(home)).distinct()
    val att = app.relay.ui.chat.rememberAttachments()
    // Voice input, as in the chat: words stream into the box.
    val dict = rememberDictation({ pf.setAll(it) }, { error = it })
    val askMic = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (ok) dict.start(prompt) else error = "Relay needs microphone access for voice input"
    }
    fun listen() {
        haptic(HapticFeedbackType.LongPress); error = null
        if (dict.listening) dict.stop()
        else if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) dict.start(prompt)
        else askMic.launch(Manifest.permission.RECORD_AUDIO)
    }
    BackHandler(dict.listening) { dict.stop() }
    LaunchedEffect(att.error) { att.error?.let { error = it; att.error = null } }
    val canStart = folder != null && models.any { it.value == model } && (prompt.isNotBlank() || att.items.isNotEmpty() || att.files.isNotEmpty()) && !att.busy && !busy
    val modelInfo = models.find { it.value == model }
    val effort = wantEffort?.takeIf { it in modelInfo?.efforts.orEmpty() }
    val tier = modelInfo?.tiers?.find { it.id == wantSpeed }
    val speed = tier?.id

    var skills by remember { mutableStateOf<List<Command>?>(null) }
    var allSkills by remember { mutableStateOf(false) }
    LaunchedEffect(folder, api, agent) { skills = null; skills = folder?.let { f -> attempt { api.commands(f, agent) } }?.filter { !it.builtin } }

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

            if (machines.size > 1) Section("Machine") {
                Column(Modifier.fillMaxWidth().card()) { PickerRow("Machine", machine.name, machine.url.substringAfter("://")) { sheet = SheetKind.Machine } }
            }

            Section("Project folder") {
                Column(Modifier.fillMaxWidth().card().animateContentSize(Motion.snappy())) {
                    if (loading) { FolderSkeleton(); FolderSkeleton() }
                    else folders.forEachIndexed { i, f ->
                        key(f) {
                            if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                            FolderRow(
                                name = if (f == home) "Home folder" else baseName(f),
                                path = tilde(f, home), selected = f == folder, index = i,
                            ) { haptic(HapticFeedbackType.TextHandleMove); picked = f }
                        }
                    }
                    HorizontalDivider(color = Relay.LineSoft)
                    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).pressable { sheet = SheetKind.Folder }.padding(horizontal = 14.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Glyph(G.PLUS, Relay.Rust, 18.dp)
                        Text("Browse folders on ${machine.name}", style = Type.rowTitle, color = Relay.Rust)
                    }
                }
            }

            Section("Setup") {
                Column(Modifier.fillMaxWidth().card()) {
                    val p = modesOf(agent).first { it.key == mode }
                    PickerRow("Agent", AGENTS.first { it.key == agent }.label, null) { sheet = SheetKind.Agent }
                    HorizontalDivider(color = Relay.LineSoft)
                    PickerRow("Model", modelInfo?.displayName ?: if (claude) modelLabel(model) else if (modelsError != null) "Unavailable" else "Loading…",
                        if (modelInfo == null && !claude) modelsError else null) { sheet = SheetKind.Model }
                    HorizontalDivider(color = Relay.LineSoft)
                    PickerRow("Effort", effortLabel(effort), null) { sheet = SheetKind.Effort }
                    HorizontalDivider(color = Relay.LineSoft)
                    if (!modelInfo?.tiers.isNullOrEmpty()) {
                        PickerRow("Speed", speedLabel(speed), tier?.description) { sheet = SheetKind.Speed }
                        HorizontalDivider(color = Relay.LineSoft)
                    }
                    if (claude) {
                        PickerRow("Context", windowLabel(window), "Auto-compact at") { sheet = SheetKind.Window }
                        HorizontalDivider(color = Relay.LineSoft)
                    }
                    PickerRow("Permissions", p.label, p.desc) { sheet = SheetKind.Mode }
                }
            }

            val sk = skills
            AnimatedVisibility(!sk.isNullOrEmpty(), enter = fadeIn(Motion.snappy()) + expandVertically(Motion.snappy()),
                exit = fadeOut(Motion.snappy()) + shrinkVertically(Motion.snappy())) {
                Section("Skills") {
                    val shown = if (allSkills) sk.orEmpty() else sk.orEmpty().take(8)
                    FlowRow(Modifier.fillMaxWidth().animateContentSize(Motion.snappy()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        shown.forEach { c ->
                            Chip("/${c.name}") { haptic(HapticFeedbackType.TextHandleMove); pf.setAll(withCommand(prompt, c.name)) }
                        }
                        if (!allSkills && sk.orEmpty().size > 8) Chip("More", mono = false) { allSkills = true }
                    }
                }
            }

            Section("First message") {
                var focused by remember { mutableStateOf(false) }
                Column {
                app.relay.ui.chat.AttachmentStrip(att)
                val border by animateColorAsState(if (focused) Relay.Clay else Relay.Line, Motion.snappy(), label = "border")
                val shape = RoundedCornerShape(16.dp)
                BasicTextField(
                    state = pf, readOnly = dict.listening,
                    inputTransformation = remember { mentionInput({ mentions.keys }) { error = null } },
                    textStyle = Type.body.copy(fontSize = 15.sp, lineHeight = 21.75.sp),
                    cursorBrush = SolidColor(Relay.Clay), lineLimits = TextFieldLineLimits.MultiLine(minHeightInLines = 4),
                    modifier = Modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused }.imageReceiver(att)
                        .clip(shape).background(Relay.Surface).border(if (focused) 1.5.dp else 1.dp, border, shape)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    decorator = { inner ->
                        Box {
                            if (prompt.isEmpty()) Text("What should ${agentName(agent)} work on?", style = Type.body.copy(fontSize = 15.sp, color = Relay.Muted.copy(alpha = 0.7f)))
                            inner()
                        }
                    },
                )
                Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    FieldAction(G.CLIP, "Add files") { haptic(HapticFeedbackType.TextHandleMove); att.pick() }
                    FieldAction(if (dict.listening) G.X else G.MIC, if (dict.listening) "Stop dictating" else "Dictate", ::listen)
                    if (dict.listening) VoiceBars(dict.level, Relay.Rust, Modifier.size(width = 72.dp, height = 24.dp))
                }
                }
            }
        }

        // Bottom bar: imePadding above consumes IME insets, so nav bar padding collapses while typing.
        Column(Modifier.fillMaxWidth().background(Relay.Ivory).navigationBarsPadding().padding(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 16.dp)) {
            AnimatedVisibility(mq != null, enter = fadeIn(Motion.snappy()) + expandVertically(Motion.snappy(), expandFrom = Alignment.Bottom),
                exit = fadeOut(Motion.snappy()) + shrinkVertically(Motion.snappy(), shrinkTowards = Alignment.Bottom)) {
                var last by remember { mutableStateOf(mq) }
                if (mq != null) last = mq
                last?.let { (at, q) ->
                    MentionPicker(api, null, q) { s ->
                        haptic(HapticFeedbackType.TextHandleMove)
                        val title = mentionTitle(s)
                        mentions[title] = s.id
                        pf.insertMention(at, q, title)
                    }
                }
            }
            // Next to the button: at the end of the form it was off screen, and Start seemed dead. Keep the last message around so the exit animation doesn't show an empty line.
            var shownError by remember { mutableStateOf("") }
            if (error != null) shownError = error!!
            AnimatedVisibility(error != null,
                enter = fadeIn(Motion.snappy()) + slideInVertically(Motion.bouncy()) { -it / 2 } + expandVertically(Motion.snappy()),
                exit = fadeOut(Motion.snappy()) + shrinkVertically(Motion.snappy())) {
                Text(shownError, Modifier.padding(bottom = 10.dp), maxLines = 4, overflow = TextOverflow.Ellipsis, style = Type.small.copy(fontSize = 13.sp, color = Relay.Bad))
            }
            StartButton(machine.name, enabled = canStart, busy = busy) {
                val cwd = folder ?: return@StartButton
                dict.stop()
                haptic(HapticFeedbackType.LongPress)
                busy = true; error = null
                scope.launch {
                    try {
                        val id = api.create(cwd, model, mode, encodeMentions(prompt.trim(), mentions), effort, window.takeIf { claude }, att.items.map { it.out }, agent, att.upload(api, att.files.toList()), speed).id
                        last.edit().putString("agent", agent).putString("model", wantModel).putString("effort", effort).putString("speed", speed)
                            .apply { if (mode != "bypassPermissions") putString("mode", mode) }.apply()
                        onStarted(machine.id, id)
                    } catch (e: CancellationException) { throw e } catch (e: Exception) {
                        error = e.message ?: "Couldn't start the session."
                        busy = false
                    }
                }
            }
        }
    }

    when (sheet) {
        SheetKind.Machine -> OptionSheet("Machine", machines.map { Option(it.id, it.name, it.url.substringAfter("://")) }, machine.id, onDismiss = { sheet = null }) { machineId = it }
        SheetKind.Agent -> OptionSheet("Agent", AGENTS, agent, onDismiss = { sheet = null }) { if (it != agent) { agent = it; wantModel = null; wantEffort = null; wantSpeed = null } }
        SheetKind.Model -> OptionSheet("Model", modelOptions(models), model, onDismiss = { sheet = null }) { wantModel = it }
        SheetKind.Effort -> OptionSheet("Effort", effortOptions(modelInfo), effort.orEmpty(), onDismiss = { sheet = null }) { wantEffort = it.ifEmpty { null } }
        SheetKind.Speed -> OptionSheet("Speed", speedOptions(modelInfo), speed.orEmpty(), onDismiss = { sheet = null }) { wantSpeed = it.ifEmpty { null } }
        SheetKind.Window -> OptionSheet("Auto-compact at", WINDOWS, window ?: "auto", onDismiss = { sheet = null }) { window = it }
        SheetKind.Mode -> OptionSheet("Permissions", modesOf(agent), mode, onDismiss = { sheet = null }) { mode = it }
        SheetKind.Folder -> FolderSheet(api, start = folder, home = home, onDismiss = { sheet = null }) { browsed = it; picked = it }
        null -> {}
    }
}

@Composable
private fun FieldAction(glyph: String, label: String, onClick: () -> Unit) {
    Row(Modifier.clip(CircleShape).pressable(onClick = onClick).padding(horizontal = 6.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Glyph(glyph, Relay.Rust, 18.dp)
        Spacer(Modifier.width(8.dp))
        Text(label, style = Type.small.copy(fontWeight = FontWeight.Medium, color = Relay.Rust))
    }
}

/** Rounded mono pill; skill chips in the new-session screen. */
@Composable
private fun Chip(text: String, mono: Boolean = true, onClick: () -> Unit) {
    Text(text, Modifier.clip(CircleShape).background(Relay.Surface).border(1.dp, Relay.Line, CircleShape).pressable(onClick = onClick)
        .padding(horizontal = 12.dp, vertical = 7.dp),
        style = if (mono) Type.code.copy(fontSize = 12.5.sp, color = Relay.Ink) else Type.small.copy(fontWeight = FontWeight.Medium, color = Relay.Rust),
        maxLines = 1, overflow = TextOverflow.Ellipsis)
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

/** Rust button like [PrimaryButton] but with a crossfading label (idle ↔ "Starting…"). */
@Composable
private fun StartButton(machineName: String, enabled: Boolean, busy: Boolean, onClick: () -> Unit) {
    val bg by animateColorAsState(if (enabled || busy) Relay.Rust else Relay.Rust.copy(alpha = 0.45f), label = "bg")
    Box(Modifier.fillMaxWidth().height(52.dp).clip(RoundedCornerShape(16.dp)).background(bg).pressable(enabled, onClick = onClick),
        contentAlignment = Alignment.Center) {
        AnimatedContent(busy, label = "start", transitionSpec = {
            (slideInVertically(Motion.snappy()) { it } + fadeIn(Motion.snappy())) togetherWith
                (slideOutVertically(Motion.snappy()) { -it } + fadeOut(Motion.snappy()))
        }) { b ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(if (b) "Starting…" else "Start on $machineName", color = Color.White, fontFamily = Inter, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                if (!b) Glyph(G.ARROW, Color.White, 18.dp, stroke = 2f)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun FolderSheet(api: RelayApi, start: String?, home: String?, onDismiss: () -> Unit, onPick: (String) -> Unit) {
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
        try { dir = api.fs(path, files = true) } catch (e: CancellationException) { throw e } catch (e: Exception) { failed = true }
        refreshing = false
    }
    fun go(p: String, fwd: Boolean) { haptic(HapticFeedbackType.TextHandleMove); forward = fwd; dir = null; failed = false; path = p }

    var roots by remember { mutableStateOf(emptyList<String>()) } // kept while the next folder loads
    LaunchedEffect(dir) { dir?.let { roots = it.roots } }

    // On a failed open we still let the user climb out.
    val up = dir?.parent ?: path?.takeIf { failed && it != home }?.substringBeforeLast('/')?.ifEmpty { "/" }

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(0.88f)) {
            Text("Choose folder", style = Type.sheetTitle, color = Relay.Ink, modifier = Modifier.padding(start = 20.dp, end = 20.dp, bottom = 12.dp))

            Row(Modifier.padding(start = 20.dp, end = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                val upAlpha by animateFloatAsState(if (up != null) 1f else 0.4f, Motion.snappy(), label = "up")
                Row(Modifier.height(44.dp).graphicsLayer { alpha = upAlpha }.clip(RoundedCornerShape(12.dp)).background(Relay.Surface)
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
                        colors = CheckboxDefaults.colors(checkedColor = Relay.Rust, uncheckedColor = Relay.Faint))
                    Text("Hidden", style = Type.body.copy(fontSize = 13.sp, color = Relay.Body), modifier = Modifier.padding(end = 8.dp))
                }
            }

            // Windows: jump between home and drives.
            if (roots.size > 1) {
                val at = (dir?.path ?: path ?: home).orEmpty()
                val on = roots.filter { at.startsWith(it, ignoreCase = true) }.maxByOrNull { it.length }
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    roots.forEach { r ->
                        val sel = r == on
                        val bg by animateColorAsState(if (sel) Relay.Ink else Relay.Surface, Motion.soft(), label = "root")
                        Box(Modifier.height(34.dp).clip(RoundedCornerShape(10.dp)).background(bg).border(1.dp, if (sel) Relay.Ink else Relay.Line, RoundedCornerShape(10.dp))
                            .pressable { if (!sel || dir?.path != r) go(r, fwd = roots.indexOf(r) > roots.indexOf(on)) }.padding(horizontal = 14.dp),
                            contentAlignment = Alignment.Center) {
                            Text(if (r == home) "Home" else r.trimEnd('\\', '/').ifEmpty { r }, style = Type.body.copy(fontSize = 13.5.sp, fontWeight = FontWeight.Medium,
                                color = if (sel) Relay.Ivory else Relay.Body))
                        }
                    }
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
                    val files = v.dir?.files?.filter { hidden || !it.name.startsWith(".") }.orEmpty()
                    // LazyColumn wraps its content height up to the box, so the card hugs short lists.
                    LazyColumn(Modifier.padding(horizontal = 20.dp).fillMaxWidth().card()) {
                        when {
                            v.failed -> item { Text("Can't open that folder.", style = Type.small.copy(fontSize = 13.sp, color = Relay.Bad), modifier = Modifier.padding(16.dp)) }
                            v.dir == null -> items(6) { FolderSkeleton() }
                            dirs.isEmpty() && files.isEmpty() -> item { Text("Empty folder.", style = Type.small.copy(fontSize = 13.sp), modifier = Modifier.padding(16.dp)) }
                            else -> itemsIndexed(dirs, key = { _, d -> d }) { i, d ->
                                if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                                Row(Modifier.fillMaxWidth().heightIn(min = 50.dp).stagger(i)
                                    .pressable { go(v.dir.path.trimEnd('/', '\\') + "/" + d, fwd = true) }.padding(horizontal = 14.dp),
                                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    Glyph(G.FOLDER)
                                    Text(d, style = Type.body.copy(fontSize = 14.5.sp), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                    Glyph(G.CHEVRON, size = 16.dp)
                                }
                            }
                        }
                        // Files below the folders: tap to download to the phone.
                        if (!v.failed && v.dir != null) itemsIndexed(files, key = { _, f -> "file:" + f.name }) { i, f ->
                            if (i > 0 || dirs.isNotEmpty()) HorizontalDivider(color = Relay.LineSoft)
                            app.relay.ui.FileRow(api, v.dir.path.trimEnd('/', '\\') + "/" + f.name, f.name, f.size,
                                Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 14.dp, vertical = 8.dp), hint = "Tap to download")
                        }
                    }
                }
            }

            val current = dir
            val label = when {
                current == null -> "Use folder"
                current.path == home -> "Use home folder"
                else -> "Use " + baseName(current.path)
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

