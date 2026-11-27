package app.relay.notify

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import app.relay.MainActivity
import app.relay.R
import app.relay.data.Machine
import app.relay.data.Machines
import app.relay.data.RelayApi
import app.relay.data.RelayException
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/** A frame from `/ws/notices`. kind = approval | approval_done | done. */
@Serializable
data class Notice(
    val kind: String, val sessionId: String, val title: String = "Session", val approvalId: String = "",
    val tool: String = "", val summary: String = "", val canAlways: Boolean = false, val simple: Boolean = false,
    val preview: String = "", val error: Boolean = false,
)

/** Settings, foreground tracking, and notification building for background notices. */
object Notices {
    private const val CH_APPROVAL = "approvals"; private const val CH_DONE = "finished"; private const val CH_CONN = "connection"
    internal const val ID_APPROVAL = 1; internal const val ID_DONE = 2; internal const val ID_CONN = 3
    const val EXTRA_MACHINE = "machine"; const val EXTRA_SESSION = "session"

    /** Started activities (onStart/onStop counter in MainActivity). */
    @Volatile var started = 0
    /** "machineId/sessionId" of chats currently composed. */
    val viewing: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()
    /** Chat to open from a notification tap; MainActivity's NavHost consumes it. */
    val open = MutableStateFlow<Pair<String, String>?>(null)

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("relay", Context.MODE_PRIVATE)
    fun background(ctx: Context) = prefs(ctx).getBoolean("notify_bg", true)
    fun finished(ctx: Context) = prefs(ctx).getBoolean("notify_done", true)
    fun setBackground(ctx: Context, on: Boolean) { prefs(ctx).edit().putBoolean("notify_bg", on).apply(); sync(ctx) }
    fun setFinished(ctx: Context, on: Boolean) = prefs(ctx).edit().putBoolean("notify_done", on).apply()
    fun permitted(ctx: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    /** Start or stop the service to match the setting + permission. */
    fun sync(ctx: Context) {
        val i = Intent(ctx, NoticeService::class.java)
        if (background(ctx) && permitted(ctx)) ContextCompat.startForegroundService(ctx, i) else ctx.stopService(i)
    }

    fun channels(ctx: Context) {
        nm(ctx).createNotificationChannels(listOf(
            NotificationChannel(CH_APPROVAL, "Approvals", NotificationManager.IMPORTANCE_HIGH).apply { enableVibration(true) },
            NotificationChannel(CH_DONE, "Finished", NotificationManager.IMPORTANCE_DEFAULT),
            NotificationChannel(CH_CONN, "Connection", NotificationManager.IMPORTANCE_MIN).apply { setShowBadge(false); setSound(null, null) },
        ))
    }

    internal fun nm(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)!!

    private fun openChat(ctx: Context, machineId: String, sessionId: String): PendingIntent {
        val i = Intent(ctx, MainActivity::class.java).putExtra(EXTRA_MACHINE, machineId).putExtra(EXTRA_SESSION, sessionId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return PendingIntent.getActivity(ctx, "$machineId/$sessionId".hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    fun connection(ctx: Context, text: String): Notification =
        NotificationCompat.Builder(ctx, CH_CONN).setSmallIcon(R.drawable.ic_notify).setContentTitle("Relay").setContentText(text)
            .setOngoing(true).setSilent(true).setShowWhen(false).setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)).build()

    fun postApproval(ctx: Context, machineId: String, n: Notice, error: String? = null) {
        val text = if (error != null) "$error\n${n.summary}" else n.summary
        val b = NotificationCompat.Builder(ctx, CH_APPROVAL).setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(n.title).setContentText(text).setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE).setPriority(NotificationCompat.PRIORITY_HIGH)
            .setOnlyAlertOnce(true).setAutoCancel(true).setContentIntent(openChat(ctx, machineId, n.sessionId))
        if (n.simple) {
            fun act(label: String, decision: String) = b.addAction(0, label, PendingIntent.getBroadcast(ctx, "${n.approvalId}/$decision".hashCode(),
                Intent(ctx, NoticeReceiver::class.java).setAction(NoticeReceiver.ANSWER).putExtra("decision", decision)
                    .putExtra(EXTRA_MACHINE, machineId).putExtra("notice", RelayApi.json.encodeToString(Notice.serializer(), n)),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            act("Allow", "allow"); if (n.canAlways) act("Always", "always"); act("Deny", "deny")
        } else b.addAction(0, "Open", openChat(ctx, machineId, n.sessionId))
        post(ctx, n.approvalId, ID_APPROVAL, b.build())
    }

    fun postDone(ctx: Context, machineId: String, n: Notice) {
        val text = if (n.error) "Stopped with an error" else n.preview.ifBlank { "Finished" }
        post(ctx, n.sessionId, ID_DONE, NotificationCompat.Builder(ctx, CH_DONE).setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(n.title).setContentText(text).setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setAutoCancel(true).setContentIntent(openChat(ctx, machineId, n.sessionId)).build())
    }

    @Suppress("MissingPermission") // permitted() checked
    private fun post(ctx: Context, tag: String, id: Int, n: Notification) { if (permitted(ctx)) nm(ctx).notify(tag, id, n) }
}

/** Holds one notices WebSocket per machine while background notifications are on. */
class NoticeService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val conns = mutableMapOf<Pair<String, String>, Conn>() // (machine id, url)
    /** approvalId -> machineId of approval notifications this process posted. */
    private val posted = mutableMapOf<String, String>()
    private var lastNetwork: Network? = null
    private val netCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            scope.launch {
                // A different network: old sockets are likely dead but may not know it yet.
                val switched = lastNetwork != null && lastNetwork != network
                lastNetwork = network
                conns.values.forEach { it.kick(force = switched) }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Machines.init(applicationContext)
        Notices.channels(this)
        ServiceCompat.startForeground(this, Notices.ID_CONN, Notices.connection(this, "Connecting…"),
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING else 0)
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(netCallback)
        scope.launch {
            Machines.list.collect { list ->
                val keys = list.map { it.id to it.url }.toSet()
                conns.keys.filter { it !in keys }.forEach { conns.remove(it)?.close() }
                list.forEach { m -> conns.getOrPut(m.id to m.url) { Conn(m).also { it.connect() } } }
                status()
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_STICKY

    override fun onDestroy() {
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(netCallback) }
        conns.values.forEach { it.close() }
        scope.cancel()
        super.onDestroy()
    }

    private fun status() {
        val n = conns.size
        val text = if (conns.values.all { it.open }) "Watching $n machine${if (n == 1) "" else "s"}" else "Reconnecting…"
        @Suppress("MissingPermission") if (Notices.permitted(this)) Notices.nm(this).notify(Notices.ID_CONN, Notices.connection(this, text))
    }

    private fun onNotice(m: Machine, n: Notice, replayed: MutableSet<String>) {
        when (n.kind) {
            "approval" -> {
                replayed += n.approvalId
                if (n.approvalId in posted) return // replay after reconnect: already shown (or swiped away)
                if (Notices.started > 0 && "${m.id}/${n.sessionId}" in Notices.viewing) return // the in-app card shows it
                posted[n.approvalId] = m.id
                Notices.postApproval(this, m.id, n)
            }
            "approval_done" -> { posted.remove(n.approvalId); Notices.nm(this).cancel(n.approvalId, Notices.ID_APPROVAL) }
            "done" -> if (Notices.started == 0 && Notices.finished(this)) Notices.postDone(this, m.id, n)
        }
    }

    private inner class Conn(val m: Machine) {
        var ws: WebSocket? = null
        var open = false
        var closed = false
        var backoff = MIN
        var retry: Job? = null

        fun connect() {
            if (closed || ws != null) return
            retry?.cancel()
            val replayed = mutableSetOf<String>()
            ws = RelayApi.http.newWebSocket(Request.Builder().url("${m.url}/ws/notices").build(), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    scope.launch {
                        if (ws !== webSocket) return@launch
                        open = true; backoff = MIN; status()
                        // Pending approvals are replayed right after connect; anything we still show that
                        // wasn't replayed was answered while we were offline.
                        delay(3000)
                        if (ws === webSocket) posted.filter { it.value == m.id && it.key !in replayed }.keys.forEach {
                            posted.remove(it); Notices.nm(this@NoticeService).cancel(it, Notices.ID_APPROVAL)
                        }
                    }
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    val n = runCatching { RelayApi.json.decodeFromString(Notice.serializer(), text) }.getOrNull() ?: return
                    scope.launch { if (ws === webSocket) onNotice(m, n, replayed) }
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, null); scope.launch { dropped(webSocket) } }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { scope.launch { dropped(webSocket) } }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { scope.launch { dropped(webSocket) } }
            })
        }

        fun dropped(s: WebSocket) {
            if (ws !== s) return
            ws = null; open = false; status()
            val wait = backoff
            backoff = (backoff * 2).coerceAtMost(MAX)
            retry?.cancel()
            retry = scope.launch { delay(wait); connect() }
        }

        /** Network came back: retry now instead of waiting out the backoff; [force] also drops a live socket. */
        fun kick(force: Boolean) {
            if (force) ws?.let { val s = it; ws = null; open = false; s.cancel() }
            if (ws == null) { backoff = MIN; connect() }
        }

        fun close() { closed = true; retry?.cancel(); ws?.close(1000, null); ws = null }
    }

    private companion object { const val MIN = 2_000L; const val MAX = 60_000L }
}

/** Allow / Always / Deny from an approval notification, and starting the service after boot. */
class NoticeReceiver : BroadcastReceiver() {
    companion object { const val ANSWER = "app.relay.ANSWER" }

    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            if (Notices.background(ctx) && Notices.permitted(ctx)) runCatching { Notices.sync(ctx) }
            return
        }
        if (intent.action != ANSWER) return
        val machineId = intent.getStringExtra(Notices.EXTRA_MACHINE) ?: return
        val n = intent.getStringExtra("notice")?.let { RelayApi.json.decodeFromString(Notice.serializer(), it) } ?: return
        val decision = intent.getStringExtra("decision") ?: return
        Machines.init(ctx.applicationContext)
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                Machines[machineId].api.answer(n.sessionId, n.approvalId, buildJsonObject {
                    put("decision", if (decision == "deny") "deny" else "allow")
                    if (decision == "always") put("always", true)
                })
                Notices.nm(ctx).cancel(n.approvalId, Notices.ID_APPROVAL)
            } catch (e: RelayException) {
                if (e.code == 410) Notices.nm(ctx).cancel(n.approvalId, Notices.ID_APPROVAL)
                else Notices.postApproval(ctx, machineId, n, "Couldn't send: ${e.message}")
            } catch (e: Exception) {
                Notices.postApproval(ctx, machineId, n, "Couldn't send: ${e.message ?: e.javaClass.simpleName}")
            } finally { pending.finish() }
        }
    }
}
