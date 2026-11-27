package app.relay.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

@Serializable
data class Session(
    val id: String,
    val cwd: String,
    val title: String,
    val model: String,                       // opus | sonnet | haiku
    @SerialName("permission_mode") val permissionMode: String,
    val status: String,                      // idle | running | error
    @SerialName("created_at") val createdAt: Long,
    @SerialName("updated_at") val updatedAt: Long,
    val live: Boolean = false,
) { val running get() = status == "running" }

@Serializable
data class Dir(val path: String, val parent: String? = null, val dirs: List<String>)

/** One row of the server's append-only events table, or a live-only frame (seq == null). */
@Serializable
data class Event(val seq: Long? = null, val type: String, val data: JsonElement? = null)

data class Option(val key: String, val label: String, val desc: String)

val MODELS = listOf(
    Option("opus", "Opus", "Most capable, for hard multi-step work"),
    Option("sonnet", "Sonnet", "Fast and strong for everyday coding"),
    Option("haiku", "Haiku", "Quickest, for small tasks"),
)
val MODES = listOf(
    Option("acceptEdits", "Auto edits", "Edits apply without asking"),
    Option("plan", "Plan", "Read-only, proposes a plan"),
    Option("default", "Ask", "Unapproved tools are denied until approvals ship"),
)
fun modelLabel(k: String) = MODELS.find { it.key == k }?.label ?: k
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
    data class Note(val text: String, val bad: Boolean = false) : ChatItem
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
