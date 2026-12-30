package app.relay.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import java.util.Base64
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okio.source
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * REST client for the Relay server (see server/src/index.ts). All calls are suspend and throw
 * [RelayException] with the server's `error` message on non-2xx.
 *
 * Endpoints: GET /api/sessions, GET /api/sessions/:id, GET /api/fs?path=, GET /api/recent-folders,
 * POST /api/sessions {cwd, model, permission_mode, prompt}, POST /api/sessions/:id/prompt {text, images?, files?}, POST /api/uploads?name= (raw bytes) -> {path}, GET /api/uploads/<id>.<ext>,
 * POST /api/sessions/:id/interrupt, POST /api/sessions/:id/archive, GET /api/commands?cwd=&agent=, GET /api/models,
 * PATCH /api/sessions/:id {title?, model?, permission_mode?, effort?, speed?, compact_window?}, GET /api/sessions/:id/context (409 = CLI not running),
 * GET /api/machine, GET /api/sessions/:id/children, POST /api/sessions/:id/approvals/:aid {decision, always?, message?, answers?, mode?} (410 = gone),
 * GET /api/sessions/:id/tasks, GET …/tasks/:tid/output (404 = none yet), POST …/tasks/:tid/stop (409 = CLI not running),
 * POST /api/sessions/:id/btw {text, history: [{q, a}]} -> {answer} (side chat, never added to the session),
 * GET /api/git?dir=, GET /api/git/diff?dir=&path=[&from=&to=] (text), POST /api/git/commit {dir, message},
 * POST /api/sessions/:id/changes/:seq/revert (409 {conflicts}) | commit {message}, POST /api/sessions/:id/second-opinion {seq?},
 * GET /api/previews, POST /api/previews {port} (409 {fix} = one-time setup missing). One instance per machine base URL ([RelayApi.at]).
 */
/** [fix]: a command that solves it (e.g. tailscale operator); [conflicts]: files edited since (409 on revert). */
class RelayException(message: String, val code: Int = 0, val fix: String? = null, val conflicts: List<String> = emptyList()) : Exception(message)

class RelayApi private constructor(val base: String) {
    companion object {
        internal val json = Json { ignoreUnknownKeys = true }
        /** Shared by REST and the chat WebSocket. */
        internal val http: OkHttpClient = OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build()
        private val probeHttp = http.newBuilder().callTimeout(3, TimeUnit.SECONDS).build()
        /** Side-chat answers can take a while; the default 10s read timeout is too short. */
        private val slowHttp = http.newBuilder().readTimeout(3, TimeUnit.MINUTES).build()
        /** Uploads run as long as they take (no call timeout); only a connection stalled for minutes fails one. */
        private val uploadHttp = slowHttp.newBuilder().writeTimeout(3, TimeUnit.MINUTES).build()
        private val jsonType = "application/json".toMediaType()
        private val empty = JsonObject(emptyMap())
        private val apis = java.util.concurrent.ConcurrentHashMap<String, RelayApi>()
        fun at(base: String): RelayApi = apis.getOrPut(base) { RelayApi(base) }
        /** Last /api/models any machine answered, for labels. */
        // ponytail: one global label cache; machines run the same CLI so labels match.
        @Volatile var lastModels: List<ModelInfo>? = null
            internal set
    }
    @Volatile private var homeDir: String? = null

    suspend fun sessions(): List<Session> = get("/api/sessions")
    suspend fun peers(): List<Peer> = get("/api/peers")
    suspend fun outsideSessions(q: String): List<Outside> = get("/api/outside-sessions?q=${java.net.URLEncoder.encode(q, "UTF-8")}")
    /** Brings an outside session into Relay (or returns the one already brought in). [copy] (Codex): a fork, for one still open elsewhere. */
    suspend fun resumeOutside(id: String, copy: Boolean = false): Session = json.decodeFromString(call("/api/outside-sessions/$id/resume", buildJsonObject { put("copy", copy) }))
    suspend fun prompts(id: String): List<PromptRef> = get("/api/sessions/$id/prompts")
    suspend fun search(q: String): List<Session> = get("/api/search?q=${java.net.URLEncoder.encode(q, "UTF-8")}")
    suspend fun session(id: String): Session = get("/api/sessions/$id")
    /** 3s timeout: used to validate a URL and as the online probe. */
    suspend fun machine(): MachineInfo = json.decodeFromString(call("/api/machine", null, client = probeHttp))
    /** Newest APK in this machine's ~/relay-builds; null = none. 3s timeout: asked of every machine on an update check. */
    suspend fun apk(): Apk? = json.decodeFromString(call("/api/apk", null, client = probeHttp))
    /** null path = $HOME; result.path of that call is the home dir. */
    suspend fun fs(path: String? = null, files: Boolean = false): Dir =
        get("/api/fs?" + listOfNotNull(path?.let { "path=" + URLEncoder.encode(it, "UTF-8").replace("+", "%20") }, "files=1".takeIf { files }).joinToString("&"))
    /** URL to download one file from this machine. */
    fun fileUrl(path: String) = "$base/api/file?path=" + URLEncoder.encode(path, "UTF-8").replace("+", "%20")
    suspend fun recentFolders(): List<String> = get("/api/recent-folders")
    suspend fun create(cwd: String, model: String, permissionMode: String, prompt: String, effort: String?, compactWindow: String?, images: List<OutImage> = emptyList(), agent: String = "claude", files: List<String> = emptyList(), speed: String? = null): Session =
        json.decodeFromString(call("/api/sessions", buildJsonObject {
            put("cwd", cwd); put("agent", agent); put("model", model); put("permission_mode", permissionMode); put("prompt", prompt)
            put("effort", effort); put("speed", speed); put("compact_window", compactWindow); images(images); files(files)
        }))
    /** [changes] is a partial {model, permission_mode, effort, speed, compact_window} object; JsonNull = model default. */
    suspend fun patch(id: String, changes: JsonObject): Session = json.decodeFromString(call("/api/sessions/$id", changes, "PATCH"))
    suspend fun commands(cwd: String, agent: String = "claude"): List<Command> = get("/api/commands?agent=$agent&cwd=" + URLEncoder.encode(cwd, "UTF-8").replace("+", "%20"))
    suspend fun context(id: String): ContextUsage = get("/api/sessions/$id/context")
    private val modelCache = java.util.concurrent.ConcurrentHashMap<String, List<ModelInfo>>()
    /** Last successful /api/models for [agent], for labels. */
    fun cachedModels(agent: String = "claude"): List<ModelInfo>? = modelCache[agent]
    /** Plan limits (Claude, or ChatGPT for Codex); empty windows = unknown. */
    suspend fun usage(agent: String = "claude"): PlanUsage = get("/api/usage?agent=$agent")
    suspend fun models(agent: String = "claude"): List<ModelInfo> = modelCache[agent]
        ?: get<List<ModelInfo>>("/api/models?agent=$agent").also { modelCache[agent] = it; if (agent == "claude") lastModels = it }
    /** [stop]: what still runs may be stopped for a /clear (else that's a 409 with fix = "clear"). */
    suspend fun prompt(id: String, text: String, images: List<OutImage> = emptyList(), files: List<String> = emptyList(), stop: Boolean = false) {
        call("/api/sessions/$id/prompt", buildJsonObject { put("text", text); images(images); files(files); if (stop) put("stop", true) }, client = if (stop) slowHttp else http)
    }
    private fun JsonObjectBuilder.files(files: List<String>) {
        if (files.isNotEmpty()) put("files", buildJsonArray { files.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
    }
    /** Stores a file on the computer (any type, <= 2 GB), streamed from [open] (never all in memory); its path there,
     *  for a prompt's files. [size] (-1 = unknown) lets the server refuse up front; [progress] gets bytes sent so far. */
    suspend fun upload(name: String, size: Long, progress: (Long) -> Unit = {}, open: () -> java.io.InputStream): String = withContext(Dispatchers.IO) {
        val body = object : okhttp3.RequestBody() {
            override fun contentType() = "application/octet-stream".toMediaType()
            override fun writeTo(sink: okio.BufferedSink) {
                open().use { input ->
                    val buf = ByteArray(256 * 1024)
                    var sent = 0L
                    while (true) { val n = input.read(buf); if (n < 0) break; sink.write(buf, 0, n); sent += n; progress(sent) }
                }
            }
        }
        val url = "$base/api/uploads?name=" + URLEncoder.encode(name, "UTF-8").replace("+", "%20") + (if (size >= 0) "&size=$size" else "")
        uploadHttp.newCall(Request.Builder().url(url).post(body).build()).execute().use { r ->
            val text = r.body?.string().orEmpty()
            if (!r.isSuccessful) throw RelayException(if (r.code == 413) "$name is over 2 GB" else runCatching { json.parseToJsonElement(text).jsonObject["error"]?.jsonPrimitive?.contentOrNull }.getOrNull() ?: "HTTP ${r.code}", r.code)
            json.parseToJsonElement(text).jsonObject["path"]!!.jsonPrimitive.content
        }
    }
    private fun JsonObjectBuilder.images(images: List<OutImage>) {
        if (images.isNotEmpty()) put("images", buildJsonArray {
            images.forEach { i -> addJsonObject { put("media_type", i.mediaType); put("data", Base64.getEncoder().encodeToString(i.bytes)) } }
        })
    }
    /** Raw bytes of an upload path (immutable; callers cache). */
    suspend fun bytes(path: String): ByteArray = withContext(Dispatchers.IO) {
        http.newCall(Request.Builder().url(base + path).build()).execute().use { r ->
            if (!r.isSuccessful) throw RelayException("HTTP ${r.code}", r.code)
            r.body!!.bytes()
        }
    }
    /** Back to just before the prompt at [seq]; [code]: the files Claude edited too. The prompt's text, and the files put back. */
    suspend fun rewind(id: String, seq: Long, code: Boolean): Pair<String, Int?> =
        json.parseToJsonElement(call("/api/sessions/$id/rewind", buildJsonObject { put("seq", seq); put("code", code) }, client = slowHttp)).jsonObject.let {
            it["text"]?.jsonPrimitive?.contentOrNull.orEmpty() to (it["files"] as? kotlinx.serialization.json.JsonArray)?.size
        }
    suspend fun answer(id: String, approvalId: String, body: JsonObject) { call("/api/sessions/$id/approvals/$approvalId", body) }
    /** Side question answered from a fork of the transcript; [history] = earlier (question, answer) pairs. */
    suspend fun btw(id: String, text: String, history: List<Pair<String, String>>): String =
        json.parseToJsonElement(call("/api/sessions/$id/btw", buildJsonObject {
            put("text", text)
            put("history", buildJsonArray { history.forEach { (q, a) -> addJsonObject { put("q", q); put("a", a) } } })
        }, client = slowHttp)).jsonObject["answer"]?.jsonPrimitive?.contentOrNull.orEmpty()
    suspend fun interrupt(id: String) { call("/api/sessions/$id/interrupt", empty) }
    /** Held by a Stop on the computer: close Claude Code there and run the waiting prompts here. */
    suspend fun takeOver(id: String) { call("/api/sessions/$id/takeover", empty, client = slowHttp) }
    /** A prompt still waiting for the computer, taken back (409 once it's there). */
    suspend fun cancelQueued(id: String, seq: Long) { call("/api/sessions/$id/queued/$seq", null, "DELETE") }
    /** Carry on by itself once the plan limit (the relay_limit event at [seq]) resets, or not after all. */
    suspend fun continueAtReset(id: String, seq: Long) { call("/api/sessions/$id/limit/$seq", empty) }
    suspend fun cancelContinue(id: String) { call("/api/sessions/$id/limit", null, "DELETE") }
    /** [what]: stop | pause | resume, for one of what goes on by itself; only a goal can be paused. */
    suspend fun loop(id: String, loop: String, what: String) { call("/api/sessions/$id/loops/$loop/$what", empty) }
    /** Puts the session's resume command on the computer's clipboard too. */
    suspend fun copyResume(id: String) { call("/api/sessions/$id/copy-resume", empty) }
    suspend fun archive(id: String) { call("/api/sessions/$id/archive", empty) }
    /** Deletes the session and its sub-sessions for good, with their images. */
    suspend fun delete(id: String) { call("/api/sessions/$id", null, "DELETE") }
    suspend fun tasks(id: String): List<BgTask> = get("/api/sessions/$id/tasks")
    suspend fun events(id: String, before: Long, limit: Int): EventPage = get("/api/sessions/$id/events?before=$before&limit=$limit")
    /** null = no output yet (404). */
    suspend fun taskOutput(id: String, taskId: String): TaskOutput? = try { get("/api/sessions/$id/tasks/$taskId/output") }
        catch (e: RelayException) { if (e.code == 404) null else throw e }
    /** 409 = the session's CLI isn't running. */
    suspend fun stopTask(id: String, taskId: String) { call("/api/sessions/$id/tasks/$taskId/stop", empty) }
    suspend fun workflow(id: String, wid: String): Workflow = get("/api/sessions/$id/workflows/$wid")
    /** Asks the session to relaunch the run; finished agents come back from cache. 409 = still running / files gone. */
    suspend fun resumeWorkflow(id: String, wid: String) { call("/api/sessions/$id/workflows/$wid/resume", empty) }
    suspend fun serverUpdate(): ServerUpdate = get("/api/update")
    suspend fun checkUpdate(): ServerUpdate = json.decodeFromString(call("/api/update/check", empty))
    suspend fun applyUpdate(): ServerUpdate = json.decodeFromString(call("/api/update/apply", empty))
    suspend fun setAutoUpdate(on: Boolean): ServerUpdate = json.decodeFromString(call("/api/update", buildJsonObject { put("auto", on) }, "PUT"))
    suspend fun setKeepAwake(on: Boolean): ServerUpdate = json.decodeFromString(call("/api/update", buildJsonObject { put("keepAwake", on) }, "PUT"))
    // ---- Changes, second opinion, previews ----
    private fun q(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")
    suspend fun git(dir: String): GitStatus = get("/api/git?dir=" + q(dir))
    /** Unified diff of one file: between two turn trees, or working tree vs HEAD when [from]/[to] are null. */
    suspend fun diff(dir: String, path: String, from: String? = null, to: String? = null): String =
        call("/api/git/diff?dir=${q(dir)}&path=${q(path)}" + if (from != null && to != null) "&from=$from&to=$to" else "", null)
    /** Paths restored; 409 = files edited since, see [RelayException.conflicts]. */
    suspend fun revertChanges(id: String, seq: Long): List<String> =
        json.decodeFromString<Reverted>(call("/api/sessions/$id/changes/$seq/revert", empty)).reverted
    suspend fun commitChanges(id: String, seq: Long, message: String): String =
        json.decodeFromString<Committed>(call("/api/sessions/$id/changes/$seq/commit", buildJsonObject { put("message", message) })).commit
    suspend fun commitAll(dir: String, message: String): String =
        json.decodeFromString<Committed>(call("/api/git/commit", buildJsonObject { put("dir", dir); put("message", message) })).commit
    // slowHttp: these ask GitHub or push, with the user's hooks.
    suspend fun pushInfo(dir: String): PushInfo = json.decodeFromString(call("/api/git/push?dir=" + q(dir), null, client = slowHttp))
    suspend fun prInfo(dir: String): PrInfo = json.decodeFromString(call("/api/git/pr?dir=" + q(dir), null, client = slowHttp))
    suspend fun branchChanges(dir: String, base: String?): BranchChanges =
        json.decodeFromString(call("/api/git/branch?dir=" + q(dir) + (base?.let { "&base=" + q(it) } ?: ""), null, client = slowHttp))
    /** Pushes what [p] showed; refused when it's no longer so. */
    suspend fun push(dir: String, session: String, p: PushInfo) {
        call("/api/git/push", buildJsonObject { put("dir", dir); put("session", session); put("remote", p.remote); put("url", p.url); put("branch", p.branch); put("head", p.head) }, client = slowHttp)
    }
    suspend fun createPr(dir: String, session: String, p: PushInfo, base: String, title: String, body: String, draft: Boolean): PrMade =
        json.decodeFromString(call("/api/git/pr", buildJsonObject {
            put("dir", dir); put("session", session); put("branch", p.branch); put("head", p.head); put("base", base); put("title", title); put("body", body); put("draft", draft)
        }, client = slowHttp))
    /** Sends the failing checks and their logs to the session as a prompt. */
    suspend fun fixChecks(id: String, seq: Long) { call("/api/sessions/$id/checks/$seq/fix", empty, client = slowHttp) }
    suspend fun secondOpinion(id: String, seq: Long? = null): Started =
        json.decodeFromString(call("/api/sessions/$id/second-opinion", buildJsonObject { if (seq != null) put("seq", seq) }))
    suspend fun previews(): Previews = get("/api/previews")
    /** Private https URL for [port]; 409 = one-time setup missing, see [RelayException.fix]. */
    suspend fun openPreview(port: Int): String =
        json.decodeFromString<PreviewUrl>(call("/api/previews", buildJsonObject { put("port", port) })).url

    /** $HOME, cached after first fetch. */
    suspend fun home(): String = homeDir ?: fs().path.also { homeDir = it }

    private suspend inline fun <reified T> get(path: String): T = json.decodeFromString(call(path, null))

    /** GET when [body] is null, else [method] (POST) it as JSON. Returns the raw response body. */
    // ponytail: blocking execute() on IO, not cancellable mid-flight; switch to enqueue if that matters.
    private suspend fun call(path: String, body: JsonElement?, method: String = "POST", client: OkHttpClient = http): String = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(base + path)
        if (body != null) req.method(method, body.toString().toRequestBody(jsonType)) else if (method != "POST") req.method(method, null)
        client.newCall(req.build()).execute().use { r ->
            val text = r.body?.string().orEmpty()
            if (!r.isSuccessful) {
                val o = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull()
                val err = o?.get("error")?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }
                val fix = o?.get("fix")?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }
                val conflicts = runCatching { o?.get("conflicts")?.jsonArray?.map { it.jsonPrimitive.content } }.getOrNull().orEmpty()
                throw RelayException(err ?: r.message.ifEmpty { "HTTP ${r.code}" }, r.code, fix, conflicts)
            }
            text
        }
    }
}
