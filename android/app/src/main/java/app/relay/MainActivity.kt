package app.relay

import app.relay.update.Updater
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import java.util.Locale
import android.os.Build
import android.os.Bundle
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import app.relay.notify.Notices
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.SystemBarStyle
import androidx.compose.runtime.DisposableEffect
import app.relay.ui.theme.Appearance
import androidx.compose.animation.*
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.IntOffset
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.navArgument
import androidx.navigation.compose.rememberNavController
import app.relay.ui.LocalNavScope
import app.relay.ui.LocalSharedScope
import app.relay.data.Machines
import app.relay.ui.chat.ChatScreen
import app.relay.ui.machines.MachinesScreen
import app.relay.ui.newsession.NewSessionScreen
import app.relay.ui.sessions.SessionsScreen
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.RelayTheme

class MainActivity : ComponentActivity() {
    private val askNotify = registerForActivityResult(ActivityResultContracts.RequestPermission()) { Notices.sync(this) }

    // English, left-to-right everywhere: an Urdu/Arabic phone must not mirror the layout or change number and date formats.
    override fun attachBaseContext(base: Context) {
        Locale.setDefault(Locale.US)
        val c = Configuration(base.resources.configuration).apply { setLocale(Locale.US); setLayoutDirection(Locale.US) }
        super.attachBaseContext(base.createConfigurationContext(c))
    }

    override fun onStart() { super.onStart(); Notices.started++ }
    override fun onStop() { Notices.started--; super.onStop() }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); openFrom(intent) }
    override fun onResume() {
        super.onResume()
        Updater.resume(this)
        lifecycleScope.launch { Updater.checkQuietly(this@MainActivity, 60 * 60 * 1000L) }
    }
    private fun openFrom(i: Intent?) {
        if (runCatching { i?.getBooleanExtra(Updater.EXTRA_UPDATE, false) }.getOrNull() == true) {
            i!!.removeExtra(Updater.EXTRA_UPDATE); Updater.start(this); return
        }
        // Exported activity: ignore extras that don't name a saved machine and a UUID session.
        val m = runCatching { i?.getStringExtra(Notices.EXTRA_MACHINE) }.getOrNull() ?: return
        i!!.removeExtra(Notices.EXTRA_MACHINE)
        val s = runCatching { i.getStringExtra(Notices.EXTRA_SESSION) }.getOrNull()
        if (Machines.find(m) == null || !Notices.isSessionId(s)) return
        Notices.open.value = m to s!!
    }

    @OptIn(ExperimentalSharedTransitionApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        Machines.init(applicationContext)
        Appearance.init(applicationContext)
        Notices.channels(this)
        Updater.channel(this)
        if (savedInstanceState == null) openFrom(intent)
        val prefs = getSharedPreferences("relay", MODE_PRIVATE)
        if (Build.VERSION.SDK_INT >= 33 && !Notices.permitted(this) && !prefs.getBoolean("asked_notify", false)) {
            prefs.edit().putBoolean("asked_notify", true).apply()
            askNotify.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else Notices.sync(this)
        setContent {
            RelayTheme {
                val dark = Relay.dark
                DisposableEffect(dark) {
                    val bar = SystemBarStyle.auto(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT) { dark }
                    enableEdgeToEdge(bar, bar)
                    onDispose {}
                }
                val nav = rememberNavController()
                val open by Notices.open.collectAsState()
                LaunchedEffect(open) {
                    val (m, id) = open ?: return@LaunchedEffect
                    Notices.open.value = null
                    val cur = nav.currentBackStackEntry?.arguments
                    if (cur?.getString("machine") != m || cur.getString("id") != id) nav.navigate("chat/$m/$id")
                }
                // Push slides in from the right over a parallaxed screen; pop reverses. Springs, not tweens.
                val push = slideInHorizontally(Motion.snappy<IntOffset>()) { it } togetherWith slideOutHorizontally(Motion.snappy<IntOffset>()) { -it / 4 } + fadeOut(tween(220), 0.6f)
                SharedTransitionLayout(Modifier.fillMaxSize().background(Relay.Ivory)) {
                    CompositionLocalProvider(LocalSharedScope provides this) {
                        NavHost(nav, startDestination = "sessions",
                            enterTransition = { push.targetContentEnter }, exitTransition = { push.initialContentExit },
                            popEnterTransition = { slideInHorizontally(Motion.snappy()) { -it / 4 } + fadeIn(tween(220), 0.6f) },
                            popExitTransition = { slideOutHorizontally(Motion.snappy()) { it } },
                        ) {
                            composable("sessions") {
                                CompositionLocalProvider(LocalNavScope provides this) {
                                    SessionsScreen(onOpen = { nav.navigate("chat/${it.machineId}/${it.id}") }, onNew = { m, cwd -> nav.navigate(if (m == null) "new" else "new?machine=$m&cwd=${android.net.Uri.encode(cwd)}") },
                                        onMachines = { nav.navigate("machines") }, onResume = { nav.navigate("resume") })
                                }
                            }
                            composable("resume") {
                                app.relay.ui.sessions.ResumeScreen(onBack = { nav.popBackStack() },
                                    onOpen = { m, id -> nav.navigate("chat/$m/$id") { popUpTo("sessions") } })
                            }
                            composable("new?machine={machine}&cwd={cwd}", listOf(
                                navArgument("machine") { nullable = true }, navArgument("cwd") { nullable = true },
                            )) { entry ->
                                CompositionLocalProvider(LocalNavScope provides this) {
                                    NewSessionScreen(entry.arguments?.getString("machine"), entry.arguments?.getString("cwd"), onClose = { nav.popBackStack() },
                                        onStarted = { m, id -> nav.navigate("chat/$m/$id") { popUpTo("sessions") } })
                                }
                            }
                            composable("machines") { MachinesScreen(onBack = { nav.popBackStack() }) }
                            composable("chat/{machine}/{id}") { entry ->
                                val m = entry.arguments!!.getString("machine")!!
                                CompositionLocalProvider(LocalNavScope provides this) {
                                    ChatScreen(m, entry.arguments!!.getString("id")!!, onBack = { nav.popBackStack() },
                                        onOpen = { nav.navigate("chat/$m/$it") },
                                        // Came from the parent's card: go back to it rather than stacking another copy.
                                        onParent = { p -> if (nav.previousBackStackEntry?.arguments?.getString("id") == p) nav.popBackStack() else nav.navigate("chat/$m/$p") })
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
