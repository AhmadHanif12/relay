package app.relay.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

@Serializable
data class Session(
    val id: String,
    val cwd: String,
    val title: String,
    val model: String,                       // a value from /api/models
    @SerialName("permission_mode") val permissionMode: String,
    val effort: String? = null,              // null = model default
    @SerialName("compact_window") val compactWindow: String? = null, // null | auto | token count
    val status: String,                      // idle | running | error
    @SerialName("created_at") val createdAt: Long,
    @SerialName("updated_at") val updatedAt: Long,
    val live: Boolean = false,
    @SerialName("parent_id") val parentId: String? = null,
    @kotlinx.serialization.Transient val machineId: String = "", // set client-side; identity is (machineId, id)
) {
    val running get() = status == "running"
    val key get() = "$machineId/$id"
}

@Serializable
data class MachineInfo(val name: String, val host: String? = null, val home: String = "", val version: Int = 0)

@Serializable
data class Dir(val path: String, val parent: String? = null, val dirs: List<String>)

/** One row of the server's append-only events table, or a live-only frame (seq == null). */
@Serializable
data class Event(val seq: Long? = null, val type: String, val data: JsonElement? = null)

@Serializable
data class Command(val name: String, val description: String = "", val argumentHint: String = "", val builtin: Boolean = false)

@Serializable
data class ModelInfo(val value: String, val displayName: String, val description: String = "", val efforts: List<String> = emptyList())

@Serializable
data class ContextCategory(val name: String, val tokens: Long, val kind: String) // used | free | buffer | deferred

@Serializable
data class ContextUsage(val totalTokens: Long, val maxTokens: Long, val percentage: Double, val model: String = "", val categories: List<ContextCategory> = emptyList())

/** A titled GFM table, e.g. "MCP Tools" from /context. */
data class Table(val title: String, val header: List<String>, val rows: List<List<String>>)
/** Parsed /context output: the summary plus its detail tables. */
data class ContextReport(val usage: ContextUsage, val details: List<Table>)

data class Option(val key: String, val label: String, val desc: String)

private val ALL_EFFORTS = listOf("low", "medium", "high", "xhigh", "max")
/** Used until /api/models answers (or if it fails). */
val FALLBACK_MODELS = listOf(
    ModelInfo("opus", "Opus", "Most capable, for hard multi-step work", ALL_EFFORTS),
    ModelInfo("sonnet", "Sonnet", "Fast and strong for everyday coding", ALL_EFFORTS),
    ModelInfo("haiku", "Haiku", "Quickest, for small tasks", ALL_EFFORTS),
)
fun modelOptions(models: List<ModelInfo>) = models.map { Option(it.value, it.displayName, it.description) }

/** "" key = null (model default). Only levels [model] supports. */
fun effortOptions(model: ModelInfo?) =
    listOf(Option("", "Model default", "Whatever the model normally uses")) +
        (model?.efforts ?: ALL_EFFORTS).map { Option(it, it.replaceFirstChar(Char::uppercase), "") }
fun effortLabel(e: String?) = e?.replaceFirstChar(Char::uppercase) ?: "Default"

val WINDOWS = listOf(
    Option("auto", "Auto", "Compact when the model's window fills"),
    Option("200000", "200K", "Compact at 200K tokens"),
    Option("500000", "500K", "Compact at 500K tokens"),
    Option("1000000", "1M", "Compact at 1M tokens"),
)
fun windowLabel(w: String?): String = WINDOWS.find { it.key == (w ?: "auto") }?.label ?: w?.toLongOrNull()?.let(::tokens) ?: w.orEmpty()

/** 999, 32146 -> 32.1K, 200000 -> 200K, 1500000 -> 1.5M. */
fun tokens(n: Long): String {
    fun one(v: Long, unit: String) = if (v % 10 == 0L) "${v / 10}$unit" else "${v / 10}.${v % 10}$unit" // v in tenths
    return when {
        n >= 1_000_000 -> one((n + 50_000) / 100_000, "M")
        n >= 100_000 -> "${(n + 500) / 1000}K"
        n >= 1_000 -> one((n + 50) / 100, "K")
        else -> "$n"
    }
}
val MODES = listOf(
    Option("acceptEdits", "Auto edits", "Edits apply without asking"),
    Option("plan", "Plan", "Read-only, proposes a plan"),
    Option("default", "Ask", "Unapproved tools are denied until approvals ship"),
    Option("auto", "Auto", "A classifier approves safe actions, blocks risky ones"),
    Option("bypassPermissions", "Bypass", "Runs every tool without asking"),
)
fun modelLabel(k: String) = (RelayApi.lastModels ?: FALLBACK_MODELS).find { it.value == k }?.displayName
    ?: FALLBACK_MODELS.find { it.value == k }?.displayName ?: k
fun modeLabel(k: String) = MODES.find { it.key == k }?.label ?: k

/** Show paths under $HOME as ~/… */
fun tilde(path: String, home: String?) = if (home != null && path.startsWith(home)) "~" + path.removePrefix(home) else path

/** Rendered chat rows, derived from events (see ChatStore). */
sealed interface ChatItem {
    data class User(val text: String) : ChatItem
    data class Text(val text: String) : ChatItem
    data class Tool(val id: String, val name: String, val summary: String, val inputJson: String, val result: ToolResult?) : ChatItem {
        val isEdit get() = name in setOf("Edit", "Write", "MultiEdit", "NotebookEdit")
    }
    data class Note(val text: String, val bad: Boolean = false, val mono: Boolean = false) : ChatItem
    data class Context(val report: ContextReport) : ChatItem
    /** A sub-session this one started (relay_child); one card per child id, latest status. */
    data class Child(val id: String, val title: String, val status: String, val summary: String) : ChatItem
    /** Auto-delivered report from a sub-session (relay_prompt from=child). */
    data class Report(val title: String, val text: String) : ChatItem
}
data class ToolResult(val text: String, val error: Boolean)
data class Pending(val id: Long, val text: String)

data class ChatState(
    val items: List<ChatItem> = emptyList(),
    val streaming: String = "",              // live text of the assistant message in flight (not persisted)
    val pending: List<Pending> = emptyList(), // optimistic user bubbles until the server echoes relay_prompt
    val running: Boolean = false,
    val connected: Boolean = false,
    val connects: Int = 0,                   // bumps on each (re)connect, for the header dot pulse
    val caughtUp: Boolean = false,           // backlog replayed; later items are live
    val error: String? = null,
)

/** Put "/name " at the start of [text], replacing a leading /command if there is one. */
fun withCommand(text: String, name: String): String {
    val rest = if (text.startsWith("/")) text.substringAfter(' ', "") else text
    return "/$name " + rest.trimStart()
}

/** A sessions-list row: [s] at [depth], or (kids != null) the "N sub-sessions" toggle under [s]. */
data class TreeRow(val s: Session, val depth: Int, val kids: List<Session>? = null) {
    val key get() = if (kids != null) "t/${s.key}" else s.key
}
/** Sessions whose parent isn't in [all] (or that have none). */
fun topLevel(all: List<Session>): List<Session> { val ids = all.mapTo(HashSet()) { it.id }; return all.filter { it.parentId == null || it.parentId !in ids } }
/** [tops] with their children nested under a toggle row; a parent's children show only when [open]. */
fun sessionTree(tops: List<Session>, all: List<Session>, open: (Session) -> Boolean): List<TreeRow> {
    val kids = all.groupBy { it.parentId }
    val out = mutableListOf<TreeRow>()
    fun walk(s: Session, d: Int) {
        out += TreeRow(s, d)
        val c = kids[s.id].orEmpty()
        if (c.isEmpty()) return
        out += TreeRow(s, d + 1, c)
        if (open(s)) c.forEach { walk(it, d + 1) }
    }
    tops.forEach { walk(it, 0) }
    return out
}
