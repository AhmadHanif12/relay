package app.relay.ui.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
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
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.border
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.text.style.TextOverflow
import app.relay.data.RelayApi
import app.relay.data.isTableStart
import app.relay.data.splitImages
import app.relay.data.tableCells
import app.relay.ui.codeBox
import app.relay.ui.theme.Inter
import app.relay.ui.theme.Mono
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type

/** Source text at offset >= [from] is drawn at [alpha] (streaming tail fade-in). */
data class Fade(val from: Int, val alpha: Float)

private enum class K { P, H, CODE, LI, TABLE, IMG }

/** For drawing the images in a reply, which are files on the computer; null where there's nothing to fetch them with. */
class MdImages(val api: RelayApi, val cwd: String?, val open: (String) -> Unit)
val LocalMdImages = androidx.compose.runtime.staticCompositionLocalOf<MdImages?> { null }

/** [at] = offset of [text] in the source; [n] = heading level or list indent; [marker] = a list's, or an image's path. */
private data class Block(val k: K, val text: String, val at: Int, val n: Int = 0, val marker: String = "")

private val HEADING = Regex("^(#{1,3})\\s+(.*)$")
private val LIST = Regex("^([-*+]|\\d{1,3}[.)])\\s+(.*)$")

// ponytail: headings, fences, lists, GFM tables, bold/italic/code, links, images only. Quotes render as plain text.
private fun parse(src: String, images: Boolean, cwd: String?): List<Block> {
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
        if (isTableStart(lines, i)) {
            flushPara()
            var j = i + 2
            while (j < lines.size && lines[j].trimStart().startsWith("|")) j++
            val text = lines.subList(i, j).joinToString("\n")
            out += Block(K.TABLE, text, pos)
            pos += text.length + 1
            i = j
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
                val at = pos + ind + t.length - body.length
                val parts = if (images) splitImages(body, cwd) else null
                if (parts == null) out += Block(K.LI, body, at, n = ind / 2, marker = li.groupValues[1])
                else parts.forEachIndexed { k, p ->
                    out += if (p.path != null) Block(K.IMG, p.text, at + p.at, marker = p.path)
                    else if (k == 0) Block(K.LI, p.text, at + p.at, n = ind / 2, marker = li.groupValues[1])
                    else Block(K.P, p.text, at + p.at)
                }
            }
            images && splitImages(line, cwd) != null -> {
                flushPara()
                splitImages(line, cwd)!!.forEach { p -> out += Block(if (p.path != null) K.IMG else K.P, p.text, pos + p.at, marker = p.path.orEmpty()) }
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

private val MD_LINK = Regex("""\[([^\]\n]+)\]\((https?://[^)\s]+)\)""")
// ponytail: no parens in bare URLs (so "(see https://x)" works); wiki-style URLs with ")" get cut short.
private val WEB_URL = Regex("""https?://[^\s<>"'`*()\[\]]+""")
private fun webUrl(s: String, at: Int) = WEB_URL.matchAt(s, at)?.value?.trimEnd { it in ".,;:!?" }

/** Tappable link style; opens in the browser via the default UriHandler. */
fun linkStyles() = TextLinkStyles(SpanStyle(color = Relay.RustText, textDecoration = TextDecoration.Underline))

/** Append [t] with bare http(s) URLs as tappable links. */
fun AnnotatedString.Builder.appendLinked(t: String) {
    var last = 0
    for (m in WEB_URL.findAll(t)) {
        if (m.range.first < last) continue
        val u = m.value.trimEnd { it in ".,;:!?" }
        append(t.substring(last, m.range.first))
        withLink(LinkAnnotation.Url(u, linkStyles())) { append(u) }
        last = m.range.first + u.length
    }
    append(t.substring(last))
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
            c == '[' && MD_LINK.matchAt(s, i) != null -> {
                val m = MD_LINK.matchAt(s, i)!!
                withLink(LinkAnnotation.Url(m.groupValues[2], linkStyles())) { run(m.groupValues[1], i + 1) }
                i = m.range.last + 1
            }
            c == 'h' && webUrl(s, i) != null -> {
                val u = webUrl(s, i)!!
                withLink(LinkAnnotation.Url(u, linkStyles())) { run(u, i) }
                i += u.length
            }
            else -> {
                var j = i + 1
                while (j < s.length && s[j] != '`' && s[j] != '*' && s[j] != '[' && !s.startsWith("http", j)) j++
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

/** Find-in-chat query to mark inside the row that holds the current match; null elsewhere. */
val LocalFindMark = androidx.compose.runtime.staticCompositionLocalOf<String?> { null }

/** Copy of [this] with each case-insensitive hit of [q] on a highlight. */
fun AnnotatedString.marked(q: String?): AnnotatedString {
    if (q.isNullOrBlank() || !text.contains(q, ignoreCase = true)) return this
    return buildAnnotatedString {
        append(this@marked)
        var i = text.indexOf(q, ignoreCase = true)
        while (i >= 0) { addStyle(SpanStyle(background = Relay.Clay.copy(alpha = 0.35f), color = Relay.Ink), i, i + q.length); i = text.indexOf(q, i + q.length, ignoreCase = true) }
    }
}

/** Light markdown in the assistant's serif prose. [version]: tells its images from another message's at the same path (a screenshot taken again). */
@Composable
fun Markdown(text: String, modifier: Modifier = Modifier, fade: Fade? = null, version: Int = text.hashCode()) {
    val images = LocalMdImages.current
    val blocks = remember(text, images?.cwd) { parse(text, images != null, images?.cwd) }
    val mark = LocalFindMark.current
    Column(modifier.fillMaxWidth()) {
        blocks.forEachIndexed { i, b ->
            if (i > 0) Spacer(Modifier.height(if (b.k == K.LI && blocks[i - 1].k == K.LI) 4.dp else 10.dp))
            val f = fade?.takeIf { it.from < b.at + b.text.length }
            when (b.k) {
                K.P -> Text(remember(b, f, Relay.dark, mark) { inline(b.text, b.at, f).marked(mark) }, style = Type.prose)
                K.H -> Text(remember(b, f, Relay.dark, mark) { inline(b.text, b.at, f).marked(mark) }, style = headingStyle(b.n))
                K.LI -> Row(Modifier.padding(start = 16.dp * b.n)) {
                    val num = b.marker[0].isDigit()
                    Text(if (num) b.marker else "•", Modifier.width(if (num) 26.dp else 16.dp), style = Type.prose.copy(color = Relay.Muted))
                    Text(remember(b, f, Relay.dark, mark) { inline(b.text, b.at, f).marked(mark) }, style = Type.prose)
                }
                K.IMG -> images?.let { MdImage(it, b.marker, b.text, version) }
                K.TABLE -> {
                    val (header, rows) = remember(b) { b.text.lines().let { l -> tableCells(l[0]) to l.drop(2).map(::tableCells) } }
                    GfmTable(header, rows)
                }
                // Its own selection (a drag in a sideways-scrolling box fights the message's selection), plus a copy button.
                K.CODE -> Box(Modifier.fillMaxWidth().codeBox(10.dp)) {
                    // The scroll area stops (and clips) short of the copy button so long lines don't run under it.
                    SelectionContainer(Modifier.padding(end = 36.dp).clipToBounds().horizontalScroll(rememberScrollState()).padding(start = 12.dp, end = 8.dp, top = 10.dp, bottom = 10.dp)) {
                        Text(remember(b, f, mark) { plain(b.text, b.at, f, Relay.CodeText).marked(mark) }, style = Type.code.copy(fontSize = 12.sp, color = Relay.CodeText), softWrap = false)
                    }
                    DisableSelection { CopyButton(b.text, Modifier.align(Alignment.TopEnd).padding(2.dp), tint = Relay.CodeText.copy(alpha = 0.7f), label = "Copy code") }
                }
            }
        }
    }
}

private val NUMERIC = Regex("^[~<>\\s]*[\\d.,]+\\s*[kKmM%]?$")

/**
 * GFM table: bold header, hairline row dividers, numeric columns mono and right-aligned, scrolls sideways when wide.
 * Laid out column by column (single-line cells of a fixed height keep rows aligned without measuring).
 */
@Composable
fun GfmTable(header: List<String>, rows: List<List<String>>, modifier: Modifier = Modifier) {
    val cols = maxOf(header.size, rows.maxOfOrNull { it.size } ?: 0)
    val shape = RoundedCornerShape(10.dp)
    Row(modifier.clip(shape).border(1.dp, Relay.Line, shape).background(Relay.Surface).horizontalScroll(rememberScrollState())) {
        for (c in 0 until cols) {
            val body = rows.map { it.getOrElse(c) { "" } }
            val numeric = body.isNotEmpty() && body.all { it.isEmpty() || NUMERIC.matches(it) }
            Column(Modifier.width(IntrinsicSize.Max)) {
                (listOf(header.getOrElse(c) { "" }) + body).forEachIndexed { r, cell ->
                    val last = r == rows.size
                    Box(
                        Modifier.fillMaxWidth().height(32.dp).background(if (r == 0) Relay.Paper else Color.Transparent)
                            .drawBehind { if (!last) drawLine(Relay.LineSoft, Offset(0f, size.height), Offset(size.width, size.height), 1.dp.toPx()) }
                            .padding(horizontal = 10.dp),
                        contentAlignment = if (numeric) Alignment.CenterEnd else Alignment.CenterStart,
                    ) {
                        Text(
                            remember(cell, Relay.dark) { inline(cell, 0, null) }, maxLines = 1, softWrap = false, overflow = TextOverflow.Clip,
                            style = when {
                                r == 0 -> Type.small.copy(fontFamily = Inter, fontWeight = FontWeight.SemiBold, color = Relay.Ink)
                                numeric -> Type.code.copy(fontSize = 12.sp, color = Relay.Body)
                                else -> Type.small.copy(color = Relay.Body)
                            },
                        )
                    }
                }
            }
        }
    }
}
