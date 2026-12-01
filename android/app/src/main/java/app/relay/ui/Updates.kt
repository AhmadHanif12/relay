package app.relay.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.relay.ui.theme.*
import app.relay.update.Updater
import app.relay.update.Updater.State
import kotlinx.coroutines.launch

private var dismissed by mutableStateOf<String?>(null) // banner closed for this version (until restart)

private fun State.release() = when (this) {
    is State.Ready -> this
    is State.Downloading -> release
    is State.Installing -> release
    is State.Failed -> release
    else -> null
}

private fun State.line(): String? = when (this) {
    is State.Ready -> "Relay $version is available"
    is State.Downloading -> if (progress > 0f) "Downloading ${(progress * 100).toInt()}%" else "Downloading…"
    is State.Installing -> "Installing…"
    is State.Failed -> message
    else -> null
}

@Composable
private fun ProgressLine(p: Float, modifier: Modifier = Modifier) {
    val v by animateFloatAsState(p, Motion.soft(), label = "p")
    Box(modifier.fillMaxWidth().height(3.dp).clip(CircleShape).background(Relay.RustLine)) {
        Box(Modifier.fillMaxWidth(v).fillMaxHeight().clip(CircleShape).background(Relay.Rust))
    }
}

@Composable
private fun Pill(text: String, enabled: Boolean = true, onClick: () -> Unit) {
    Box(Modifier.clip(RoundedCornerShape(12.dp)).background(if (enabled) Relay.Rust else Relay.Rust.copy(alpha = 0.45f))
        .pressable(enabled, onClick = onClick).padding(horizontal = 14.dp, vertical = 8.dp), contentAlignment = Alignment.Center) {
        Text(text, color = Color.White, fontFamily = Inter, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
    }
}

/** Home banner while a newer release exists. */
@Composable
fun UpdateBanner(modifier: Modifier = Modifier) {
    val ctx = LocalContext.current
    val s by Updater.state.collectAsState()
    val r = s.release()
    AnimatedVisibility(r != null && dismissed != r.version, modifier, enter = fadeIn(Motion.snappy()) + expandVertically(Motion.snappy()),
        exit = fadeOut(Motion.snappy()) + shrinkVertically(Motion.snappy())) {
        val busy = s is State.Downloading || s is State.Installing
        Column(Modifier.padding(bottom = 10.dp).fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Relay.RustTint)
            .border(1.dp, Relay.RustLine, RoundedCornerShape(16.dp)).padding(start = 14.dp, end = 8.dp, top = 10.dp, bottom = 10.dp).animateContentSize(Motion.snappy())) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Spark(18.dp, Relay.RustText)
                Spacer(Modifier.width(10.dp))
                Text(s.line().orEmpty(), Modifier.weight(1f), style = Type.body.copy(fontWeight = FontWeight.Medium, color = Relay.RustText),
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.width(8.dp))
                if (!busy) {
                    Pill(if (s is State.Failed) "Retry" else "Update") { Updater.start(ctx) }
                    Box(Modifier.size(36.dp).clip(CircleShape).pressable { dismissed = r?.version }, contentAlignment = Alignment.Center) {
                        Glyph("M6 6L18 18M18 6L6 18", Relay.RustText, 16.dp)
                    }
                }
            }
            (s as? State.Downloading)?.let { ProgressLine(it.progress, Modifier.padding(top = 10.dp, end = 6.dp)) }
        }
    }
}

/** Settings: current version, check, update. */
@Composable
fun UpdateSection() {
    val ctx = LocalContext.current
    val s by Updater.state.collectAsState()
    SectionLabel("App", Modifier.padding(top = 16.dp))
    Column(Modifier.fillMaxWidth().card().padding(start = 14.dp, end = 10.dp, top = 12.dp, bottom = 12.dp).animateContentSize(Motion.snappy())) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("Relay ${Updater.current}", style = Type.rowTitle)
                Text(when (s) {
                    State.Idle -> "Checks for updates automatically"
                    State.Checking -> "Checking…"
                    State.Current -> "Up to date"
                    else -> s.line().orEmpty()
                }, style = Type.small.copy(color = if (s is State.Failed) Relay.Bad else if (s.release() != null) Relay.RustText else Relay.Muted))
            }
            Spacer(Modifier.width(10.dp))
            when (s) {
                is State.Ready -> Pill("Update") { Updater.start(ctx) }
                is State.Failed -> Pill(if ((s as State.Failed).release != null) "Retry" else "Check") { Updater.start(ctx) }
                is State.Downloading, is State.Installing -> {}
                else -> {
                    val scope = rememberCoroutineScope()
                    Box(Modifier.clip(RoundedCornerShape(12.dp)).border(1.dp, Relay.Line, RoundedCornerShape(12.dp))
                        .pressable(s != State.Checking) { scope.launch { Updater.check(ctx) } }.padding(horizontal = 14.dp, vertical = 8.dp)) {
                        Text("Check for updates", style = Type.small.copy(fontSize = 13.5.sp, fontWeight = FontWeight.Medium, color = Relay.Ink))
                    }
                }
            }
        }
        (s as? State.Downloading)?.let { ProgressLine(it.progress, Modifier.padding(top = 12.dp, end = 4.dp)) }
        (s as? State.Ready)?.notes?.lines()?.map { it.trim().removePrefix("- ") }?.filter { it.isNotBlank() }?.takeIf { it.isNotEmpty() }?.let { notes ->
            // Release notes: first lines, "Show more" opens the rest in place.
            var open by remember(notes) { mutableStateOf(false) }
            var cut by remember(notes) { mutableStateOf(false) }
            Text(notes.joinToString("\n") { "• $it" }, Modifier.padding(top = 10.dp, end = 4.dp), style = Type.small.copy(lineHeight = 18.sp, color = Relay.Body),
                maxLines = if (open) Int.MAX_VALUE else 4, overflow = TextOverflow.Ellipsis,
                onTextLayout = { if (!open) cut = it.hasVisualOverflow })
            if (cut || open) Text(if (open) "Show less" else "Show more",
                Modifier.padding(top = 4.dp).clip(RoundedCornerShape(8.dp)).pressable { open = !open }.padding(vertical = 6.dp, horizontal = 2.dp),
                style = Type.small.copy(fontWeight = FontWeight.SemiBold, color = Relay.RustText))
        }
    }
}
