package app.relay.ui.chat

import androidx.activity.compose.BackHandler
import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.relay.data.BgTask
import app.relay.data.RelayApi
import app.relay.data.RelayException
import app.relay.data.TaskEntry
import app.relay.data.TaskOutput
import app.relay.data.WfAgent
import app.relay.data.Workflow
import app.relay.data.agentsLabel
import app.relay.data.chipLabel
import app.relay.data.sortTasks
import app.relay.data.taskMeta
import app.relay.ui.G
import app.relay.ui.Glyph
import app.relay.ui.Skeleton
import app.relay.ui.Spark
import app.relay.ui.card
import app.relay.ui.codeBox
import app.relay.ui.pressable
import app.relay.ui.rememberHaptics
import app.relay.ui.theme.Inter
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val TERMINAL_D = "M5 8L9 12L5 16M12 16H19"
private const val BACK_D = "M15 5L8 12L15 19"

/** Header chip: pulsing dot + "2 agents running" / "1 agent · 3 commands running", else "N tasks". */
@Composable
fun BackgroundChip(tasks: List<BgTask>, onClick: () -> Unit) {
    val running = tasks.count { it.running }
    Row(
        Modifier.pressable(onClick = onClick).height(30.dp).clip(CircleShape)
            .background(if (running > 0) Relay.RustTint else Relay.Sand).padding(horizontal = 10.dp)
            .semantics { contentDescription = "Background tasks" },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (running > 0) { PulseDot(); Spacer(Modifier.width(6.dp)) }
        AnimatedContent(chipLabel(tasks), label = "chip") { t ->
            Text(t, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 12.sp, color = if (running > 0) Relay.RustText else Relay.Muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** Above the composer while subagents run: "● Explore: Speed up loading" or "● 2 agents running". */
@Composable
fun AgentsPill(agents: List<BgTask>, onClick: () -> Unit) {
    Row(
        Modifier.padding(bottom = 6.dp).pressable(onClick = onClick).height(34.dp).clip(CircleShape).background(Relay.RustTint)
            .padding(start = 6.dp, end = 14.dp).semantics { contentDescription = "Running agents" },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PulseDot()
        Spacer(Modifier.width(4.dp))
        Text(agentsLabel(agents), Modifier.widthIn(max = 300.dp), fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 13.sp, color = Relay.RustText,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun PulseDot(size: Dp = 7.dp) {
    val t = rememberInfiniteTransition(label = "pulse")
    val p by t.animateFloat(0f, 1f, infiniteRepeatable(tween(1100, easing = LinearOutSlowInEasing)), label = "p")
    Box(Modifier.size(size * 2), contentAlignment = Alignment.Center) {
        Box(Modifier.size(size).graphicsLayer { scaleX = 1f + 1.2f * p; scaleY = 1f + 1.2f * p; alpha = 0.5f * (1f - p) }.background(Relay.Clay, CircleShape))
        Box(Modifier.size(size).background(Relay.Clay, CircleShape))
    }
}

/** Tasks list, running first; tapping one pushes its detail inside the sheet. [initial] opens straight to a task. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TasksSheet(api: RelayApi, sessionId: String, tasks: List<BgTask>, initial: String?, onDismiss: () -> Unit, onStop: suspend (String) -> Unit, onMessage: suspend (BgTask, String) -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var open by remember { mutableStateOf(initial) }
    var err by remember { mutableStateOf<String?>(null) }
    val haptic = rememberHaptics()
    val scope = rememberCoroutineScope()
    val stop: (String) -> Unit = { id ->
        haptic(HapticFeedbackType.LongPress)
        err = null
        scope.launch {
            try { onStop(id) } catch (e: CancellationException) { throw e } catch (e: Exception) {
                err = if ((e as? RelayException)?.code == 409) "The session isn't running, so it can't stop tasks" else e.message ?: "Couldn't stop"
            }
        }
    }
    BackHandler(open != null) { open = null }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        val task = tasks.find { it.id == open }
        AnimatedContent(task?.id, label = "tasks", transitionSpec = {
            val fwd = targetState != null
            (slideInHorizontally(Motion.snappy()) { if (fwd) it / 3 else -it / 3 } + fadeIn(Motion.snappy())) togetherWith
                (slideOutHorizontally(Motion.snappy()) { if (fwd) -it / 3 else it / 3 } + fadeOut(Motion.snappy())) using SizeTransform(clip = false)
        }) { id ->
            val t = tasks.find { it.id == id }
            Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp)) {
                AnimatedVisibility(err != null) { Text(err.orEmpty(), Modifier.padding(bottom = 8.dp), style = Type.small.copy(color = Relay.Bad)) }
                if (t == null) TaskList(tasks, { open = it.id }, stop)
                else if (t.isWorkflow) WorkflowDetail(api, sessionId, t, onBack = { open = null }, onStop = { stop(t.id) })
                else TaskDetail(api, sessionId, t, onBack = { open = null }, onStop = { stop(t.id) }, onMessage = { onMessage(t, it) })
            }
        }
    }
}

@Composable
private fun TaskList(tasks: List<BgTask>, onOpen: (BgTask) -> Unit, onStop: (String) -> Unit) {
    Text("Background", style = Type.sheetTitle, color = Relay.Ink, modifier = Modifier.padding(bottom = 14.dp))
    val sorted = remember(tasks) { sortTasks(tasks) }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).card()) {
        if (sorted.isEmpty()) Text("No background tasks", Modifier.padding(14.dp), style = Type.small)
        sorted.forEachIndexed { i, t ->
            if (i > 0) HorizontalDivider(color = Relay.LineSoft)
            Row(Modifier.fillMaxWidth().pressable { onOpen(t) }.heightIn(min = 60.dp).padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically) {
                TaskIcon(t)
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(t.description.ifEmpty { t.id }, style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(listOf(t.subagentType ?: if (t.isWorkflow) "Workflow" else if (t.isAgent) "Agent" else "Shell", taskMeta(t)).filter { it.isNotEmpty() }.joinToString(" · "),
                        style = Type.small, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (t.running && t.lastTool != null) Text("Last: ${t.lastTool}", style = Type.path, maxLines = 1)
                }
                Spacer(Modifier.width(8.dp))
                if (t.running && !t.external) StopButton { onStop(t.id) } else TaskPill(t)
            }
        }
    }
}

@Composable
private fun TaskIcon(t: BgTask) {
    Box(Modifier.size(30.dp).clip(RoundedCornerShape(9.dp)).background(Relay.Paper), contentAlignment = Alignment.Center) {
        if (t.isAgent || t.isWorkflow) Spark(17.dp) else Glyph(TERMINAL_D, Relay.Muted, 17.dp)
    }
}

/** running (spinner), completed (check), failed / stopped (red). */
@Composable
fun TaskPill(t: BgTask) {
    AnimatedContent(t.status, label = "tpill", transitionSpec = {
        (scaleIn(Motion.bouncy(), 0.6f) + fadeIn(Motion.snappy())) togetherWith (scaleOut(Motion.snappy(), 0.6f) + fadeOut(Motion.snappy())) using SizeTransform(clip = false)
    }) { s ->
        val (bg, fg) = when (s) {
            "running", "pending", "paused" -> Relay.RustTint to Relay.RustText
            "completed" -> Relay.OkTint to Relay.Ok
            else -> Relay.BadTint to Relay.Bad
        }
        Row(Modifier.clip(CircleShape).background(bg).padding(horizontal = 8.dp, vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
            when (s) {
                "running", "pending" -> { Spinner(10.dp); Spacer(Modifier.width(4.dp)) }
                "completed" -> { Glyph(G.CHECK, fg, 11.dp, 2.4f); Spacer(Modifier.width(3.dp)) }
            }
            Text(when (s) { "killed" -> "stopped"; "completed" -> "done"; else -> s }, color = fg, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 11.sp)
        }
    }
}

@Composable
private fun Spinner(size: Dp) {
    val rot by rememberInfiniteTransition(label = "spin").animateFloat(0f, 360f, infiniteRepeatable(tween(900, easing = LinearEasing)), label = "r")
    Box(Modifier.size(size).graphicsLayer { rotationZ = rot }) { Glyph("M12 3A9 9 0 0 1 21 12", Relay.Rust, size, 3.5f) }
}

@Composable
private fun StopButton(onClick: () -> Unit) {
    Row(Modifier.pressable(onClick = onClick).height(30.dp).clip(CircleShape).background(Relay.Ink).padding(horizontal = 11.dp)
        .semantics { contentDescription = "Stop task" }, verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(8.dp).clip(RoundedCornerShape(1.5.dp)).background(Relay.Ivory))
        Spacer(Modifier.width(6.dp))
        Text("Stop", color = Relay.Ivory, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 12.sp)
    }
}

/** Shell output or subagent transcript; polls while the task runs (2s shell, 3s agent), one last fetch when it ends. */
@Composable
private fun TaskDetail(api: RelayApi, sessionId: String, t: BgTask, onBack: (() -> Unit)?, onStop: () -> Unit, onMessage: suspend (String) -> Unit) {
    var out by remember(t.id) { mutableStateOf<TaskOutput?>(null) }
    var loaded by remember(t.id) { mutableStateOf(false) }
    LaunchedEffect(t.id, t.running) {
        while (true) {
            runCatching { api.taskOutput(sessionId, t.id) }.onSuccess { out = it; loaded = true }
            if (!t.running) break
            delay(if (t.isAgent) 3000 else 2000)
        }
    }
    Column(Modifier.fillMaxWidth().fillMaxHeight(0.85f).imePadding()) {
        Row(Modifier.fillMaxWidth().padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            if (onBack != null) {
                Box(Modifier.pressable(onClick = onBack).size(36.dp).semantics { contentDescription = "Back to tasks" }, contentAlignment = Alignment.CenterStart) {
                    Glyph(BACK_D, Relay.Ink, 20.dp, 2f)
                }
            }
            TaskIcon(t)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(t.description.ifEmpty { t.id }, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold), maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(listOf(t.subagentType ?: if (t.isWorkflow) "Workflow" else if (t.isAgent) "Agent" else "Shell", taskMeta(t)).filter { it.isNotEmpty() }.joinToString(" · "), style = Type.small, maxLines = 2)
            }
            Spacer(Modifier.width(8.dp))
            if (t.running && !t.external) StopButton(onStop) else TaskPill(t)
        }
        val o = out
        Box(Modifier.weight(1f)) { when {
            !loaded -> Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { listOf(0.9f, 0.7f, 0.8f).forEach { Skeleton(Modifier.fillMaxWidth(it).height(14.dp)) } }
            o == null -> Text(if (t.running) "No output yet" else t.error ?: "No output", style = Type.small)
            o.kind == "text" -> ShellOutput(o)
            else -> AgentTranscript(t, o)
        } }
        if (t.isAgent && t.running && !t.external) MessageAgent(onMessage)
    }
}

/** There's no direct line to a subagent: the text goes to the main session as a prompt asking it to SendMessage. */
@Composable
private fun MessageAgent(onSend: suspend (String) -> Unit) {
    var input by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    fun send() {
        val text = input.trim()
        if (text.isEmpty() || sending) return
        sending = true; note = null
        scope.launch {
            try { onSend(text); input = ""; note = "Sent. It shows in the chat as your message." }
            catch (e: CancellationException) { throw e } catch (e: Exception) { note = e.message ?: "Couldn't send" }
            finally { sending = false }
        }
    }
    Column(Modifier.fillMaxWidth().padding(top = 10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                input, { input = it }, Modifier.weight(1f),
                placeholder = { Text("Message this agent…", style = Type.bubble.copy(color = Relay.Muted)) },
                textStyle = Type.bubble, shape = RoundedCornerShape(20.dp), maxLines = 4,
                colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = Relay.Line, unfocusedBorderColor = Relay.Line, cursorColor = Relay.Rust),
            )
            Spacer(Modifier.width(8.dp))
            val can = input.isNotBlank() && !sending
            Box(Modifier.size(44.dp).clip(CircleShape).background(if (can) Relay.Rust else Relay.Sand)
                .pressable(enabled = can) { send() }.semantics { contentDescription = "Send to agent" },
                contentAlignment = Alignment.Center) { Glyph(G.UP, if (can) Color.White else Relay.Muted, 18.dp) }
        }
        Text(note ?: "Delivered via the main session; queued if the session is busy.", Modifier.padding(top = 6.dp, start = 4.dp), style = Type.small)
    }
}

@Composable
private fun ShellOutput(o: TaskOutput) {
    val scroll = rememberScrollState()
    // Follow the tail unless the user scrolled up.
    LaunchedEffect(scroll) {
        var prevMax = 0
        snapshotFlow { scroll.maxValue }.collect { m -> if (scroll.value >= prevMax - 40) scroll.scrollTo(m); prevMax = m }
    }
    Column(Modifier.fillMaxSize()) {
        if (o.truncated) Text("Showing last 200KB", Modifier.padding(bottom = 6.dp), style = Type.small)
        Text(o.text.ifEmpty { "(no output)" },
            Modifier.fillMaxSize().codeBox(12.dp).verticalScroll(scroll).padding(horizontal = 12.dp, vertical = 10.dp),
            style = Type.code.copy(color = Relay.CodeText))
    }
}

@Composable
private fun AgentTranscript(t: BgTask, o: TaskOutput) {
    val scroll = rememberScrollState()
    Column(Modifier.fillMaxSize().verticalScroll(scroll), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (o.truncated) Text("Showing the latest part", style = Type.small)
        if (!t.running && !t.summary.isNullOrBlank()) Column(Modifier.fillMaxWidth().card(14.dp).padding(14.dp)) {
            Text("SUMMARY", style = Type.sectionLabel, modifier = Modifier.padding(bottom = 6.dp))
            Markdown(t.summary)
        }
        // The first user entry is the task prompt; later ones that repeat it or are <system-reminder>s are CLI noise.
        val dup = t.summary?.trim()
        val prompt = o.entries.firstOrNull { it.role == "user" }
        o.entries.forEach { e ->
            when {
                e === prompt -> Entry(e)
                e.role == "user" -> if (e.text.trim() != prompt?.text?.trim() && !e.text.trimStart().startsWith("<"))
                    Text(e.text, style = Type.small, maxLines = 3, overflow = TextOverflow.Ellipsis)
                e.role == "assistant" && e.text.trim() == dup -> {}
                else -> Entry(e)
            }
        }
        if (t.running) Text("Working…", style = Type.small)
    }
}

@Composable
private fun Entry(e: TaskEntry) {
    when (e.role) {
        "user" -> Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Relay.Paper).padding(horizontal = 12.dp, vertical = 9.dp)) {
            var open by remember { mutableStateOf(false) }
            Text("TASK", style = Type.sectionLabel, modifier = Modifier.padding(bottom = 4.dp))
            Text(e.text, Modifier.pressable { open = !open }.animateContentSize(Motion.snappy()), style = Type.small.copy(fontSize = 13.sp, lineHeight = 18.sp, color = Relay.Body),
                maxLines = if (open) Int.MAX_VALUE else 6, overflow = TextOverflow.Ellipsis)
        }
        "assistant" -> Markdown(e.text)
        "tool" -> Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(e.tool ?: "Tool", fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 12.5.sp, color = Relay.Ink)
            Spacer(Modifier.width(8.dp))
            Text(e.text, Modifier.weight(1f), style = Type.code.copy(fontSize = 12.sp, color = Relay.Muted), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        else -> {
            var open by remember { mutableStateOf(false) }
            Column(Modifier.fillMaxWidth().animateContentSize(Motion.snappy())) {
                Text((if (open) "▾ " else "▸ ") + "Result · " + e.text.lines().size.let { if (it == 1) "1 line" else "$it lines" }, Modifier.pressable { open = !open }.padding(vertical = 2.dp), style = Type.small)
                if (open) Text(e.text.take(20_000), Modifier.fillMaxWidth().padding(top = 4.dp).heightIn(max = 300.dp).clip(RoundedCornerShape(10.dp))
                    .background(Relay.Code).verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 9.dp), style = Type.code.copy(color = Relay.CodeText))
            }
        }
    }
}

/** Like Claude Code's /workflows: phases in order, each with its agents (live), then the result and the script. */
@Composable
private fun WorkflowDetail(api: RelayApi, sessionId: String, t: BgTask, onBack: () -> Unit, onStop: () -> Unit) {
    var wf by remember(t.id) { mutableStateOf<Workflow?>(null) }
    var failed by remember(t.id) { mutableStateOf(false) }
    var agentId by remember(t.id) { mutableStateOf<String?>(null) }
    val running = wf?.running ?: t.running
    LaunchedEffect(t.id, t.running) {
        while (true) {
            runCatching { api.workflow(sessionId, t.id) }.onSuccess { wf = it; failed = false }.onFailure { if (wf == null) failed = true }
            if (wf?.running == false && !t.running) break
            delay(2500)
        }
    }
    val agent = agentId?.let { id -> wf?.agents?.find { it.id == id } }
    BackHandler(agent != null) { agentId = null }
    if (agent != null) {
        TaskDetail(api, sessionId, agent.asTask(), onBack = { agentId = null }, onStop = {}, onMessage = {})
        return
    }
    val w = wf
    Column(Modifier.fillMaxWidth().fillMaxHeight(0.85f)) {
        Row(Modifier.fillMaxWidth().padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.pressable(onClick = onBack).size(36.dp).semantics { contentDescription = "Back to tasks" }, contentAlignment = Alignment.CenterStart) {
                Glyph(BACK_D, Relay.Ink, 20.dp, 2f)
            }
            TaskIcon(t)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(w?.description?.ifEmpty { null } ?: t.description.ifEmpty { "Workflow" }, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold), maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(listOfNotNull(w?.name ?: "Workflow", w?.meta).joinToString(" · "), style = Type.small, maxLines = 2)
            }
            Spacer(Modifier.width(8.dp))
            if (running && !t.external) StopButton(onStop) else TaskPill(t.copy(status = w?.status ?: t.status))
        }
        if (w == null) {
            if (failed) Text("Couldn't load this workflow", style = Type.small)
            else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { listOf(0.9f, 0.7f, 0.8f).forEach { Skeleton(Modifier.fillMaxWidth(it).height(14.dp)) } }
            return@Column
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (w.external && running) Text("Running on the computer (terminal or desktop app). You can watch it here; stop it there.", style = Type.small)
            w.phases.forEachIndexed { i, p ->
                Column {
                    val done = p.agents.count { it.status == "completed" }
                    Text("PHASE ${i + 1} · ${p.title.uppercase()}" + if (p.agents.isNotEmpty()) "  ·  $done/${p.agents.size}" else "",
                        style = Type.sectionLabel, modifier = Modifier.padding(bottom = 6.dp))
                    Column(Modifier.fillMaxWidth().card()) {
                        if (p.agents.isEmpty()) Text(if (running) "Not started yet" else "No agents ran", Modifier.padding(14.dp), style = Type.small)
                        p.agents.forEachIndexed { j, a ->
                            if (j > 0) HorizontalDivider(color = Relay.LineSoft)
                            WfAgentRow(a) { agentId = a.id }
                        }
                    }
                }
            }
            if (!w.result.isNullOrBlank()) Column(Modifier.fillMaxWidth().card(14.dp).padding(14.dp)) {
                Text("RESULT", style = Type.sectionLabel, modifier = Modifier.padding(bottom = 6.dp))
                Text(w.result.take(20_000), Modifier.fillMaxWidth().heightIn(max = 360.dp).clip(RoundedCornerShape(10.dp)).background(Relay.Code)
                    .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 9.dp), style = Type.code.copy(color = Relay.CodeText))
            }
            if (!w.script.isNullOrBlank()) {
                var open by remember { mutableStateOf(false) }
                Column(Modifier.fillMaxWidth().animateContentSize(Motion.snappy())) {
                    Text((if (open) "▾ " else "▸ ") + "Script", Modifier.pressable { open = !open }.padding(vertical = 4.dp), style = Type.small.copy(fontWeight = FontWeight.Medium))
                    if (open) Text(w.script, Modifier.fillMaxWidth().padding(top = 4.dp).heightIn(max = 400.dp).clip(RoundedCornerShape(10.dp)).background(Relay.Code)
                        .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 9.dp), style = Type.code.copy(fontSize = 11.5.sp, color = Relay.CodeText))
                }
            }
            if (!running && w.status != "completed" && w.runId != null && w.scriptPath != null) ResumeWorkflow(api, sessionId, w)
        }
    }
}

@Composable
private fun WfAgentRow(a: WfAgent, onOpen: () -> Unit) {
    Row(Modifier.fillMaxWidth().pressable(onClick = onOpen).heightIn(min = 54.dp).padding(horizontal = 14.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(18.dp), contentAlignment = Alignment.Center) {
            when (a.status) {
                "running" -> Spinner(14.dp)
                "completed" -> Glyph(G.CHECK, Relay.Ok, 14.dp, 2.4f)
                "pending" -> Box(Modifier.size(7.dp).clip(CircleShape).background(Relay.Line))
                else -> Box(Modifier.size(8.dp).clip(CircleShape).background(Relay.Bad))
            }
        }
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(a.label, style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
            val sub = when {
                a.running -> listOfNotNull(a.lastTool, a.activity).joinToString(" · ").ifEmpty { "Working…" }
                a.status == "completed" -> a.result?.lineSequence()?.firstOrNull { it.isNotBlank() } ?: "Done"
                a.status == "pending" -> "Queued"
                a.status == "skipped" -> "Skipped"
                a.status == "killed" -> "Stopped"
                else -> "Failed"
            }
            Text(sub, style = Type.small, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun ResumeWorkflow(api: RelayApi, sessionId: String, w: Workflow) {
    var busy by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    Column {
        Row(Modifier.pressable(enabled = !busy) {
            busy = true; note = null
            scope.launch {
                note = try { api.resumeWorkflow(sessionId, w.id); "Resuming. Finished agents are reused; the rest run again." }
                catch (e: CancellationException) { throw e } catch (e: Exception) { e.message ?: "Couldn't resume" }
                busy = false
            }
        }.height(38.dp).clip(CircleShape).background(Relay.Rust).padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(if (busy) "Resuming…" else "Resume workflow", color = Color.White, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 13.sp)
        }
        Text(note ?: "Runs it again from where it stopped, in this session.", Modifier.padding(top = 6.dp, start = 4.dp), style = Type.small)
    }
}
