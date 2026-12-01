package app.relay.ui.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldBuffer
import androidx.compose.foundation.text.input.TextFieldState
import app.relay.data.backspaceMention
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withLink
import app.relay.data.MENTION
import app.relay.data.RelayApi
import app.relay.data.Session
import app.relay.data.tilde
import app.relay.ui.SectionLabel
import app.relay.ui.Skeleton
import app.relay.ui.card
import app.relay.ui.pressable
import app.relay.ui.sessions.ago
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type

/** Display title for a mention: no `]` or newlines (they'd break the token), capped. */
fun mentionTitle(s: Session) = s.label.replace("]", ")").replace('\n', ' ').take(100).trim()

/** Replace all text, cursor at [cursor] (default: end). */
fun TextFieldState.setAll(s: String, cursor: Int = s.length) = edit { replace(0, length, s); selection = TextRange(cursor) }

/** Replace the `@query` at [at] with `@Title `, cursor after it. */
fun TextFieldState.insertMention(at: Int, query: String, title: String) {
    val t = text.toString()
    setAll(t.substring(0, at) + "@$title " + t.substring((at + 1 + query.length).coerceAtMost(t.length)).trimStart(' '), at + title.length + 2)
}

/** User edits only (programmatic [TextFieldState.edit]s skip it): a backspace inside a remembered `@Title` drops the whole mention. */
fun mentionInput(titles: () -> Collection<String>, onEdit: (textChanged: Boolean) -> Unit = {}) = object : InputTransformation {
    override fun TextFieldBuffer.transformInput() {
        val old = originalText.toString()
        val cut = backspaceMention(old, toString(), titles())
        if (cut != null) { replace(0, length, cut.first); selection = TextRange(cut.second) }
        onEdit(toString() != old)
    }
}

// A `/skill` word: at the start or after a space, and followed by a space or the end (so not a path like /etc/hosts).
// ponytail: by shape, not checked against the folder's skill list; a lone "/word" in prose gets a chip too.
private val TOKEN = Regex("${MENTION.pattern}|(?<=^|\\s)/([\\w.:-]+)(?=\\s|$)")

/** Prompt text with `@[Title](session:id)` tokens drawn as clay chips that open the session, and `/skill` words as skill chips. */
fun mentionText(text: String, onOpen: (String) -> Unit): AnnotatedString = buildAnnotatedString {
    var last = 0
    val chip = TextLinkStyles(SpanStyle(color = Relay.RustText, background = Relay.RustTint, fontWeight = FontWeight.Medium))
    val skill = SpanStyle(color = Relay.RustText, background = Relay.RustTint, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Medium)
    for (m in TOKEN.findAll(text)) {
        appendLinked(text.substring(last, m.range.first))
        val id = m.groupValues[2]
        if (id.isNotEmpty()) withLink(LinkAnnotation.Clickable("s:$id", chip) { onOpen(id) }) { append(" @${m.groupValues[1]} ") }
        else withStyle(skill) { append(" /${m.groupValues[3]} ") }
        last = m.range.last + 1
    }
    appendLinked(text.substring(last))
}

/** Sessions on [api]'s machine (minus [exclude]) filtered by [query] on title and cwd; running first, then recent. */
@Composable
fun MentionPicker(api: RelayApi, exclude: String?, query: String, onPick: (Session) -> Unit) {
    val all by produceState<List<Session>?>(null, api) { value = runCatching { api.sessions() }.getOrNull() ?: emptyList() }
    val home by produceState<String?>(null, api) { value = runCatching { api.home() }.getOrNull() }
    val q = query.lowercase()
    val shown = remember(all, q) {
        all.orEmpty().filter { it.id != exclude && (q in it.label.lowercase() || q in it.cwd.lowercase()) }
            .sortedWith(compareByDescending<Session> { it.running }.thenByDescending { it.updatedAt })
    }
    LazyColumn(Modifier.padding(bottom = 8.dp).fillMaxWidth().heightIn(max = 300.dp).card(16.dp), contentPadding = PaddingValues(vertical = 6.dp)) {
        when {
            all == null -> items(3) {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Skeleton(Modifier.fillMaxWidth(0.5f).height(14.dp)); Skeleton(Modifier.fillMaxWidth(0.3f).height(12.dp))
                }
            }
            shown.isEmpty() -> item { Text("No matching sessions", Modifier.padding(horizontal = 14.dp, vertical = 12.dp), style = Type.small) }
            else -> {
                item { SectionLabel("Sessions", Modifier.padding(start = 14.dp, top = 6.dp, bottom = 2.dp)) }
                items(shown, key = { it.id }) { s ->
                    Row(Modifier.fillMaxWidth().pressable { onPick(s) }.heightIn(min = 48.dp).padding(horizontal = 14.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Box(Modifier.size(7.dp).background(when { s.running -> Relay.Live; s.status == "error" -> Relay.Bad; else -> Relay.Offline }, CircleShape))
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(s.label, style = Type.rowTitle.copy(fontSize = 14.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(tilde(s.cwd, home), style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        Text(ago(s.updatedAt), style = Type.small.copy(fontSize = 12.sp))
                    }
                }
            }
        }
    }
}
