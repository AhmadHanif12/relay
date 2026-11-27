package app.relay.ui.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import app.relay.ui.theme.Mono
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type

/** Source text at offset >= [from] is drawn at [alpha] (streaming tail fade-in). */
data class Fade(val from: Int, val alpha: Float)

private enum class K { P, H, CODE, LI }

/** [at] = offset of [text] in the source; [n] = heading level or list indent. */
private data class Block(val k: K, val text: String, val at: Int, val n: Int = 0, val marker: String = "")

private val HEADING = Regex("^(#{1,3})\\s+(.*)$")
private val LIST = Regex("^([-*+]|\\d{1,3}[.)])\\s+(.*)$")

// ponytail: headings, fences, lists, bold/italic/code only. Tables, quotes, links render as plain text.
private fun parse(src: String): List<Block> {
    val out = mutableListOf<Block>()
    val lines = src.split('\n')
    var pos = 0
    var paraStart = -1
    var paraEnd = 0
    fun flushPara() {
        if (paraStart >= 0) out += Block(K.P, src.substring(paraStart, paraEnd), paraStart)
        paraStart = -1
    }
    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        val t = line.trimStart()
        val ind = line.length - t.length
        if (t.startsWith("```")) {
            flushPara()
            val codeStart = pos + line.length + 1
            var j = i + 1
            var p = codeStart
            while (j < lines.size && !lines[j].trimStart().startsWith("```")) { p += lines[j].length + 1; j++ }
            val end = minOf(p - 1, src.length)
            out += Block(K.CODE, if (codeStart <= end) src.substring(codeStart, end) else "", codeStart)
            pos = p + if (j < lines.size) lines[j].length + 1 else 0
            i = j + 1
            continue
        }
        val h = HEADING.find(t)
        val li = if (h == null) LIST.find(t) else null
        when {
            t.isEmpty() -> flushPara()
            h != null -> {
                flushPara()
                val body = h.groupValues[2]
                out += Block(K.H, body, pos + ind + t.length - body.length, n = h.groupValues[1].length)
            }
            li != null -> {
                flushPara()
                val body = li.groupValues[2]
                out += Block(K.LI, body, pos + ind + t.length - body.length, n = ind / 2, marker = li.groupValues[1])
            }
            else -> {
                if (paraStart < 0) paraStart = pos
                paraEnd = pos + line.length
            }
        }
        pos += line.length + 1
        i++
    }
    flushPara()
    return out
}

private fun inline(s: String, at: Int, fade: Fade?): AnnotatedString = buildAnnotatedString {
    var bold = false
    var italic = false
    fun run(text: String, srcStart: Int, code: Boolean = false) {
        val cut = if (fade == null) text.length else (fade.from - (at + srcStart)).coerceIn(0, text.length)
        fun put(part: String, faded: Boolean) {
            if (part.isEmpty()) return
            withStyle(SpanStyle(
                fontWeight = if (bold) FontWeight.SemiBold else null,
                fontStyle = if (italic) FontStyle.Italic else null,
                fontFamily = if (code) Mono else null,
                fontSize = if (code) 0.86.em else TextUnit.Unspecified,
                background = if (code) Relay.Paper else Color.Unspecified,
                color = if (faded && fade != null) Relay.Ink.copy(alpha = fade.alpha) else Color.Unspecified,
            )) { append(part) }
        }
        put(text.substring(0, cut), false)
        put(text.substring(cut), true)
    }
    var i = 0
    while (i < s.length) {
        val c = s[i]
        when {
            c == '`' && s.indexOf('`', i + 1) > i + 1 -> {
                val e = s.indexOf('`', i + 1)
                run(s.substring(i + 1, e), i + 1, code = true)
                i = e + 1
            }
            s.startsWith("**", i) && (bold || s.indexOf("**", i + 2) > i + 2) -> { bold = !bold; i += 2 }
            c == '*' && (italic || (i + 1 < s.length && s[i + 1] != ' ' && s.indexOf('*', i + 2) > i + 1)) -> { italic = !italic; i++ }
            else -> {
                var j = i + 1
                while (j < s.length && s[j] != '`' && s[j] != '*') j++
                run(s.substring(i, j), i)
                i = j
            }
        }
    }
}

private fun plain(s: String, at: Int, fade: Fade?, color: Color): AnnotatedString = buildAnnotatedString {
    val cut = if (fade == null) s.length else (fade.from - at).coerceIn(0, s.length)
    append(s.substring(0, cut))
    if (cut < s.length) withStyle(SpanStyle(color = color.copy(alpha = fade!!.alpha))) { append(s.substring(cut)) }
}

private fun headingStyle(level: Int) = Type.prose.copy(
    fontWeight = FontWeight.SemiBold,
    fontSize = when (level) { 1 -> 22.sp; 2 -> 19.sp; else -> 17.sp },
    lineHeight = when (level) { 1 -> 28.sp; 2 -> 25.sp; else -> 23.sp },
)

/** Light markdown in the assistant's serif prose. */
@Composable
fun Markdown(text: String, modifier: Modifier = Modifier, fade: Fade? = null) {
    val blocks = remember(text) { parse(text) }
    Column(modifier.fillMaxWidth()) {
        blocks.forEachIndexed { i, b ->
            if (i > 0) Spacer(Modifier.height(if (b.k == K.LI && blocks[i - 1].k == K.LI) 4.dp else 10.dp))
            val f = fade?.takeIf { it.from < b.at + b.text.length }
            when (b.k) {
                K.P -> Text(remember(b, f) { inline(b.text, b.at, f) }, style = Type.prose)
                K.H -> Text(remember(b, f) { inline(b.text, b.at, f) }, style = headingStyle(b.n))
                K.LI -> Row(Modifier.padding(start = 16.dp * b.n)) {
                    val num = b.marker[0].isDigit()
                    Text(if (num) b.marker else "•", Modifier.width(if (num) 26.dp else 16.dp), style = Type.prose.copy(color = Relay.Muted))
                    Text(remember(b, f) { inline(b.text, b.at, f) }, style = Type.prose)
                }
                K.CODE -> Box(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Relay.Code)
                        .horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 10.dp)
                ) {
                    Text(remember(b, f) { plain(b.text, b.at, f, Relay.Line) }, style = Type.code.copy(fontSize = 12.sp, color = Relay.Line), softWrap = false)
                }
            }
        }
    }
}
