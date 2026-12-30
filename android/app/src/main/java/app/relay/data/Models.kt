package app.relay.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

@Serializable
data class Session(
    val id: String,
    val cwd: String,
    val title: String,
    val model: String,                       // a value from /api/models?agent=
    @SerialName("permission_mode") val permissionMode: String,
    val effort: String? = null,              // null = model default
    @SerialName("compact_window") val compactWindow: String? = null, // null | auto | token count
    val speed: String? = null,               // null = standard, else one of the model's tiers
    val status: String,                      // idle | running | error
    @SerialName("created_at") val createdAt: Long,
    @SerialName("updated_at") val updatedAt: Long,
    val live: Boolean = false,
    @SerialName("parent_id") val parentId: String? = null,
    /** Pending approval ids (GET /api/sessions/:id) or their count (GET /api/sessions). */
    val waiting: JsonElement? = null,
    val snippet: String? = null,             // GET /api/search: the matching chat text, null if only the title matched
    val agent: String = "claude",            // claude | codex
    @SerialName("sdk_session_id") val sdkSessionId: String? = null,
    val resume: String? = "",                // GET /api/sessions/:id: the terminal command that continues it there; null = can't, "" = older server
    val bg: Int = 0,                         // GET /api/sessions: background tasks still running in the live CLI
    val wf: Int = 0,                         // of those, workflows
    val bridge: Bridge? = null,              // open on the computer with Relay's mod connected: prompts sent here run there
    val plan: List<Step>? = null,            // GET /api/sessions/:id: the task list to pin, if any (older than the loaded page)
    val loops: List<Loop> = emptyList(),     // what goes on by itself; empty from an older server
    @SerialName("open_in") val openIn: String? = null, // "desktop app" | "terminal": also open there, that copy won't see these messages // the CLI's own session/thread id, for resuming in a terminal
    @kotlinx.serialization.Transient val machineId: String = "", // set client-side; identity is (machineId, id)
) {
    val running get() = status == "running"
    /** Replying, or a background task (workflow, agent, command) still running after the reply. */
    val busy get() = running || bg > 0
    val key get() = "$machineId/$id"
    val waitingIds get() = (waiting as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
    val waitingCount get() = (waiting as? JsonPrimitive)?.intOrNull ?: waitingIds?.size ?: 0
    /** Title with @mention tokens shown as plain @Title. */
    val label get() = plainMentions(title)
}

/** Work that goes on by itself: a self-paced loop (kind "wakeup"), a scheduled job ("cron") or Codex's goal ("goal").
 *  [state]: waiting | working | paused | blocked | limited | stopping. [at]: its next run, once known; [every]: "Every 5 minutes";
 *  [held]: paused by Relay for a moment, or its wakeup is Relay's to send. */
@Serializable
data class Loop(val id: String, val kind: String, val text: String = "", val every: String? = null, val at: Long? = null, val state: String = "waiting", val held: Boolean = false) {
    val name get() = when (kind) { "goal" -> "Goal"; "wakeup" -> "Loop"; else -> "Scheduled" }
    /** For the session list, while nothing runs. */
    val mark get() = when {
        kind == "wakeup" -> "Loop, runs again by itself"
        kind != "goal" -> "Runs on a schedule"
        state == "working" -> "Working on a goal…"
        state == "paused" -> "Goal paused"
        else -> "Goal stopped"
    }
}

/** GET /api/apk: newest Android build on a machine; [url] is a signed /api/file link. */
@Serializable
data class Apk(val version: String, val url: String, val size: Long = 0)

@Serializable
data class MachineInfo(val name: String, val host: String? = null, val home: String = "", val version: Int = 0)

/** A computer session with Relay's mod connected. surface: terminal | desktop | vscode; away: its approvals come to the phone. */
@Serializable
/** [offline]: open on the computer, its mod not answering right now; prompts wait and run there.
 *  [detached]: the desktop app isn't connected (laptop offline, app closed): prompts wait for it, or Take over.
 *  [held]: since when a Stop there holds the phone's prompts (Claude Code takes none until someone types there).
 *  [oldMod]: it runs an older Relay mod than the one installed (restarted or taken over, it gets the new one).
 *  [lacks]: what its Claude Code can't take from the phone: "plan", "rewind", "midturn" (a prompt waits for the turn's end).
 *  [by]: whose prompt the running turn is: "computer" (typed there) or "phone". */
data class Bridge(val surface: String = "terminal", val running: Boolean = false, val away: Boolean = false, val offline: Boolean = false, val held: Long? = null, val oldMod: Boolean = false, val detached: Boolean = false, val by: String? = null,
                  val lacks: List<String> = emptyList()) {
    val where get() = when (surface) { "desktop" -> "the desktop app"; "vscode" -> "VS Code"; else -> "a terminal" }
}
/** The permission modes, those the computer's Claude Code can't take from the phone greyed out. */
fun modesFor(b: Bridge?, agent: String) = modesOf(agent).map { if (b != null && it.key in b.lacks) it.copy(off = "Not from the phone in ${b.where}") else it }

/** Relay's own updates on one machine (GET /api/update). staged = downloaded, switches over once nothing is running;
 *  managed = false for a source checkout (updated with git, not by Relay). */
@Serializable
data class ServerUpdate(
    val version: String, val managed: Boolean = false, val auto: Boolean = true, val keepAwake: Boolean? = null, val latest: String? = null,
    val available: Boolean = false, val staged: String? = null, val error: String? = null, val installing: Boolean = false,
)

/** A Claude Code or Codex session started outside Relay (terminal, desktop app), from GET /api/outside-sessions. */
@Serializable
data class Outside(val id: String, val title: String, val cwd: String, val source: String,
    @SerialName("updated_at") val updatedAt: Long, val snippet: String? = null, @SerialName("open_in") val openIn: String? = null, val agent: String = "claude")

/** Another computer of the owner on the tailnet (`/api/peers`); it may or may not run Relay. */
@Serializable
data class Peer(val name: String, val url: String, val os: String)

@Serializable
/** [roots]: places to jump to (home + each drive), only sent by Windows machines. */
data class Dir(val path: String, val parent: String? = null, val dirs: List<String>, val roots: List<String> = emptyList(), val files: List<FileEntry> = emptyList())

@Serializable
data class FileEntry(val name: String, val size: Long)

/** One row of the server's append-only events table, or a live-only frame (seq == null). */
@Serializable
data class Event(val seq: Long? = null, val type: String, val data: JsonElement? = null, val before: Long? = null) // before: on relay_caught_up

/** GET /api/sessions/:id/events: an older page of history; [before] is the next cursor, 0 = start reached. */
@Serializable
data class EventPage(val events: List<Event>, val before: Long)

/** A prompt still in the conversation, for the /rewind list; first = the opening one (nothing before it to go back to). */
@Serializable
data class PromptRef(val seq: Long, val text: String, val first: Boolean = false)

@Serializable
data class Command(val name: String, val description: String = "", val argumentHint: String = "", val builtin: Boolean = false)

@Serializable
data class ModelInfo(val value: String, val displayName: String, val description: String = "", val efforts: List<String> = emptyList(), val isDefault: Boolean = false,
    val tiers: List<Tier> = emptyList()) // empty: the model has none, or an older server

/** A faster speed the model offers; [description] says what it costs. */
@Serializable
data class Tier(val id: String, val name: String, val description: String = "")

/** Agents a session can run: key -> label, description. */
val AGENTS = listOf(Option("claude", "Claude Code", "Anthropic"), Option("codex", "Codex", "OpenAI, uses your ChatGPT plan"))

@Serializable
data class ContextCategory(val name: String, val tokens: Long, val kind: String) // used | free | buffer | deferred

@Serializable
data class UsageWindow(val label: String, val used: Int, val resetsAt: String? = null)
@Serializable
data class PlanUsage(val plan: String? = null, val windows: List<UsageWindow> = emptyList())

@Serializable
data class ContextUsage(val totalTokens: Long, val maxTokens: Long, val percentage: Double, val model: String = "", val categories: List<ContextCategory> = emptyList())

/** A titled GFM table, e.g. "MCP Tools" from /context. */
data class Table(val title: String, val header: List<String>, val rows: List<List<String>>)
/** Parsed /context output: the summary plus its detail tables. */
data class ContextReport(val usage: ContextUsage, val details: List<Table>)

data class Option(val key: String, val label: String, val desc: String, val off: String? = null) // off: why it can't be picked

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
        (model?.efforts ?: ALL_EFFORTS).map { Option(it, it.replaceFirstChar(Char::uppercase), if (it == "persistent") "Works for hours or days, sleeping between checks" else "") }
fun effortLabel(e: String?) = e?.replaceFirstChar(Char::uppercase) ?: "Default"

/** "" key = null (standard). */
fun speedOptions(model: ModelInfo?) =
    listOf(Option("", "Standard", "Normal speed and usage")) + model?.tiers.orEmpty().map { Option(it.id, it.name, it.description) }
/** null = standard. Codex's id for Fast is priority. */
fun speedLabel(v: String?) = when (v) { null -> "Standard"; "priority" -> "Fast"; else -> v.replaceFirstChar(Char::uppercase) }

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
    Option("default", "Ask", "Asks you before running tools"),
    Option("auto", "Auto", "A classifier approves safe actions, blocks risky ones"),
    Option("bypassPermissions", "Bypass", "Runs every tool without asking"),
)
/** Codex has its own sandbox and reviewer, so the modes mean something else there. */
private val CODEX_MODES = mapOf(
    "default" to "Asks before most commands. No network, even for commands you allow",
    "acceptEdits" to "Edits the project freely, asks before going outside it. No network unless you allow it",
    "auto" to "Like Auto edits, but Codex's reviewer decides instead of you",
    "plan" to "Read-only. Proposes a plan for you to approve",
)
fun modesOf(agent: String) = if (agent != "codex") MODES else MODES.map { it.copy(desc = CODEX_MODES[it.key] ?: it.desc) }
/** What to call the agent in a sentence. */
fun agentName(agent: String?) = if (agent == "codex") "Codex" else "Claude"
fun modelLabel(k: String) = (RelayApi.lastModels ?: FALLBACK_MODELS).find { it.value == k }?.displayName
    ?: FALLBACK_MODELS.find { it.value == k }?.displayName ?: k
fun modeLabel(k: String) = MODES.find { it.key == k }?.label ?: k

/** Show paths under $HOME as ~/… */
/** Last path segment; handles Windows `\\` paths from a Windows machine too. */
fun baseName(p: String) = p.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifEmpty { p }

fun tilde(path: String, home: String?) = if (home != null && path.startsWith(home)) "~" + path.removePrefix(home) else path

/** Rendered chat rows, derived from events (see ChatStore). */
sealed interface ChatItem {
    /** [images] = upload paths ("/api/uploads/<id>.<ext>"). */
    /** [queued]: sent mid-turn, waiting on the computer until that turn ends (or it joins it). */
    /** [files]: attached on the phone, stored on the computer (path there, name, size). */
    data class User(val text: String, val images: List<String> = emptyList(), val seq: Long? = null, val queued: Boolean = false, val cancelled: Boolean = false, val sent: Boolean = false, val files: List<File> = emptyList()) : ChatItem
    data class Text(val text: String) : ChatItem
    /** Claude's thinking (signature stripped by the server); drawn collapsed. */
    data class Thinking(val text: String) : ChatItem
    /** [changes]: files a Bash call changed (relay_tool_changes); [writes]: its command looks like it writes files. */
    data class Tool(val id: String, val name: String, val summary: String, val inputJson: String, val result: ToolResult?,
                    val changes: TurnChanges? = null, val writes: Boolean = false) : ChatItem {
        val isEdit get() = name in setOf("Edit", "Write", "MultiEdit", "NotebookEdit") || changes != null || writes
    }
    data class Note(val text: String, val bad: Boolean = false, val mono: Boolean = false) : ChatItem
    data class Context(val report: ContextReport) : ChatItem
    /** A sub-session this one started (relay_child); one card per child id, latest status. */
    data class Child(val id: String, val title: String, val status: String, val summary: String) : ChatItem
    /** A file Claude sent with send_file (relay_file): tap to download and open. */
    data class File(val path: String, val name: String, val size: Long) : ChatItem
    /** Auto-delivered report from a sub-session (relay_prompt from=child). */
    data class Report(val title: String, val text: String) : ChatItem
    /** A tool waiting for the phone (relay_approval); [result] from relay_approval_result. */
    data class Approval(
        val id: String, val tool: String, val input: JsonObject, val reason: String?, val blockedPath: String?,
        val canAlways: Boolean, val mcpServer: String?, val result: ApprovalResult?,
    ) : ChatItem
    /** Files one turn changed (relay_changes at [seq]); [done] from relay_changes_done. */
    data class Changes(val seq: Long, val c: TurnChanges, val done: ChangesDone? = null) : ChatItem
    /** relay_checks: CI on a branch pushed from here failed, or passed ([ok]); [sent]: Fix it was used (relay_checks_sent). */
    data class Checks(val seq: Long, val branch: String, val sha: String, val pr: Int?, val url: String, val ok: Boolean, val failed: List<String>, val sent: Boolean = false) : ChatItem
    /** The desktop app's next-step box (wrap_up); [open] = no prompt since, so its buttons still answer. */
    data class Next(val recap: String, val ask: String, val actions: List<String>, val open: Boolean) : ChatItem
    /** A plan limit stopped the turn (relay_limit at [seq]); [resetsAt], [at] in ms. [open] = nothing said since, so it can still
     *  be scheduled. [state] (relay_limit_set): scheduled (goes out [at]; [again] = the one second try) | cancelled | sent. */
    data class Limit(val seq: Long, val resetsAt: Long, val open: Boolean = true, val state: String? = null, val at: Long = 0, val again: Boolean = false) : ChatItem
}
@Serializable
data class Step(val content: String = "", val status: String = "pending", val id: String? = null)
/** What find-in-chat matches against: the words a person reads in the row, or null for rows with none. */
fun ChatItem.findText(): String? = when (this) {
    is ChatItem.User -> text
    is ChatItem.Text -> text
    is ChatItem.Report -> "$title\n$text"
    is ChatItem.Child -> "$title\n$summary"
    is ChatItem.File -> name
    is ChatItem.Note -> text
    is ChatItem.Tool -> summary
    is ChatItem.Next -> "$recap\n$ask"
    else -> null
}

// ---- Changes review, second opinion, previews (see the contract in server/src) ----

/** status A|M|D|R; add/del null = binary; [old] = previous path of a rename. */
@Serializable
data class ChangedFile(val path: String, val status: String, val add: Int? = null, val del: Int? = null, val old: String? = null)
/** relay_changes data: [from]/[to] are tree SHAs of the repo at [root]. */
@Serializable
data class TurnChanges(val root: String, val from: String, val to: String, val files: List<ChangedFile> = emptyList(), val truncated: Boolean = false)
@Serializable
data class ChangesDone(val action: String, val commit: String? = null) // reverted | committed
@Serializable
data class Worktree(val path: String, val branch: String? = null, val current: Boolean = false)
/** GET /api/git: uncommitted changes of the repo holding dir; root null = not a repo. */
@Serializable
data class GitStatus(val root: String? = null, val branch: String? = null, val head: String? = null,
    val worktrees: List<Worktree> = emptyList(), val files: List<ChangedFile> = emptyList(), val truncated: Boolean = false)
/** GET /api/git/push: what a push would do; shown to confirm, and sent back. */
@Serializable
data class PushInfo(val remote: String, val url: String, val branch: String, val head: String, val ahead: Int = 0, val behind: Int = 0,
    val isNew: Boolean = false, val isDefault: Boolean = false)
@Serializable
data class PrChecks(val total: Int = 0, val pending: Int = 0, val failed: List<String> = emptyList())
@Serializable
data class PullRequest(val number: Int, val title: String = "", val url: String = "", val draft: Boolean = false, val base: String = "", val checks: PrChecks = PrChecks())
/** GET /api/git/pr: the branch's open pull request, else what a new one starts from. [isBase]: the branch others merge into. */
@Serializable
data class PrInfo(val pr: PullRequest? = null, val repo: String = "", val bases: List<String> = emptyList(), val title: String = "", val body: String = "", val isBase: Boolean = false)
@Serializable
data class PrMade(val pr: PullRequest, val existing: Boolean = false)
/** GET /api/git/branch: all changes since [base], uncommitted ones too; [from]/[to] are trees for the diffs. */
@Serializable
data class BranchChanges(val base: String, val commits: Int = 0, val from: String, val to: String, val files: List<ChangedFile> = emptyList(), val truncated: Boolean = false)
fun commitsLabel(n: Int) = "$n commit${if (n == 1) "" else "s"}"
fun checksLine(c: PrChecks) = when {
    c.total == 0 -> "No checks yet"
    c.failed.isNotEmpty() -> "${c.failed.size} of ${c.total} checks failed" + if (c.pending > 0) ", ${c.pending} running" else ""
    c.pending > 0 -> "${c.total - c.pending} of ${c.total} checks done"
    else -> "All ${c.total} checks passed"
}
@Serializable internal data class Reverted(val reverted: List<String> = emptyList())
@Serializable internal data class Committed(val commit: String)
@Serializable internal data class PreviewUrl(val url: String)
/** A started sub-session (second opinion). */
@Serializable
data class Started(val id: String, val agent: String = "claude")
@Serializable
data class PreviewPort(val port: Int, val name: String = "")
/** GET /api/previews; [fix] = the one-time setup command when previews aren't set up yet. */
@Serializable
data class Previews(val ports: List<PreviewPort> = emptyList(), val url: String? = null, val error: String? = null, val fix: String? = null)

/** "3 files changed · +12 −4" (binary files count as changed, not in the line totals). */
fun changesLine(files: List<ChangedFile>, truncated: Boolean = false): String {
    val n = if (files.size == 1) "1 file changed" else "${files.size}${if (truncated) "+" else ""} files changed"
    return "$n · +${files.sumOf { it.add ?: 0 }} \u2212${files.sumOf { it.del ?: 0 }}"
}

/** Diff lines from the first hunk on: git's header lines are noise on a phone. Keeps "Binary files differ" and the truncation note. */
fun hunks(diff: String): List<String> {
    val lines = diff.removeSuffix("\n").lines()
    val at = lines.indexOfFirst { it.startsWith("@@") }
    return if (at < 0) lines.filter { it.startsWith("Binary") || it.startsWith("…") } else lines.take(at).filter { it.startsWith("Binary") } + lines.drop(at)
}

/** Line kind in a diff's [hunks]: 1 added, -1 removed, 2 hunk start, 0 context. No headers there: "--- x" is a removed "-- x". */
fun diffKind(line: String) = when {
    line.startsWith("@@") -> 2
    line.startsWith("+") -> 1
    line.startsWith("-") -> -1
    else -> 0
}

/** [text] as rows for a lazy list, marked "- "/"+ " for [kind] -1/1. A very long line is split: one row of 1 MB would stall layout. */
fun codeLines(text: String, kind: Int): List<Pair<Int, String>> {
    val mark = when (kind) { 1 -> "+ "; -1 -> "- "; else -> "" }
    return text.lines().flatMap { l -> if (l.isEmpty()) listOf(mark.ifEmpty { " " }) else l.chunked(2000).mapIndexed { i, c -> if (i == 0) mark + c else c } }.map { kind to it }
}

private val LOCAL_LINK = Regex("^https?://(localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]):(\\d{1,5})([/?][^#]*)?(#.*)?$", RegexOption.IGNORE_CASE)
/** A link to a dev server on the computer: (port, its path+query+fragment as written, "" if none), or null. */
fun localLink(url: String): Pair<Int, String>? {
    val m = LOCAL_LINK.find(url.trim()) ?: return null
    val port = m.groupValues[2].toInt().takeIf { it in 1..65535 } ?: return null
    return port to m.groupValues[3] + m.groupValues[4]
}
/** The preview [base] url ("https://host:p/__relay/<port>") plus the original link's path/query/fragment, no double slash. */
fun previewUrl(base: String, rest: String) = base.trimEnd('/') + rest

data class ApprovalResult(val decision: String, val message: String?, val answers: Map<String, String>?) // allow | always | deny | cancelled
/** [images] = upload paths of images the tool returned (screenshots, image reads). */
data class ToolResult(val text: String, val error: Boolean, val images: List<String> = emptyList())
/** An image ready to send; [key] doubles as its cache key for the local echo. */
class OutImage(val mediaType: String, val bytes: ByteArray, val key: String = "local:" + java.util.UUID.randomUUID())
data class Pending(val id: Long, val text: String, val images: List<OutImage> = emptyList())

private val EXT = mapOf("image/png" to "png", "image/jpeg" to "jpg", "image/gif" to "gif", "image/webp" to "webp")
/** relay_prompt images [{id, media_type}] -> GET paths. */
internal fun uploadPath(id: String, mediaType: String?) = "/api/uploads/$id.${EXT[mediaType] ?: "png"}"


data class ChatState(
    val items: List<ChatItem> = emptyList(),
    val streaming: String = "",              // live text of the assistant message in flight (not persisted)
    val output: Map<String, String> = emptyMap(), // tool call id -> the end of what a running command has printed (not persisted)
    val pending: List<Pending> = emptyList(), // optimistic user bubbles until the server echoes relay_prompt
    val running: Boolean = false,
    val compacting: Boolean = false,         // running turn is a compaction (/compact or auto)
    val connected: Boolean = false,
    val connects: Int = 0,                   // bumps on each (re)connect, for the header dot pulse
    val caughtUp: Boolean = false,           // backlog replayed; later items are live
    val error: String? = null,
    val waiting: Set<String>? = null,       // approval ids the server still holds; null = not fetched yet
    val settingsBump: Int = 0,               // bumps on each live relay_settings (mode/model changed elsewhere)
    val tasks: List<BgTask> = emptyList(),   // background tasks, newest first; refetched on task_* events
    val hasOlder: Boolean = false,           // history before items[0] not loaded yet (see ChatStore.loadOlder)
    val suggestion: String? = null,          // predicted next prompt after the last turn; cleared by the next prompt
    val head: Int = 0,                       // items prepended by loadOlder; index - head is a stable row key
    val loops: List<Loop>? = null,           // newest relay_loops loaded; null = none loaded
    val plan: List<Step>? = null,            // newest relay_plan loaded (empty = finished and moved on); null = none loaded
)

/** Pending = no result and (as far as we know) still held by the server; else it expired on a restart. */
fun ChatItem.Approval.expired(waiting: Set<String>?) = result == null && waiting != null && id !in waiting

/** Put "/name " at the start of [text], replacing a leading /command if there is one. */
/** Adds "/name" after any leading commands ("/a /b rest"), so several skills can be stacked; no-op if already there. */
fun withCommand(text: String, name: String): String {
    if (Regex("(^|\\s)/${Regex.escape(name)}(\\s|$)").containsMatchIn(text)) return text
    val lead = Regex("^(/[^\\s/]+\\s+)*").find(text)?.value.orEmpty()
    return lead + "/$name " + text.drop(lead.length).trimStart()
}

/** The "/query" typed right before [cursor], at the start or after a space (not a path like a/b): the query, or null. */
fun slashQuery(text: String, cursor: Int): String? =
    Regex("(?:^|\\s)/([^\\s/]*)$").find(text.take(cursor.coerceIn(0, text.length)))?.groupValues?.get(1)

/** Puts "/name " in place of the "/query" before [cursor] (or at the cursor if none). Returns the new text and cursor. */
fun insertCommand(text: String, cursor: Int, name: String): Pair<String, Int> {
    val c = cursor.coerceIn(0, text.length)
    val q = slashQuery(text, c)
    val pre = text.take(if (q != null) c - q.length - 1 else c).let { if (it.isEmpty() || it.last().isWhitespace()) it else "$it " }
    val ins = "/$name "
    return (pre + ins + text.drop(c).trimStart()) to (pre.length + ins.length)
}

/** A sessions-list row: [s] at [depth], or (kids != null) the "N sub-sessions" toggle under [s]. */
data class TreeRow(val s: Session, val depth: Int, val kids: List<Session>? = null) {
    val key get() = if (kids != null) "t/${s.key}" else s.key
}
/** Sessions whose parent isn't in [all] (or that have none). */
fun topLevel(all: List<Session>): List<Session> { val ids = all.mapTo(HashSet()) { it.id }; return all.filter { it.parentId == null || it.parentId !in ids } }
/** [all] without the sessions in [keys] and everything under them. */
fun withoutTrees(all: List<Session>, keys: Set<String>): List<Session> {
    if (keys.isEmpty()) return all
    val by = all.associateBy { it.id }
    fun hidden(s: Session): Boolean = s.key in keys || s.parentId?.let(by::get)?.let(::hidden) == true
    return all.filterNot(::hidden)
}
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

// ---- @session mentions: `@[Title](session:<uuid>)` in prompt text ----

val MENTION = Regex("@\\[([^\\]\\n]{1,120})\\]\\(session:([0-9a-f-]{36})\\)")
fun plainMentions(s: String) = s.replace(MENTION, "@$1")

/** Each remembered `@Title` (title -> session id) still in [text] becomes a token. Longest titles first. */
fun encodeMentions(text: String, mentions: Map<String, String>): String {
    val live = mentions.filterKeys { "@$it" in text }
    if (live.isEmpty()) return text
    val alt = live.keys.sortedByDescending { it.length }.joinToString("|") { Regex.escape(it) }
    return Regex("@($alt)").replace(text) { m -> "@[${m.groupValues[1]}](session:${live.getValue(m.groupValues[1])})" }
}

/** The `@query` being typed before [cursor]: (index of @, query), or null. @ must start the text or follow whitespace. */
fun mentionQuery(text: String, cursor: Int): Pair<Int, String>? {
    val before = text.substring(0, cursor.coerceIn(0, text.length))
    val at = before.lastIndexOf('@')
    if (at < 0 || (at > 0 && !before[at - 1].isWhitespace())) return null
    val q = before.substring(at + 1)
    return if (q.any { it.isWhitespace() }) null else at to q
}

/** If [new] is [old] minus one char that fell inside a remembered `@Title`, drop the whole mention: (text, cursor). */
fun backspaceMention(old: String, new: String, titles: Collection<String>): Pair<String, Int>? {
    if (new.length != old.length - 1) return null
    val k = old.indices.firstOrNull { it >= new.length || old[it] != new[it] } ?: return null
    if (old.removeRange(k, k + 1) != new) return null
    for (t in titles) {
        var i = old.indexOf("@$t")
        while (i >= 0) {
            if (k in i until i + t.length + 1) return old.removeRange(i, i + t.length + 1) to i
            i = old.indexOf("@$t", i + 1)
        }
    }
    return null
}

// ---- Background tasks: subagents and run_in_background shells (GET /api/sessions/:id/tasks) ----

@Serializable
data class BgTask(
    val id: String, val toolUseId: String? = null, val description: String = "",
    val type: String? = null,                // local_agent | local_bash | …
    val subagentType: String? = null, val backgrounded: Boolean = false,
    val status: String = "running",          // running | completed | failed | killed | pending | paused
    val summary: String? = null, val error: String? = null, val lastTool: String? = null,
    val tokens: Long? = null, val toolUses: Int? = null, val durationMs: Long? = null,
    val startSeq: Long = 0, val endTime: Long? = null,
    val external: Boolean = false,           // run by a terminal / the desktop app: Relay can watch it, not stop or message it
    val parent: String? = null,              // one agent of this workflow run: shown inside the workflow, not in the list
) {
    val running get() = status == "running" || status == "pending"
    val isWorkflow get() = type == "local_workflow"
    val isAgent get() = type == "local_agent" || subagentType != null
}

@Serializable
data class TaskEntry(val role: String, val text: String = "", val tool: String? = null) // user | assistant | tool | result

/** kind = text (shell output) or transcript (subagent). */
@Serializable
data class TaskOutput(val kind: String, val text: String = "", val entries: List<TaskEntry> = emptyList(), val size: Long = 0, val truncated: Boolean = false)

/** 9_400 -> 9s, 125_000 -> 2m 5s, 3_780_000 -> 1h 3m. */
fun duration(ms: Long): String {
    val s = ms / 1000
    return when { s < 60 -> "${s}s"; s < 3600 -> "${s / 60}m ${s % 60}s"; else -> "${s / 3600}h ${s % 3600 / 60}m" }
}

/** "12 tool uses · 45.8K tokens · 9s" (whatever is known). */
fun taskMeta(t: BgTask) = listOfNotNull(
    t.toolUses?.let { if (it == 1) "1 tool use" else "$it tool uses" },
    t.tokens?.let { "${tokens(it)} tokens" },
    t.durationMs?.let(::duration),
).joinToString(" · ")

/** The progress line under a Task/Agent or background Bash tool card. */
// A command not in the background holds the turn: what's sent meanwhile is read only once it ends.
fun taskLine(t: BgTask): String = if (!t.isAgent && !t.backgrounded && t.running) "Claude is waiting for this to finish"
else if (!t.isAgent) (if (t.backgrounded) "Background · " else "Command · ") + when (t.status) {
    "running", "pending" -> "running"; "completed" -> "done"; "killed" -> "stopped"; else -> t.status
} else when (t.status) {
    "running", "pending" -> listOfNotNull("Running", t.toolUses?.let { if (it == 1) "1 tool use" else "$it tool uses" }, t.lastTool).joinToString(" · ")
    "completed" -> listOfNotNull("Done", t.durationMs?.let(::duration)).joinToString(" · ")
    "failed" -> "Failed"
    "killed" -> "Stopped"
    else -> t.status.replaceFirstChar(Char::uppercase)
}

/** The task a tool card launched, if any. */
fun taskFor(tool: ChatItem.Tool, tasks: List<BgTask>) = tasks.find { it.toolUseId == tool.id }

/** Running first, then newest (server order). */
fun sortTasks(tasks: List<BgTask>) = tasks.filter { it.parent == null }.sortedBy { if (it.running) 0 else 1 }

// ---- One workflow, like Claude Code's /workflows (GET /api/sessions/:id/workflows/:wid) ----

@Serializable
data class WfAgent(
    val id: String, val label: String = "", val status: String = "running", val model: String? = null,
    val lastTool: String? = null, val activity: String? = null, val prompt: String? = null, val result: String? = null,
) {
    val running get() = status == "running"
    /** For the agent's transcript screen (watch only: the SDK can't stop or message one agent of a workflow). */
    fun asTask() = BgTask(id, description = label, type = "local_agent", subagentType = "Workflow agent", status = status, summary = result, external = true)
}

@Serializable data class WfPhase(val title: String, val agents: List<WfAgent> = emptyList())

@Serializable
data class Workflow(
    val id: String, val runId: String? = null, val name: String = "Workflow", val description: String = "", val status: String = "running",
    val external: Boolean = false, val phases: List<WfPhase> = emptyList(), val result: String? = null, val script: String? = null,
    val scriptPath: String? = null, val durationMs: Long? = null, val tokens: Long? = null,
) {
    val running get() = status == "running" || status == "pending"
    val agents get() = phases.flatMap { it.agents }
    /** "2 of 5 agents done · 1m 4s · 75K tokens" */
    val meta get() = listOfNotNull("${agents.count { it.status == "completed" }} of ${agents.size} agents done",
        durationMs?.let(::duration), tokens?.let { "${tokens(it)} tokens" }).joinToString(" · ")
}

private fun plural(n: Int, w: String) = if (n == 1) "1 $w" else "$n ${w}s"

/** Header chip: "1 workflow running", "1 workflow +2" when other things run too, "2 agents running"; nothing running = "N tasks". */
fun chipLabel(all: List<BgTask>): String {
    val tasks = all.filter { it.parent == null }
    val run = tasks.filter { it.running }
    if (run.isEmpty()) return plural(tasks.size, "task")
    val agents = run.count { it.isAgent }
    val flows = run.count { it.isWorkflow }
    // Name the most important thing running (workflow > agent > command): "1 workflow running", or "1 workflow +2" with others.
    val (n, w) = listOf(flows to "workflow", agents to "agent", run.size - agents - flows to "command").first { it.first > 0 }
    val others = run.size - n
    return plural(n, w) + if (others > 0) " +$others" else " running"
}

/** Pill above the composer while agents run: "Explore: Speed up loading" for one, "2 agents running" for more. */
fun agentsLabel(agents: List<BgTask>): String = agents.singleOrNull()
    ?.let { a -> listOfNotNull(a.subagentType.takeIf { a.parent == null }, a.description.ifEmpty { null }).joinToString(": ").ifEmpty { "1 agent running" } }
    ?: if (agents.isEmpty()) "Agent finished" else "${agents.size} agents running" // empty only while the pill animates out

/** The SDK can't message a subagent directly; the main session forwards it with SendMessage. */
fun agentMessage(t: BgTask, text: String) =
    "Message for background agent \"${t.description}\" (id ${t.id}): $text\n\nForward this to that agent with SendMessage (to: \"${t.id}\") and carry on."
