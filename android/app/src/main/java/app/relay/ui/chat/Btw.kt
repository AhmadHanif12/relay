package app.relay.ui.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.relay.data.RelayApi
import app.relay.ui.G
import app.relay.ui.Glyph
import app.relay.ui.pressable
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type
import kotlinx.coroutines.CancellationException

/** One side-chat exchange: [a] is null while waiting; [err] set if it failed. */
class BtwTurn(val q: String) {
    var a by mutableStateOf<String?>(null)
    var err by mutableStateOf<String?>(null)
}

/** Ask [q] on the side; earlier answered turns go along as history. Nothing reaches the session. */
suspend fun askBtw(api: RelayApi, sessionId: String, turns: SnapshotStateList<BtwTurn>, q: String) {
    val history = turns.mapNotNull { t -> t.a?.let { t.q to it } }
    val t = BtwTurn(q)
    turns += t
    try { t.a = api.btw(sessionId, q, history) }
    catch (e: CancellationException) { throw e }
    catch (e: Exception) {
        t.err = if ((e as? app.relay.data.RelayException)?.code == 404) "This machine's Relay server needs updating for side chat" else e.message ?: "Couldn't get an answer"
    }
}

/** Side chat: quick questions about the session that don't interrupt it or show up in it. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BtwSheet(turns: List<BtwTurn>, onAsk: (String) -> Unit, onDismiss: () -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var input by remember { mutableStateOf("") }
    val list = rememberLazyListState()
    LaunchedEffect(turns.size) { if (turns.isNotEmpty()) list.animateScrollToItem(turns.size - 1) }
    fun send() { val q = input.trim(); if (q.isNotEmpty()) { onAsk(q); input = "" } }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.fillMaxHeight(0.85f).imePadding().padding(start = 20.dp, end = 20.dp, bottom = 16.dp)) {
            Text("Side chat", style = Type.sheetTitle, color = Relay.Ink)
            Text("Ask about this session without interrupting it. Nothing here is added to the chat.", style = Type.small, modifier = Modifier.padding(top = 2.dp, bottom = 12.dp))
            LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                itemsIndexed(turns) { _, t ->
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                            SelectionContainer {
                                Text(t.q, Modifier.fillMaxWidth(0.82f).wrapContentWidth(Alignment.End).clip(RoundedCornerShape(16.dp))
                                    .background(Relay.Bubble).padding(horizontal = 12.dp, vertical = 8.dp), style = Type.bubble)
                            }
                        }
                        val a = t.a
                        when {
                            a != null -> Column { SelectionContainer { Markdown(a) }; CopyButton(a, Modifier.offset(x = (-8).dp)) }
                            t.err != null -> Text(t.err!!, style = Type.small.copy(color = Relay.Bad))
                            else -> Text("Thinking…", style = Type.small, modifier = Modifier.alpha(0.8f))
                        }
                    }
                }
            }
            Row(Modifier.fillMaxWidth().padding(top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    input, { input = it }, Modifier.weight(1f),
                    placeholder = { Text("Ask a side question…", style = Type.bubble.copy(color = Relay.Muted)) },
                    textStyle = Type.bubble, shape = RoundedCornerShape(20.dp), maxLines = 5,
                    colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = Relay.Line, unfocusedBorderColor = Relay.Line, cursorColor = Relay.Rust),
                )
                Spacer(Modifier.width(8.dp))
                val can = input.isNotBlank()
                Box(Modifier.size(44.dp).clip(CircleShape).background(if (can) Relay.Rust else Relay.Sand)
                    .pressable(enabled = can) { send() }.semantics { contentDescription = "Ask" },
                    contentAlignment = Alignment.Center) { Glyph(G.UP, if (can) Color.White else Relay.Muted, 18.dp) }
            }
        }
    }
}
