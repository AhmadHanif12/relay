package app.relay.data

import app.relay.BuildConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.atomic.AtomicLong

/**
 * Live view of one session. Opens wss://…/ws/sessions/:id?after=<lastSeq>, replays the backlog,
 * then streams. Reconnects with backoff and on app foreground, resuming from lastSeq so there are
 * no gaps. Frames: persisted events {seq,type,data}; {type:"partial", data:<Anthropic stream event>}
 * (live text deltas, not persisted); {type:"relay_caught_up"}.
 */
// ponytail: all mutable fields are touched on the main thread only (public calls come from UI,
// socket callbacks hop to main via scope.launch).
class ChatStore(val sessionId: String) {
    private val _state = MutableStateFlow(ChatState())
    val state: StateFlow<ChatState> get() = _state

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val events = mutableListOf<Event>()
    private var lastSeq = 0L
    private var ws: WebSocket? = null // non-null while connecting or open
    private var retry: Job? = null
    private var started = false
    private var backoff = MIN_BACKOFF
    private var fallbackRunning: Boolean? = null // session.status, used until a relay_status arrives
    private var fetchedStatus = false

    fun start() {
        if (started) return
        started = true
        if (!fetchedStatus) {
            fetchedStatus = true
            scope.launch {
                fallbackRunning = runCatching { RelayApi.session(sessionId).running }.getOrNull()
                recompute()
            }
        }
        connect()
    }

    fun stop() {
        started = false
        retry?.cancel()
        val s = ws; ws = null
        s?.close(1000, null)
        _state.update { it.copy(connected = false, streaming = "") }
    }

    /** Reconnect now if the socket is down (call on app resume). */
    fun poke() {
        if (!started || ws != null) return
        backoff = MIN_BACKOFF
        connect()
    }

    /** Optimistic: adds a Pending bubble immediately, POSTs the prompt, removes the bubble on failure and rethrows. */
    suspend fun send(text: String) {
        val p = Pending(nextPending.getAndIncrement(), text)
        _state.update { it.copy(pending = it.pending + p) }
        try {
            RelayApi.prompt(sessionId, text)
        } catch (e: Throwable) {
            _state.update { s -> s.copy(pending = s.pending.filter { it.id != p.id }) }
            throw e
        }
    }

    suspend fun interrupt(): Unit = RelayApi.interrupt(sessionId)

    private fun connect() {
        if (!started || ws != null) return
        retry?.cancel()
        // OkHttp maps https:// to wss:// for WebSocket requests.
        val req = Request.Builder().url("${BuildConfig.BASE_URL}/ws/sessions/$sessionId?after=$lastSeq").build()
        ws = RelayApi.http.newWebSocket(req, Listener())
    }

    private inner class Listener : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            scope.launch {
                if (ws !== webSocket) return@launch
                backoff = MIN_BACKOFF
                _state.update { it.copy(connected = true, connects = it.connects + 1, error = null) }
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val e = runCatching { RelayApi.json.decodeFromString<Event>(text) }.getOrNull() ?: return
            scope.launch { if (ws === webSocket) onFrame(e) }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, null)
            scope.launch { dropped(webSocket, null) }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            scope.launch { dropped(webSocket, null) }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            scope.launch { dropped(webSocket, t.message ?: "Connection lost") }
        }
    }

    private fun dropped(s: WebSocket, err: String?) {
        if (ws !== s) return
        ws = null
        _state.update { it.copy(connected = false, streaming = "", error = err ?: it.error) }
        retry?.cancel()
        val wait = backoff
        backoff = (backoff * 2).coerceAtMost(MAX_BACKOFF)
        retry = scope.launch { delay(wait); connect() }
    }

    private fun onFrame(e: Event) {
        when (e.type) {
            "relay_caught_up" -> _state.update { it.copy(caughtUp = true) }
            "partial" -> {
                val d = e.data.obj ?: return
                when (d.str("type")) {
                    "message_start" -> _state.update { it.copy(streaming = "") }
                    "content_block_delta" -> {
                        val delta = d["delta"].obj
                        if (delta.str("type") == "text_delta") {
                            val t = delta.str("text").orEmpty()
                            _state.update { it.copy(streaming = it.streaming + t) }
                        }
                    }
                }
            }
            else -> {
                val seq = e.seq ?: return
                if (seq <= lastSeq) return
                events += e
                lastSeq = seq
                val promptText = if (e.type == "relay_prompt") e.data.obj.str("text") else null
                _state.update { s ->
                    val i = if (promptText != null) s.pending.indexOfFirst { it.text == promptText } else -1
                    s.copy(
                        pending = if (i < 0) s.pending else s.pending.filterIndexed { j, _ -> j != i },
                        streaming = if (e.type in RESETS_STREAM) "" else s.streaming,
                    )
                }
                recompute()
            }
        }
    }

    // ponytail: full re-reduce per persisted event, O(n²) over a backlog replay; fine for chat-sized
    // sessions. Batch until relay_caught_up if huge sessions ever stutter.
    private fun recompute() {
        val status = events.lastOrNull { it.type == "relay_status" }?.data.obj.str("status")
        val running = status?.let { it == "running" } ?: fallbackRunning ?: false
        val items = toItems(events)
        _state.update { it.copy(items = items, running = running) }
    }

    private companion object {
        const val MIN_BACKOFF = 1_500L
        const val MAX_BACKOFF = 10_000L
        val RESETS_STREAM = setOf("assistant", "result", "relay_partial_text")
        val nextPending = AtomicLong(1)
    }
}

private val JsonElement?.obj get() = this as? JsonObject
private fun JsonObject?.str(k: String) = (this?.get(k) as? JsonPrimitive)?.contentOrNull

@OptIn(ExperimentalSerializationApi::class)
private val pretty = Json { prettyPrint = true; prettyPrintIndent = "  " }

private val SUMMARY_KEYS = listOf("command", "file_path", "pattern", "url", "query", "description", "prompt")

private fun blockText(c: JsonElement?): String = when (c) {
    is JsonPrimitive -> c.contentOrNull.orEmpty()
    is JsonArray -> c.joinToString("\n") { b ->
        val o = b.obj
        if (o.str("type") == "text") o.str("text").orEmpty() else "[${o.str("type")}]"
    }
    else -> c?.toString().orEmpty()
}

/** Events -> chat rows. Port of web/src/screens/Chat.tsx `toItems`. */
internal fun toItems(events: List<Event>): List<ChatItem> {
    val items = mutableListOf<ChatItem>()
    val tools = HashMap<String, Int>() // tool_use id -> index in items
    for (e in events) {
        val d = e.data.obj
        when (e.type) {
            "relay_prompt" -> items += ChatItem.User(d.str("text").orEmpty())
            "relay_partial_text" -> items += ChatItem.Text(d.str("text").orEmpty())
            "assistant" -> {
                if (!d.str("parent_tool_use_id").isNullOrEmpty()) continue
                val content = d?.get("message").obj?.get("content") as? JsonArray ?: continue
                for (b in content) {
                    val o = b.obj ?: continue
                    when (o.str("type")) {
                        "text" -> o.str("text")?.takeIf { it.isNotBlank() }?.let { items += ChatItem.Text(it) }
                        "tool_use" -> {
                            val id = o.str("id").orEmpty()
                            val input = o["input"] ?: JsonObject(emptyMap())
                            val summary = SUMMARY_KEYS.firstNotNullOfOrNull { input.obj.str(it) } ?: input.toString()
                            tools[id] = items.size
                            items += ChatItem.Tool(id, o.str("name").orEmpty(), summary, pretty.encodeToString(JsonElement.serializer(), input), null)
                        }
                    }
                }
            }
            "user" -> {
                val content = d?.get("message").obj?.get("content") as? JsonArray ?: continue
                for (b in content) {
                    val o = b.obj ?: continue
                    if (o.str("type") != "tool_result") continue
                    val i = o.str("tool_use_id")?.let { tools[it] } ?: continue
                    val err = (o["is_error"] as? JsonPrimitive)?.booleanOrNull == true
                    items[i] = (items[i] as ChatItem.Tool).copy(result = ToolResult(blockText(o["content"]), err))
                }
            }
            "result" -> {
                val sub = d.str("subtype")
                if (sub != "success") items += ChatItem.Note(if (sub == "error_during_execution") "Stopped" else "Ended: $sub")
                else if ((d?.get("is_error") as? JsonPrimitive)?.booleanOrNull == true)
                    items += ChatItem.Note(d.str("result")?.ifEmpty { null } ?: "Error", bad = true)
            }
            "relay_error" -> items += ChatItem.Note(d.str("message") ?: "Error", bad = true)
        }
    }
    return items
}
