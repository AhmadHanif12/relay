package app.relay.data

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
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.atomic.AtomicLong

/**
 * Live view of one session. Opens wss://…/ws/sessions/:id?after=<lastSeq> (first open: ?limit=PAGE, only the
 * newest PAGE drawable events; older pages come from [loadOlder]), replays the backlog, then streams.
 * Reconnects with backoff and on app foreground, resuming from lastSeq so there are no gaps. Frames: persisted events {seq,type,data}; {type:"partial", data:<Anthropic stream event>}
 * (live text deltas, not persisted); {type:"relay_caught_up"}.
 */
// ponytail: all mutable fields are touched on the main thread only (public calls come from UI,
// socket callbacks hop to main via scope.launch).
class ChatStore(private val api: RelayApi, val sessionId: String) {
    private val _state = MutableStateFlow(ChatState())
    val state: StateFlow<ChatState> get() = _state

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val events = mutableListOf<Event>()
    private var lastSeq = 0L
    private var older = 0L     // cursor for /api/sessions/:id/events, 0 = nothing older
    private var paged = false  // the current socket was opened with ?limit, so its relay_caught_up carries the cursor
    private var loadingOlder = false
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
                val s = runCatching { api.session(sessionId) }.getOrNull()
                fallbackRunning = s?.running
                s?.waitingIds?.let { w -> _state.update { it.copy(waiting = w.toSet()) } }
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
    suspend fun send(text: String, images: List<OutImage> = emptyList()) {
        val p = Pending(nextPending.getAndIncrement(), text, images)
        _state.update { it.copy(pending = it.pending + p) }
        try {
            api.prompt(sessionId, text, images)
        } catch (e: Throwable) {
            _state.update { s -> s.copy(pending = s.pending.filter { it.id != p.id }) }
            throw e
        }
    }

    suspend fun interrupt(): Unit = api.interrupt(sessionId)

    /** Refetch which approvals the server still holds (after a reconnect, a new approval, or a 410). */
    fun refreshWaiting() {
        scope.launch {
            val w = runCatching { api.session(sessionId).waitingIds }.getOrNull() ?: return@launch
            _state.update { it.copy(waiting = w.toSet()) }
        }
    }

    private var tasksJob: Job? = null
    /** Refetch the task list, debounced (task_progress events come in bursts). */
    fun refreshTasks(wait: Long = 300) {
        tasksJob?.cancel()
        tasksJob = scope.launch {
            delay(wait)
            val t = runCatching { api.tasks(sessionId) }.getOrNull() ?: return@launch
            _state.update { it.copy(tasks = t) }
        }
    }

    suspend fun stopTask(taskId: String) { api.stopTask(sessionId, taskId); refreshTasks(0) }

    private fun connect() {
        if (!started || ws != null) return
        retry?.cancel()
        // OkHttp maps https:// to wss:// for WebSocket requests.
        if (!_state.value.caughtUp) { events.clear(); lastSeq = 0 } // first page cut short: its cursor comes with relay_caught_up, so redo it
        paged = lastSeq == 0L
        val req = Request.Builder().url("${api.base}/ws/sessions/$sessionId?after=$lastSeq" + if (paged) "&limit=$PAGE" else "").build()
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
            "relay_caught_up" -> {
                if (paged) older = e.before ?: 0
                recompute() // before caughtUp flips: the screen takes items.size at that moment as the live baseline
                _state.update { it.copy(caughtUp = true, hasOlder = older > 0) }; refreshWaiting(); refreshTasks(0)
            }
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
                when (e.type) {
                    "prompt_suggestion" -> _state.update { it.copy(suggestion = e.data.obj.str("suggestion")?.trim()?.ifEmpty { null }) }
                    "relay_prompt" -> _state.update { it.copy(suggestion = null) }
                }
                if (e.type == "relay_settings" && _state.value.caughtUp) _state.update { it.copy(settingsBump = it.settingsBump + 1) }
                if (e.type == "system" && e.data.obj.str("subtype")?.startsWith("task_") == true && _state.value.caughtUp) { refreshTasks(); return }
                if (e.type == "relay_approval" && _state.value.caughtUp) {
                    e.data.obj.str("id")?.let { id -> _state.update { it.copy(waiting = it.waiting.orEmpty() + id) } }
                    refreshWaiting()
                }
                if (_state.value.caughtUp) recompute() // the initial backlog is reduced once, on relay_caught_up
            }
        }
    }

    /** Prepend the next older page of history (call when the list nears its top). No-op while loading or at the start. */
    fun loadOlder() {
        if (older <= 0 || loadingOlder) return
        loadingOlder = true
        scope.launch {
            try {
                // A page can reduce to no new rows (e.g. only tool results); keep going so the trigger isn't stuck.
                val n = _state.value.items.size
                while (older > 0 && _state.value.items.size == n) {
                    val p = runCatching { api.events(sessionId, older, PAGE) }.getOrNull() ?: return@launch
                    val first = events.firstOrNull()?.seq ?: Long.MAX_VALUE
                    events.addAll(0, p.events.filter { (it.seq ?: first) < first })
                    older = p.before
                    recompute(prepended = true)
                    _state.update { it.copy(hasOlder = older > 0) }
                }
            } finally { loadingOlder = false }
        }
    }

    /** Pull in every older page (find-in-chat searches the whole chat), then redraw once. False if a page failed.
     * ponytail: whole history in memory; fine for chats of a few thousand rows, page the search server-side past that. */
    suspend fun loadAll(): Boolean {
        while (loadingOlder) delay(50)
        if (older <= 0) return true
        loadingOlder = true
        try {
            while (older > 0) {
                val p = runCatching { api.events(sessionId, older, 500) }.getOrNull() ?: return false
                val first = events.firstOrNull()?.seq ?: Long.MAX_VALUE
                events.addAll(0, p.events.filter { (it.seq ?: first) < first })
                older = p.before
            }
            return true
        } finally {
            recompute(prepended = true)
            _state.update { it.copy(hasOlder = older > 0) }
            loadingOlder = false
        }
    }

    // Full re-reduce per live event; history is paged (PAGE events at a time), so this stays small.
    // ponytail: [prepended] assumes new rows land in front; a card that moves up (child first seen in the older
    // page) shifts keys by one. Give ChatItem stable ids if that ever shows.
    private fun recompute(prepended: Boolean = false) {
        val status = events.lastOrNull { it.type == "relay_status" }?.data.obj.str("status")
        val running = status?.let { it == "running" } ?: fallbackRunning ?: false
        val items = toItems(events)
        val compacting = running && events.lastOrNull { it.type == "relay_compact" }?.data.obj.str("state") == "running"
        _state.update { it.copy(items = items, running = running, compacting = compacting, head = if (prepended) it.head + items.size - it.items.size else it.head) }
    }

    private companion object {
        const val PAGE = 150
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
    is JsonArray -> c.mapNotNull { b ->
        val o = b.obj
        when {
            o.str("type") == "text" -> o.str("text").orEmpty()
            o.str("type") == "image" && o.str("file") != null -> null // drawn as a thumbnail
            else -> "[${o.str("type")}]"
        }
    }.joinToString("\n")
    else -> c?.toString().orEmpty()
}

private val LOCAL_OUT = Regex("<local-command-(stdout|stderr)>(.*?)</local-command-\\1>", RegexOption.DOT_MATCHES_ALL)

/** {model?, permission_mode?, effort?, compact_window?} -> "Switched to Sonnet · effort high". A present null = model default. */
private fun settingsNote(d: JsonObject?): String? {
    d ?: return null
    val parts = listOfNotNull(
        d.str("model")?.let { "switched to ${modelLabel(it)}" },
        d.str("permission_mode")?.let { "${modeLabel(it)} mode" },
        if ("effort" in d) "effort ${d.str("effort") ?: "default"}" else null,
        if ("compact_window" in d) "auto-compact ${windowLabel(d.str("compact_window"))}" else null,
    )
    return parts.joinToString(" · ").replaceFirstChar(Char::uppercase).ifEmpty { null }
}

// ---- GFM tables and /context output ----

private val TABLE_SEP = Regex("^\\|?\\s*:?-+:?\\s*(\\|\\s*:?-+:?\\s*)*\\|?\\s*$")
/** "| a | b |" -> [a, b]. */
internal fun tableCells(line: String): List<String> = line.trim().removePrefix("|").removeSuffix("|").split('|').map { it.trim() }
/** True if lines[i] is a table header (followed by a |---| separator). */
internal fun isTableStart(lines: List<String>, i: Int) =
    lines[i].trimStart().startsWith("|") && i + 1 < lines.size && TABLE_SEP.matches(lines[i + 1].trim())

/** "30.7k" / "1m" / "~180" / "< 20" -> tokens. */
private fun parseTok(s: String): Long {
    val m = Regex("([\\d.]+)\\s*([kKmM]?)").find(s) ?: return 0
    val v = m.groupValues[1].toDoubleOrNull() ?: return 0
    return (v * when (m.groupValues[2].lowercase()) { "k" -> 1e3; "m" -> 1e6; else -> 1.0 }).toLong()
}

private val CTX_TOKENS = Regex("\\*\\*Tokens:\\*\\*\\s*([^/]+)/\\s*(\\S+)\\s*\\(([\\d.]+)%\\)")
private val CTX_MODEL = Regex("\\*\\*Model:\\*\\*\\s*(\\S+)")

/** Markdown from `/context` -> report, or null if [md] isn't one. */
internal fun parseContext(md: String): ContextReport? {
    if (!md.trimStart().startsWith("## Context Usage")) return null
    val tok = CTX_TOKENS.find(md) ?: return null
    val lines = md.lines()
    val tables = mutableListOf<Table>()
    var title = ""
    var i = 0
    while (i < lines.size) {
        val l = lines[i].trim()
        if (l.startsWith("#")) title = l.trimStart('#').trim()
        if (isTableStart(lines, i)) {
            val header = tableCells(lines[i])
            i += 2
            val rows = mutableListOf<List<String>>()
            while (i < lines.size && lines[i].trimStart().startsWith("|")) rows += tableCells(lines[i++])
            tables += Table(title, header, rows)
            continue
        }
        i++
    }
    val cats = tables.firstOrNull { it.header.firstOrNull() == "Category" }
    val categories = cats?.rows.orEmpty().filter { it.size >= 2 }.map { r ->
        val n = r[0].trim('*', '_', ' ')
        val kind = when {
            "deferred" in n.lowercase() -> "deferred"
            n.equals("Free space", true) -> "free"
            "buffer" in n.lowercase() -> "buffer"
            else -> "used"
        }
        ContextCategory(n, parseTok(r[1]), kind)
    }
    return ContextReport(
        ContextUsage(parseTok(tok.groupValues[1]), parseTok(tok.groupValues[2]), tok.groupValues[3].toDouble(),
            CTX_MODEL.find(md)?.groupValues?.get(1).orEmpty(), categories),
        tables.filter { it !== cats },
    )
}

private val FRIENDLY = mapOf("mcp__relay__start_session" to "Start sub-session", "mcp__relay__message_session" to "Message session",
    "mcp__relay__read_session" to "Read session")
internal fun toolLabel(name: String) = FRIENDLY[name] ?: name
private fun toolSummary(name: String, input: JsonElement?): String {
    when (name) {
        "AskUserQuestion" -> ((input.obj?.get("questions") as? JsonArray)?.firstOrNull().obj.str("question"))?.let { return it }
        "ExitPlanMode" -> input.obj.str("plan")?.lineSequence()?.firstOrNull { it.isNotBlank() }?.trim('#', ' ')?.let { return it }
    }
    val keys = if (name in FRIENDLY) listOf("title", "text", "prompt", "id") else SUMMARY_KEYS
    return keys.firstNotNullOfOrNull { input.obj.str(it) } ?: input.toString()
}

/** The one line a decided approval collapses to. */
internal fun approvalLine(a: ChatItem.Approval): String {
    val r = a.result ?: return ""
    val what = "${toolLabel(a.tool)} ${toolSummary(a.tool, a.input).lineSequence().first()}".trim()
    val msg = r.message?.takeIf { it.isNotBlank() }
    return when (r.decision) {
        "cancelled" -> "Cancelled · $what"
        "elsewhere" -> "Answered on the computer · $what"
        "deny" -> when (a.tool) {
            "AskUserQuestion" -> "Skipped"
            "ExitPlanMode" -> "Kept planning" + (msg?.let { ": $it" } ?: "")
            else -> "Denied" + (msg?.let { ": $it" } ?: " · $what")
        }
        else -> when {
            a.tool == "AskUserQuestion" -> "Answered: " + r.answers.orEmpty().values.joinToString(" · ")
            a.tool == "ExitPlanMode" -> "Plan approved"
            r.decision == "always" -> "Always allowed · $what"
            else -> "Allowed · $what"
        }
    }
}
private val REPORT_TITLE = Regex("^\\[Sub-session \"(.*)\" \\(")

// Task lists: the desktop app's update_plan, the CLI's TaskCreate/TaskUpdate, the SDK's TodoWrite. Drawn as one card, not tool rows.
private val PLAN_TOOLS = setOf("mcp__ccd_turn__update_plan", "TodoWrite", "TaskCreate", "TaskUpdate")
private const val WRAP_UP = "mcp__ccd_turn__wrap_up"
// wrap_up buttons that are desktop-app actions carry no label; these read as a reply. archive/new_session have no chat meaning.
private val APP_ACTIONS = mapOf("commit" to "Commit", "create_pr" to "Create a PR", "merge" to "Merge", "fix_ci" to "Fix CI",
    "address_comments" to "Address the comments", "resolve_conflicts" to "Resolve the conflicts", "verify" to "Verify")

/** Events -> chat rows. Port of web/src/screens/Chat.tsx `toItems`. */
internal fun toItems(events: List<Event>): List<ChatItem> {
    val items = mutableListOf<ChatItem>()
    val tools = HashMap<String, Int>() // tool_use id -> index in items
    val children = HashMap<String, Int>() // child session id -> index of its card
    val approvals = HashMap<String, Int>() // approval id -> index of its card
    val changes = HashMap<Long, Int>() // relay_changes seq -> index of its card
    var planFile: String? = null // last Write to ~/.claude/plans/*, for an ExitPlanMode that arrives without `plan`
    val steps = mutableListOf<Step>() // the current task list, drawn at items[planAt]
    var planAt = -1
    var planOld = false // a prompt came after the card was made
    var taskIds = 0 // the CLI numbers tasks per session
    var next: ChatItem.Next? = null // shown at the end of its turn, like the desktop app's box
    fun flushNext() { next?.let { items += it }; next = null }
    fun planCall(name: String, input: JsonObject?) {
        // A whole new list, or a change after a prompt to a finished list, starts a new card.
        val whole = name == "TodoWrite" || input?.get("items") is JsonArray
        if (planAt < 0 || whole || (planOld && steps.all { it.status == "completed" })) {
            steps.clear()
            if (whole) (input?.get(if (name == "TodoWrite") "todos" else "items") as? JsonArray).orEmpty()
                .forEach { x -> steps += Step(x.obj.str("content").orEmpty(), x.obj.str("status") ?: "pending") }
            planAt = items.size; items += ChatItem.Plan(emptyList()); planOld = false
        }
        fun set(i: Int, status: String) { if (i in steps.indices) steps[i] = steps[i].copy(status = status) }
        if (!whole) when (name) {
            "mcp__ccd_turn__update_plan" -> {
                if ((input?.get("advance") as? JsonPrimitive)?.booleanOrNull == true) {
                    set(steps.indexOfFirst { it.status == "in_progress" }, "completed")
                    set(steps.indexOfFirst { it.status == "pending" }, "in_progress")
                }
                (input?.get("done") as? JsonArray).orEmpty().forEach { n -> (n as? JsonPrimitive)?.intOrNull?.let { set(it - 1, "completed") } }
                (input?.get("start") as? JsonPrimitive)?.intOrNull?.let { set(it - 1, "in_progress") }
            }
            // ponytail: ids counted from TaskCreate calls; read "Task #N created" from the result if the CLI ever skips numbers.
            "TaskCreate" -> steps += Step(input.str("subject").orEmpty(), "pending", (++taskIds).toString())
            "TaskUpdate" -> {
                val i = steps.indexOfFirst { it.id == input.str("taskId") }
                if (i >= 0 && input.str("status") == "deleted") steps.removeAt(i)
                else if (i >= 0) steps[i] = steps[i].copy(status = input.str("status") ?: steps[i].status, content = input.str("subject") ?: steps[i].content)
            }
        }
        items[planAt] = ChatItem.Plan(steps.toList())
    }
    for (e in events) {
        val d = e.data.obj
        if (e.type == "relay_prompt") { next = next?.copy(open = false); flushNext(); planOld = true }
        when (e.type) {
            "relay_prompt" -> {
                val t = d.str("text").orEmpty()
                items += if (d.str("from") == "child") ChatItem.Report(REPORT_TITLE.find(t)?.groupValues?.get(1) ?: "sub-session", t)
                else ChatItem.User(t, (d?.get("images") as? JsonArray).orEmpty().mapNotNull { i ->
                    i.obj.str("id")?.let { uploadPath(it, i.obj.str("media_type")) }
                })
            }
            "relay_child" -> {
                val id = d.str("id") ?: continue
                val i = children[id]
                val old = i?.let { items[it] as ChatItem.Child }
                val c = ChatItem.Child(id, d.str("title") ?: old?.title.orEmpty(), d.str("status") ?: "running",
                    d.str("summary")?.takeIf { it.isNotEmpty() } ?: old?.summary.orEmpty())
                if (i == null) { children[id] = items.size; items += c } else items[i] = c
            }
            "relay_file" -> items += ChatItem.File(d.str("path") ?: continue, d.str("name").orEmpty(), d?.get("size")?.jsonPrimitive?.longOrNull ?: 0)
            "relay_approval" -> {
                val id = d.str("id") ?: continue
                approvals[id] = items.size
                val tool = d.str("tool").orEmpty()
                var input = d?.get("input").obj ?: JsonObject(emptyMap())
                if (tool == "ExitPlanMode" && input.str("plan").isNullOrBlank() && planFile != null) input = JsonObject(input + ("plan" to JsonPrimitive(planFile)))
                items += ChatItem.Approval(id, tool, input, d.str("reason"),
                    d.str("blockedPath"), (d?.get("canAlways") as? JsonPrimitive)?.booleanOrNull == true, d?.get("mcpServer").obj.str("name"), null)
            }
            "relay_approval_result" -> {
                val i = d.str("id")?.let { approvals[it] } ?: continue
                val answers = d?.get("answers").obj?.mapValues { (_, v) -> (v as? JsonPrimitive)?.contentOrNull.orEmpty() }
                items[i] = (items[i] as ChatItem.Approval).copy(result = ApprovalResult(d.str("decision") ?: "allow", d.str("message"), answers))
            }
            "relay_changes" -> {
                val c = runCatching { RelayApi.json.decodeFromJsonElement(TurnChanges.serializer(), d!!) }.getOrNull() ?: continue
                if (c.files.isEmpty()) continue
                changes[e.seq ?: continue] = items.size
                items += ChatItem.Changes(e.seq, c)
            }
            "relay_changes_done" -> {
                val i = (d?.get("seq") as? JsonPrimitive)?.longOrNull?.let { changes[it] } ?: continue
                items[i] = (items[i] as ChatItem.Changes).copy(done = ChangesDone(d.str("action") ?: continue, d.str("commit")))
            }
            "relay_partial_text" -> items += ChatItem.Text(d.str("text").orEmpty())
            "assistant" -> {
                if (!d.str("parent_tool_use_id").isNullOrEmpty()) continue
                val content = d?.get("message").obj?.get("content") as? JsonArray ?: continue
                for (b in content) {
                    val o = b.obj ?: continue
                    when (o.str("type")) {
                        "text" -> o.str("text")?.takeIf { it.isNotBlank() }?.let { t ->
                            items += parseContext(t)?.let { ChatItem.Context(it) } ?: ChatItem.Text(t)
                        }
                        "tool_use" -> {
                            val id = o.str("id").orEmpty()
                            val input = o["input"] ?: JsonObject(emptyMap())
                            val name = o.str("name").orEmpty()
                            if (name == "mcp__relay__send_file") continue // the relay_file card shows it
                            if (name == "TaskList" || name == "TaskGet") continue // reads the list; nothing to draw
                            if (name in PLAN_TOOLS) { planCall(name, input.obj); continue }
                            if (name == WRAP_UP) {
                                if (planAt >= 0) { steps.replaceAll { if (it.status == "in_progress") it.copy(status = "completed") else it }; items[planAt] = ChatItem.Plan(steps.toList()) }
                                val i = input.obj
                                val actions = (i?.get("actions") as? JsonArray).orEmpty().mapNotNull { a -> a.obj.str("action")?.let { APP_ACTIONS[it] } ?: a.obj.str("label") }
                                i.str("ask")?.takeIf { it.isNotBlank() }?.let { next = ChatItem.Next(i.str("recap").orEmpty(), it, actions, open = true) }
                                continue
                            }
                            if (name == "Write" && "/.claude/plans/" in input.obj.str("file_path").orEmpty()) planFile = input.obj.str("content")
                            tools[id] = items.size
                            items += ChatItem.Tool(id, toolLabel(name), toolSummary(name, input), pretty.encodeToString(JsonElement.serializer(), input), null)
                        }
                    }
                }
            }
            "user" -> {
                val raw = d?.get("message").obj?.get("content")
                if (raw is JsonPrimitive) {
                    // Slash command output; other string contents echo the prompt (shown via relay_prompt).
                    LOCAL_OUT.findAll(raw.contentOrNull.orEmpty()).forEach { m ->
                        val t = m.groupValues[2].trim()
                        // "Compacted" is shown by the relay_compact divider instead.
                        if (t.isNotEmpty() && !t.startsWith("Compacted")) items += parseContext(t)?.let { ChatItem.Context(it) } ?: ChatItem.Note(t, bad = m.groupValues[1] == "stderr", mono = true)
                    }
                    continue
                }
                val content = raw as? JsonArray ?: continue
                for (b in content) {
                    val o = b.obj ?: continue
                    if (o.str("type") != "tool_result") continue
                    val i = o.str("tool_use_id")?.let { tools[it] } ?: continue
                    val err = (o["is_error"] as? JsonPrimitive)?.booleanOrNull == true
                    val imgs = (o["content"] as? JsonArray).orEmpty().mapNotNull { c -> c.obj?.takeIf { it.str("type") == "image" }?.str("file")?.let { "/api/uploads/$it" } }
                    items[i] = (items[i] as ChatItem.Tool).copy(result = ToolResult(blockText(o["content"]), err, imgs))
                }
            }
            "result" -> {
                val sub = d.str("subtype")
                if (sub != "success") items += ChatItem.Note(if (sub == "error_during_execution") "Stopped" else "Ended: $sub")
                else if ((d?.get("is_error") as? JsonPrimitive)?.booleanOrNull == true)
                    items += ChatItem.Note(d.str("result")?.ifEmpty { null } ?: "Error", bad = true)
            }
            "relay_error" -> items += ChatItem.Note(d.str("message") ?: "Error", bad = true)
            "relay_settings" -> settingsNote(d)?.let { items += ChatItem.Note(it) }
            "relay_compact" -> when (d.str("state")) {
                "success" -> items += ChatItem.Note("Conversation compacted · earlier messages summarized")
                "failed" -> items += ChatItem.Note("Couldn't compact: ${d.str("error") ?: "unknown error"}", bad = true)
            }
        }
    }
    flushNext()
    return items
}
