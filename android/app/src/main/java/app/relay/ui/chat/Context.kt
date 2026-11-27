package app.relay.ui.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.relay.data.ContextCategory
import app.relay.data.ContextReport
import app.relay.data.ContextUsage
import app.relay.data.Table
import app.relay.data.tokens
import app.relay.ui.G
import app.relay.ui.Glyph
import app.relay.ui.SectionLabel
import app.relay.ui.card
import app.relay.ui.pressable
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Serif
import app.relay.ui.theme.Type

/** Warm ramp for "used" categories, in order; buffer and free have fixed colors. */
private val USED get() = listOf(Relay.Rust, Relay.Clay, Color(0xFFE8A587), Relay.Amber, Color(0xFFC98A5A), Color(0xFF7A6A5C), Color(0xFFD9B99B))
private val BUFFER get() = Relay.Faint

private fun colorsFor(cats: List<ContextCategory>): Map<ContextCategory, Color> {
    var i = 0
    return cats.associateWith {
        when (it.kind) { "used" -> USED[i++ % USED.size]; "buffer" -> BUFFER; "free" -> Relay.Sand; else -> Color.Transparent }
    }
}

private fun pct(n: Long, of: Long) = if (of <= 0) "" else "%.1f%%".format(java.util.Locale.US, n * 100.0 / of)

/** Segmented usage bar (used categories, autocompact buffer, free; deferred excluded). Sweeps in on a spring. */
@Composable
fun ContextBar(u: ContextUsage, modifier: Modifier = Modifier) {
    val cats = u.categories.filter { it.kind != "deferred" }
    val colors = remember(u) { colorsFor(cats) }
    val p = remember { Animatable(0f) }
    LaunchedEffect(Unit) { p.animateTo(1f, Motion.soft()) }
    Canvas(modifier.fillMaxWidth().height(10.dp).clip(CircleShape)) {
        drawRect(Relay.Sand)
        val max = u.maxTokens.coerceAtLeast(1).toFloat()
        // No breakdown (or nothing "used" listed): one clay segment for the total.
        val segs = if (cats.none { it.kind == "used" }) listOf(Relay.Clay to u.totalTokens) else cats.filter { it.kind != "free" }.map { colors.getValue(it) to it.tokens }
        var x = 0f
        val limit = size.width * p.value
        for ((c, t) in segs) {
            val w = size.width * t / max
            val end = minOf(x + w, limit)
            if (end > x) drawRect(c, Offset(x, 0f), Size(end - x, size.height))
            x += w
        }
    }
}

/** Headline, bar, category rows; deferred categories collapsed under one muted row. */
@Composable
fun ContextSummary(u: ContextUsage, modifier: Modifier = Modifier) {
    val shown = u.categories.filter { it.kind != "deferred" }
    val deferred = u.categories.filter { it.kind == "deferred" }
    val colors = remember(u) { colorsFor(shown) }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(verticalAlignment = Alignment.Bottom) {
            Text("${tokens(u.totalTokens)} / ${tokens(u.maxTokens)}", style = Type.sheetTitle.copy(fontFamily = Serif, fontSize = 20.sp, color = Relay.Ink))
            Spacer(Modifier.width(8.dp))
            Text("${u.percentage.toInt()}%", style = Type.small.copy(fontWeight = FontWeight.Medium), modifier = Modifier.padding(bottom = 2.dp))
            Spacer(Modifier.weight(1f))
            if (u.model.isNotEmpty()) Text(u.model, style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(bottom = 2.dp))
        }
        ContextBar(u)
        Column {
            shown.forEach { CatRow(it, colors.getValue(it), u.maxTokens) }
            if (deferred.isNotEmpty()) Expander("Deferred", deferred.sumOf { it.tokens }.let(::tokens)) {
                deferred.forEach { CatRow(it, null, u.maxTokens) }
            }
        }
    }
}

@Composable
private fun CatRow(c: ContextCategory, color: Color?, max: Long) {
    val muted = color == null
    Row(Modifier.fillMaxWidth().heightIn(min = 30.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(8.dp).then(if (color != null) Modifier.background(color, CircleShape) else Modifier.border(1.dp, BUFFER, CircleShape)))
        Spacer(Modifier.width(10.dp))
        Text(c.name, Modifier.weight(1f), style = Type.small.copy(color = if (muted) Relay.Muted else Relay.Body), maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(tokens(c.tokens), style = Type.code.copy(fontSize = 12.sp, color = if (muted) Relay.Muted else Relay.Ink))
        Text(pct(c.tokens, max), Modifier.width(54.dp), style = Type.code.copy(fontSize = 12.sp, color = Relay.Muted), textAlign = androidx.compose.ui.text.style.TextAlign.End)
    }
}

/** Tappable "Title · meta" row with a rotating chevron that reveals [content]. */
@Composable
private fun Expander(title: String, meta: String, content: @Composable () -> Unit) {
    var open by remember { mutableStateOf(false) }
    val rot by animateFloatAsState(if (open) 90f else 0f, Motion.snappy(), label = "chev")
    Column {
        Row(Modifier.fillMaxWidth().heightIn(min = 36.dp).pressable { open = !open }, verticalAlignment = Alignment.CenterVertically) {
            Text(title, style = Type.small.copy(fontWeight = FontWeight.Medium, color = Relay.Muted))
            Spacer(Modifier.width(6.dp))
            Text(meta, style = Type.code.copy(fontSize = 12.sp, color = Relay.Muted))
            Spacer(Modifier.weight(1f))
            Box(Modifier.graphicsLayer { rotationZ = rot }) { Glyph(G.CHEVRON, size = 14.dp) }
        }
        AnimatedVisibility(open, enter = expandVertically(Motion.soft()) + fadeIn(Motion.soft()), exit = shrinkVertically(Motion.snappy()) + fadeOut(Motion.snappy())) {
            Column { content() }
        }
    }
}

/** `/context` output in the transcript. */
@Composable
fun ContextCard(r: ContextReport, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth().card(14.dp).padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SectionLabel("Context usage")
        ContextSummary(r.usage)
        if (r.details.isNotEmpty()) Column {
            SectionLabel("Details", Modifier.padding(top = 4.dp))
            r.details.forEach { t: Table ->
                Expander(t.title.ifEmpty { "Table" }, "${t.rows.size}") { GfmTable(t.header, t.rows, Modifier.padding(bottom = 8.dp)) }
            }
        }
    }
}
