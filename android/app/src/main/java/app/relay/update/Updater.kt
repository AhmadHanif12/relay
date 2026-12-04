package app.relay.update

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.IntentCompat
import app.relay.BuildConfig
import app.relay.MainActivity
import app.relay.R
import app.relay.data.Machines
import app.relay.data.RelayApi
import app.relay.notify.Notices
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import okhttp3.Request

/**
 * App updates from GitHub releases or a machine's local builds (GET /api/apk): find the newest, then stream it straight into a
 * PackageInstaller session. Android shows its own "Update?" prompt (and, the first time, the
 * "install unknown apps" switch); once Relay has installed itself, Android 12+ can skip the prompt.
 */
object Updater {
    private const val LATEST = "https://api.github.com/repos/AhmadHanif12/relay/releases/latest"
    private const val CH = "updates"
    private const val ID = 4
    const val EXTRA_UPDATE = "update"

    sealed interface State {
        data object Idle : State
        data object Checking : State
        data object Current : State
        data class Ready(val version: String, val url: String, val size: Long, val notes: String) : State
        data class Downloading(val release: Ready, val progress: Float) : State
        data class Installing(val release: Ready) : State
        data class Failed(val message: String, val release: Ready?) : State
    }

    val state = MutableStateFlow<State>(State.Idle)
    val current: String get() = BuildConfig.VERSION_NAME
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    @Serializable private data class Release(val tag_name: String, val body: String = "", val assets: List<Asset> = emptyList())
    @Serializable private data class Asset(val name: String, val browser_download_url: String, val size: Long = 0)

    /** "0.1.10" > "0.1.9". */
    fun newer(a: String, b: String): Boolean {
        val x = a.removePrefix("v").split('.').map { it.toIntOrNull() ?: 0 }
        val y = b.removePrefix("v").split('.').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(x.size, y.size)) {
            val d = x.getOrElse(i) { 0 } - y.getOrElse(i) { 0 }
            if (d != 0) return d > 0
        }
        return false
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("relay", Context.MODE_PRIVATE)

    /** Ask GitHub and every machine (its ~/relay-builds); the newest wins. Leaves a download/install in progress alone. */
    suspend fun check(ctx: Context): State.Ready? {
        if (state.value is State.Downloading || state.value is State.Installing) return null
        state.value = State.Checking
        val github = runCatching {
            val r = withContext(Dispatchers.IO) {
                RelayApi.http.newCall(Request.Builder().url(LATEST).header("Accept", "application/vnd.github+json").build()).execute().use {
                    if (!it.isSuccessful) error("GitHub answered ${it.code}")
                    RelayApi.json.decodeFromString(Release.serializer(), it.body!!.string())
                }
            }
            r.assets.find { it.name == "relay.apk" }?.let { State.Ready(r.tag_name.removePrefix("v"), it.browser_download_url, it.size, r.body) }
        }
        // Offline machines and older servers (no /api/apk) just don't count.
        val local = coroutineScope {
            Machines.list.value.map { m -> async { runCatching { m.api.apk() }.getOrNull()?.let { State.Ready(it.version, m.url.trimEnd('/') + it.url, it.size, "Built on ${m.name}.") } } }.awaitAll()
        }.filterNotNull()
        val e = github.exceptionOrNull()
        if (e != null && local.isEmpty()) {
            state.value = State.Failed("Couldn't check for updates: ${e.message ?: e.javaClass.simpleName}", null); return null
        }
        prefs(ctx).edit().putLong("update_checked", System.currentTimeMillis()).apply()
        val best = (local + listOfNotNull(github.getOrNull())).filter { newer(it.version, current) }
            .fold(null as State.Ready?) { a, b -> if (a == null || newer(b.version, a.version)) b else a }
        state.value = best ?: State.Current
        return best
    }

    /** Check at most every [maxAgeMs]; notify once per version when Relay isn't on screen. */
    suspend fun checkQuietly(ctx: Context, maxAgeMs: Long) {
        if (System.currentTimeMillis() - prefs(ctx).getLong("update_checked", 0) < maxAgeMs) return
        val r = check(ctx) ?: return
        if (Notices.started > 0 || prefs(ctx).getString("update_notified", null) == r.version) return
        prefs(ctx).edit().putString("update_notified", r.version).apply()
        notify(ctx, "Relay ${r.version} is available", "Tap to update")
    }

    fun channel(ctx: Context) = Notices.nm(ctx).createNotificationChannel(NotificationChannel(CH, "App updates", NotificationManager.IMPORTANCE_DEFAULT))

    private fun notify(ctx: Context, title: String, text: String, update: Boolean = true) {
        if (!Notices.permitted(ctx)) return
        channel(ctx)
        val i = Intent(ctx, MainActivity::class.java).putExtra(EXTRA_UPDATE, update).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        @Suppress("MissingPermission")
        Notices.nm(ctx).notify(ID, NotificationCompat.Builder(ctx, CH).setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(title).setContentText(text).setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(ctx, ID, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)).build())
    }

    /** Called after Relay was replaced (any installer): say so, tap opens it. */
    fun updated(ctx: Context) {
        val p = prefs(ctx)
        if (p.getString("update_installing", null) == null) return // replaced some other way (adb, a browser download)
        p.edit().remove("update_installing").apply()
        notify(ctx, "Relay updated to $current", "Tap to open", update = false)
    }

    /** Waiting on the "install unknown apps" switch; [resume] picks the update up when Relay is back on screen. */
    @Volatile private var askedPermission = false

    fun resume(ctx: Context) {
        if (askedPermission && ctx.packageManager.canRequestPackageInstalls()) { askedPermission = false; start(ctx) }
    }

    /** From a notification tap or a button: check if needed, then download and install. */
    fun start(ctx: Context) {
        val app = ctx.applicationContext
        Notices.nm(app).cancel(ID)
        if (!app.packageManager.canRequestPackageInstalls()) {
            // First update: Android needs Relay allowed as an install source. Open that switch; resume() continues.
            askedPermission = true
            ctx.startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, android.net.Uri.parse("package:${app.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        }
        scope.launch {
            val r = when (val s = state.value) {
                is State.Ready -> s
                is State.Failed -> s.release ?: check(app)
                is State.Downloading, is State.Installing -> return@launch
                else -> check(app)
            } ?: return@launch
            install(app, r)
        }
    }

    private suspend fun install(ctx: Context, r: State.Ready) {
        state.value = State.Downloading(r, 0f)
        val pi = ctx.packageManager.packageInstaller
        var id = -1
        try {
            withContext(Dispatchers.IO) {
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    setAppPackageName(ctx.packageName)
                    if (r.size > 0) setSize(r.size)
                    if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
                id = pi.createSession(params)
                pi.openSession(id).use { session ->
                    RelayApi.http.newCall(Request.Builder().url(r.url).build()).execute().use { res ->
                        if (!res.isSuccessful) error("download failed (${res.code})")
                        val body = res.body!!
                        val total = body.contentLength().takeIf { it > 0 } ?: r.size
                        session.openWrite("relay.apk", 0, total.takeIf { it > 0 } ?: -1).use { out ->
                            body.byteStream().use { inp ->
                                val buf = ByteArray(64 * 1024)
                                var done = 0L; var shown = 0f
                                while (true) {
                                    val n = inp.read(buf); if (n < 0) break
                                    out.write(buf, 0, n); done += n
                                    val p = if (total > 0) done.toFloat() / total else 0f
                                    if (p - shown >= 0.01f) { shown = p; state.value = State.Downloading(r, p) }
                                }
                            }
                            session.fsync(out)
                        }
                    }
                    state.value = State.Installing(r)
                    prefs(ctx).edit().putString("update_installing", r.version).commit()
                    val done = Intent(ctx, UpdateReceiver::class.java).setPackage(ctx.packageName)
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                    session.commit(PendingIntent.getBroadcast(ctx, id, done, flags).intentSender)
                }
            }
        } catch (e: Exception) {
            if (id >= 0) runCatching { pi.abandonSession(id) }
            state.value = State.Failed("Update failed: ${e.message ?: e.javaClass.simpleName}", r)
        }
    }

    internal fun finished(ok: Boolean, message: String?) {
        val r = (state.value as? State.Installing)?.release
        state.value = when {
            ok -> State.Current // usually unseen: Android restarts Relay as the new version
            r != null && message == null -> r // cancelled at the prompt: offer it again
            else -> State.Failed("Update failed: ${message ?: "unknown error"}", r)
        }
    }
}

/** PackageInstaller results: shows Android's confirmation when it needs one. */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION ->
                IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
                    ?.let { ctx.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            PackageInstaller.STATUS_SUCCESS -> Updater.finished(true, null)
            PackageInstaller.STATUS_FAILURE_ABORTED -> Updater.finished(false, null)
            else -> Updater.finished(false, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "status $status")
        }
    }
}
