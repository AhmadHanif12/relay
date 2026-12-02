package app.relay.ui.chat

import androidx.compose.animation.*
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import app.relay.data.ChatItem
import app.relay.data.approvalLine
import app.relay.data.expired
import app.relay.data.tilde
import app.relay.data.toolLabel
import app.relay.ui.G
import app.relay.ui.Glyph
import app.relay.ui.SectionLabel
import app.relay.ui.pressable
import app.relay.ui.rememberHaptics
import app.relay.ui.theme.Inter
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

private fun JsonElement?.str(k: String) = ((this as? JsonObject)?.get(k) as? JsonPrimitive)?.contentOrNull
private fun JsonElement?.arr(k: String) = (this as? JsonObject)?.get(k) as? JsonArray

/** "mcp__github__create_issue" -> ("github", "create_issue"); null for non-MCP tools. */
private fun mcpParts(tool: String, server: String?): Pair<String, String>? {
    if (!tool.startsWith("mcp__")) return null
    val rest = tool.removePrefix("mcp__")
    val name = server ?: rest.substringBefore("__")
    return name to rest.removePrefix("${rest.substringBefore("__")}__")
}

/**
 * A tool waiting for the phone. Pending: preview + Allow / Always allow / Deny (long-press or "Deny with reason…").
 * AskUserQuestion and ExitPlanMode get their own bodies. Decided or expired: springs down to one line.
 */
@Composable
fun ApprovalCard(a: ChatItem.Approval, waiting: Set<String>?, home: String?, modifier: Modifier, onAnswer: suspend (JsonObject) -> Boolean) {
    val phase = when { a.result != null -> 1; a.expired(waiting) -> 2; else -> 0 }
    AnimatedContent(phase, modifier.fillMaxWidth(), label = "approval", transitionSpec = {
        (fadeIn(Motion.soft()) togetherWith fadeOut(Motion.snappy())) using SizeTransform(clip = true) { _, _ -> Motion.snappy() }
    }) { p ->
        when (p) {
            0 -> {
                val shape = RoundedCornerShape(14.dp)
                Column(Modifier.fillMaxWidth().clip(shape).background(Relay.Surface).border(1.dp, Relay.Amber.copy(alpha = 0.35f), shape)
                    .padding(12.dp).animateContentSize(Motion.snappy()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    when (a.tool) {
                        "AskUserQuestion" -> QuestionBody(a, onAnswer)
                        "ExitPlanMode" -> PlanBody(a, onAnswer)
                        else -> ToolBody(a, home, onAnswer)
                    }
                }
            }
            else -> DecidedLine(a, expired = p == 2)
        }
    }
}

@Composable
private fun DecidedLine(a: ChatItem.Approval, expired: Boolean) {
    val d = a.result?.decision
    val (bg, fg, icon) = when {
        expired || d == "cancelled" || d == "elsewhere" -> Triple(Relay.Paper, Relay.Muted, null)
        d == "deny" -> Triple(Relay.BadTint, Relay.Bad, G.X)
        else -> Triple(Relay.OkTint, Relay.Ok, G.CHECK)
    }
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Relay.Paper).padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.size(20.dp).clip(CircleShape).background(bg), contentAlignment = Alignment.Center) {
            if (icon != null) Glyph(icon, fg, 12.dp, stroke = 2.2f) else Box(Modifier.size(8.dp, 2.dp).background(fg))
        }
        Text(if (expired) "Expired · ${toolLabel(a.tool)}" else approvalLine(a), Modifier.weight(1f),
            style = Type.small.copy(fontSize = 13.sp, color = if (d == "deny") Relay.Bad else Relay.Body), maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

// ---------------------------------------------------------------- generic tools

@Composable
private fun Title(text: String, sub: String? = null) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.size(8.dp).clip(CircleShape).background(Relay.Amber))
        Text(text, fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Relay.Ink, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false))
        if (sub != null) Text(sub, style = Type.small, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun MonoBlock(text: String, maxLines: Int = 14) {
    val shown = text.lines().let { l -> if (l.size > maxLines) (l.take(maxLines) + "…").joinToString("\n") else text }
    Text(shown, Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Relay.Paper).padding(horizontal = 10.dp, vertical = 8.dp),
        style = Type.code.copy(fontSize = 12.sp, color = Relay.Body))
}

@Composable
private fun Diff(old: String, new: String) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Relay.Paper).padding(vertical = 4.dp)) {
        // ponytail: whole old block red, whole new block green (no line diffing); cap keeps a huge edit compact.
        fun lines(s: String) = s.lines().let { if (it.size > 10) it.take(10) + "…" else it }
        lines(old).forEach { Text("- $it", Modifier.fillMaxWidth().background(Relay.BadTint).padding(horizontal = 10.dp), style = Type.code.copy(fontSize = 12.sp, color = Relay.Bad)) }
        lines(new).forEach { Text("+ $it", Modifier.fillMaxWidth().background(Relay.OkTint).padding(horizontal = 10.dp), style = Type.code.copy(fontSize = 12.sp, color = Relay.Ok)) }
    }
}

@Composable
private fun ToolBody(a: ChatItem.Approval, home: String?, onAnswer: suspend (JsonObject) -> Boolean) {
    val inp = a.input
    val path = inp.str("file_path") ?: inp.str("notebook_path") ?: inp.str("path")
    val mcp = mcpParts(a.tool, a.mcpServer)
    Title(if (mcp != null) "${mcp.first} · ${mcp.second}" else "Allow ${toolLabel(a.tool)}?")
    when (a.tool) {
        "Bash" -> {
            MonoBlock(inp.str("command").orEmpty())
            inp.str("description")?.let { Text(it, style = Type.small) }
        }
        "Edit", "MultiEdit" -> {
            path?.let { Text(tilde(it, home), style = Type.path, maxLines = 2, overflow = TextOverflow.Ellipsis) }
            val edits = inp.arr("edits")?.toList() ?: listOf(inp)
            edits.take(4).forEach { Diff(it.str("old_string").orEmpty(), it.str("new_string").orEmpty()) }
            if (edits.size > 4) Text("+${edits.size - 4} more edits", style = Type.small)
        }
        "Write" -> {
            path?.let { Text(tilde(it, home), style = Type.path, maxLines = 2, overflow = TextOverflow.Ellipsis) }
            MonoBlock(inp.str("content").orEmpty(), maxLines = 12)
        }
        "Read", "Glob", "Grep", "WebFetch", "WebSearch", "NotebookEdit" -> MonoBlock(listOfNotNull(
            inp.str("pattern"), (inp.str("file_path") ?: inp.str("path") ?: inp.str("notebook_path"))?.let { tilde(it, home) },
            inp.str("url"), inp.str("query"), inp.str("prompt")?.takeIf { a.tool == "WebFetch" },
        ).joinToString("\n").ifEmpty { inp.toString() })
        else -> MonoBlock(inp.toString(), maxLines = 10)
    }
    a.reason?.takeIf { it.isNotBlank() }?.let { Text(it, style = Type.small) }
    a.blockedPath?.let { Text("Outside the project folder: ${tilde(it, home)}", style = Type.small) }
    DecisionRow(a.canAlways, onAnswer)
}

/** Allow / Always allow / Deny; a reason field opens from long-press on Deny or the "Deny with reason…" link. */
@Composable
private fun DecisionRow(canAlways: Boolean, onAnswer: suspend (JsonObject) -> Boolean) {
    var busy by remember { mutableStateOf(false) }
    var reasonOpen by remember { mutableStateOf(false) }
    var reason by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    fun go(body: JsonObject) { if (busy) return; busy = true; scope.launch { if (!onAnswer(body)) busy = false } }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Btn("Allow", primary = true, enabled = !busy, modifier = Modifier.weight(1f)) { go(buildJsonObject { put("decision", "allow") }) }
        if (canAlways) Btn("Always allow", enabled = !busy, modifier = Modifier.weight(1.2f)) { go(buildJsonObject { put("decision", "allow"); put("always", true) }) }
        Btn("Deny", enabled = !busy, modifier = Modifier.weight(1f), onLong = { haptic(HapticFeedbackType.LongPress); reasonOpen = true }) {
            go(buildJsonObject { put("decision", "deny") })
        }
    }
    AnimatedContent(reasonOpen, label = "reason") { open ->
        if (!open) Text("Deny with reason…", Modifier.clip(RoundedCornerShape(8.dp)).pressable { reasonOpen = true }.padding(vertical = 2.dp, horizontal = 2.dp),
            style = Type.small.copy(color = Relay.Rust, fontWeight = FontWeight.Medium))
        else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Field(reason, "Tell Claude why, or what to do instead", autofocus = true) { reason = it }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Btn("Cancel", enabled = !busy, modifier = Modifier.weight(1f)) { reasonOpen = false }
                Btn("Deny", danger = true, enabled = !busy && reason.isNotBlank(), modifier = Modifier.weight(1f)) {
                    go(buildJsonObject { put("decision", "deny"); put("message", reason.trim()) })
                }
            }
        }
    }
}

// ---------------------------------------------------------------- AskUserQuestion

private data class Q(val question: String, val header: String, val options: List<Pair<String, String>>, val multi: Boolean)

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun QuestionBody(a: ChatItem.Approval, onAnswer: suspend (JsonObject) -> Boolean) {
    val qs = remember(a.input) {
        a.input.arr("questions").orEmpty().map { q ->
            Q(q.str("question").orEmpty(), q.str("header").orEmpty(),
                q.arr("options").orEmpty().map { it.str("label").orEmpty() to it.str("description").orEmpty() },
                ((q as? JsonObject)?.get("multiSelect") as? JsonPrimitive)?.booleanOrNull == true)
        }
    }
    val sel = remember { mutableStateMapOf<Int, Set<String>>() }
    val other = remember { mutableStateMapOf<Int, String>() }
    val otherOpen = remember { mutableStateMapOf<Int, Boolean>() }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    fun answer(i: Int): String {
        val o = other[i]?.trim().orEmpty().takeIf { otherOpen[i] == true && it.isNotEmpty() }
        return (sel[i].orEmpty().toList() + listOfNotNull(o)).joinToString(", ")
    }
    fun go(body: JsonObject) { if (busy) return; busy = true; scope.launch { if (!onAnswer(body)) busy = false } }

    Title("Claude has ${if (qs.size == 1) "a question" else "${qs.size} questions"}")
    qs.forEachIndexed { i, q ->
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (q.header.isNotEmpty()) SectionLabel(q.header)
            Text(q.question, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                q.options.forEach { (label, _) ->
                    val on = label in sel[i].orEmpty()
                    Choice(label, on) {
                        haptic(HapticFeedbackType.TextHandleMove)
                        val cur = sel[i].orEmpty()
                        if (q.multi) sel[i] = if (on) cur - label else cur + label
                        else { sel[i] = if (on) emptySet() else setOf(label); otherOpen[i] = false }
                    }
                }
                Choice("Other…", otherOpen[i] == true) {
                    val open = otherOpen[i] != true
                    otherOpen[i] = open
                    if (open && !q.multi) sel[i] = emptySet()
                }
            }
            val desc = q.options.filter { it.first in sel[i].orEmpty() && it.second.isNotEmpty() }.joinToString("\n") { it.second }
            if (desc.isNotEmpty()) Text(desc, style = Type.small)
            if (otherOpen[i] == true) Field(other[i].orEmpty(), "Your answer", autofocus = true) { other[i] = it }
        }
    }
    val ready = qs.isNotEmpty() && qs.indices.all { answer(it).isNotEmpty() }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Btn("Submit", primary = true, enabled = ready && !busy, modifier = Modifier.weight(2f)) {
            go(buildJsonObject { put("decision", "allow"); putJsonObject("answers") { qs.forEachIndexed { i, q -> put(q.question, answer(i)) } } })
        }
        Btn("Skip", enabled = !busy, modifier = Modifier.weight(1f)) { go(buildJsonObject { put("decision", "deny"); put("message", "User skipped the question") }) }
    }
}

@Composable
private fun Choice(text: String, on: Boolean, onClick: () -> Unit) {
    val bg by animateColorAsState(if (on) Relay.Ink else Relay.Surface, Motion.soft(), label = "choice")
    Text(text, Modifier.clip(CircleShape).background(bg).border(1.dp, if (on) Relay.Ink else Relay.Line, CircleShape)
        .pressable(onClick = onClick).padding(horizontal = 14.dp, vertical = 8.dp),
        style = Type.small.copy(fontSize = 13.sp, fontWeight = FontWeight.Medium, color = if (on) Relay.Ivory else Relay.Body), maxLines = 1)
}

// ---------------------------------------------------------------- ExitPlanMode

@Composable
private fun PlanBody(a: ChatItem.Approval, onAnswer: suspend (JsonObject) -> Boolean) {
    var busy by remember { mutableStateOf(false) }
    var feedbackOpen by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    fun go(body: JsonObject) { if (busy) return; busy = true; scope.launch { if (!onAnswer(body)) busy = false } }
    Title("Ready to code?", "Plan")
    Box(Modifier.fillMaxWidth().heightIn(max = 420.dp).clip(RoundedCornerShape(10.dp)).background(Relay.Paper)
        .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 10.dp)) {
        val plan = a.input.str("plan").orEmpty()
        if (plan.isBlank()) Text("Claude didn't send the plan text. Check its messages above.", style = Type.small)
        else Markdown(plan)
    }
    Btn("Approve, auto-accept edits", primary = true, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
        go(buildJsonObject { put("decision", "allow"); put("mode", "acceptEdits") })
    }
    Btn("Approve, ask for each edit", enabled = !busy, modifier = Modifier.fillMaxWidth()) {
        go(buildJsonObject { put("decision", "allow"); put("mode", "default") })
    }
    AnimatedContent(feedbackOpen, label = "feedback") { open ->
        if (!open) Btn("Keep planning", enabled = !busy, modifier = Modifier.fillMaxWidth()) { feedbackOpen = true }
        else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Field(feedback, "What should change in the plan?", autofocus = true) { feedback = it }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Btn("Cancel", enabled = !busy, modifier = Modifier.weight(1f)) { feedbackOpen = false }
                Btn("Keep planning", primary = true, enabled = !busy && feedback.isNotBlank(), modifier = Modifier.weight(1.4f)) {
                    go(buildJsonObject { put("decision", "deny"); put("message", feedback.trim()) })
                }
            }
        }
    }
}

// ---------------------------------------------------------------- bits

/** 42dp card button: primary rust, danger red, else paper. Press-scale like [pressable], plus optional long-press. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun Btn(text: String, primary: Boolean = false, danger: Boolean = false, enabled: Boolean = true, modifier: Modifier = Modifier,
                onLong: (() -> Unit)? = null, onClick: () -> Unit) {
    val src = remember { MutableInteractionSource() }
    val pressed by src.collectIsPressedAsState()
    val s by animateFloatAsState(if (pressed) Motion.PRESS_SCALE else 1f, Motion.bouncy(), label = "press")
    val a by animateFloatAsState(if (enabled) 1f else 0.45f, Motion.soft(), label = "en")
    val shape = RoundedCornerShape(12.dp)
    val bg = when { primary -> Relay.Rust; danger -> Relay.Bad; else -> Relay.Paper }
    Box(modifier.graphicsLayer { scaleX = s; scaleY = s; alpha = a }.height(42.dp).clip(shape).background(bg)
        .then(if (primary || danger) Modifier else Modifier.border(1.dp, Relay.Line, shape))
        .combinedClickable(interactionSource = src, indication = null, enabled = enabled, onLongClick = onLong, onClick = onClick)
        .padding(horizontal = 10.dp), contentAlignment = Alignment.Center) {
        Text(text, color = if (primary) Color.White else if (danger) Relay.Ivory else Relay.Ink, fontFamily = Inter, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
internal fun Field(value: String, hint: String, autofocus: Boolean = false, onChange: (String) -> Unit) {
    val focus = remember { FocusRequester() }
    if (autofocus) LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }
    val shape = RoundedCornerShape(12.dp)
    val style = Type.body.copy(fontSize = 14.sp)
    BasicTextField(value, onChange, Modifier.fillMaxWidth().focusRequester(focus).clip(shape).background(Relay.Surface)
        .border(1.dp, Relay.Clay, shape).padding(horizontal = 12.dp, vertical = 10.dp),
        textStyle = style, cursorBrush = SolidColor(Relay.Clay), maxLines = 5,
        decorationBox = { inner -> Box { if (value.isEmpty()) Text(hint, style = style.copy(color = Relay.Muted)); inner() } })
}
