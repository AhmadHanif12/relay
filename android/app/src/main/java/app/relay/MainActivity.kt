package app.relay

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.*
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.IntOffset
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import app.relay.ui.LocalNavScope
import app.relay.ui.LocalSharedScope
import app.relay.ui.chat.ChatScreen
import app.relay.ui.newsession.NewSessionScreen
import app.relay.ui.sessions.SessionsScreen
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.RelayTheme

class MainActivity : ComponentActivity() {
    @OptIn(ExperimentalSharedTransitionApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContent {
            RelayTheme {
                val nav = rememberNavController()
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
                                    SessionsScreen(onOpen = { nav.navigate("chat/$it") }, onNew = { nav.navigate("new") })
                                }
                            }
                            composable("new") {
                                CompositionLocalProvider(LocalNavScope provides this) {
                                    NewSessionScreen(onClose = { nav.popBackStack() },
                                        onStarted = { id -> nav.navigate("chat/$id") { popUpTo("sessions") } })
                                }
                            }
                            composable("chat/{id}") { entry ->
                                CompositionLocalProvider(LocalNavScope provides this) {
                                    ChatScreen(sessionId = entry.arguments!!.getString("id")!!, onBack = { nav.popBackStack() })
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
