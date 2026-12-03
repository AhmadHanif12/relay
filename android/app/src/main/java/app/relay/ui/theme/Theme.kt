package app.relay.ui.theme

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import app.relay.R

/** Palette from the approved mock; each token flips with [Relay.dark] (set by [RelayTheme]). */
object Relay {
    var dark by mutableStateOf(false)
    /** Dim behind bottom sheets: Material's default is too light against a dark page. */
    val Scrim get() = androidx.compose.ui.graphics.Color.Black.copy(alpha = if (dark) 0.62f else 0.32f)
    private fun c(light: Long, dark: Long) = Color(if (this.dark) dark else light)
    val Ivory get() = c(0xFFFAF9F5, 0xFF1F1E1B)
    val Surface get() = c(0xFFFFFFFF, 0xFF2A2926)   // cards, sheets, rows
    val Ink get() = c(0xFF141413, 0xFFF2F0E8)
    val Clay = Color(0xFFD97757)
    val Rust get() = c(0xFFB4532F, 0xFFC8643F)       // primary buttons, white text
    val RustTint get() = c(0xFFFBEAE1, 0xFF3D2A21)
    val RustText get() = c(0xFFB4532F, 0xFFE08A6B)  // rust text on RustTint
    val RustLine get() = c(0xFFF0C9B4, 0xFF5A3A2C)
    val Sand get() = c(0xFFEFEDE4, 0xFF383732)
    val Bubble get() = c(0xFFEFEDE4, 0xFF34332E)
    val Paper get() = c(0xFFF5F3EC, 0xFF302F2B)
    val Line get() = c(0xFFE8E6DC, 0xFF3B3A35)
    val LineSoft get() = c(0xFFF0EEE6, 0xFF33322E)
    val Faint get() = c(0xFFC9C6BB, 0xFF5E5C56)    // radio rings, unchecked boxes
    val Muted get() = c(0xFF5E5D59, 0xFFA09D94)
    val Body get() = c(0xFF3D3D3A, 0xFFD3D0C6)
    val Amber get() = c(0xFF8A4B12, 0xFFE3A35C)
    val Ok get() = c(0xFF2F6B45, 0xFF7DBA90)
    val AmberTint get() = c(0xFFFDF0DC, 0xFF3A2D1C)
    val OkTint get() = c(0xFFE3EFE6, 0xFF22322A)
    val Bad get() = c(0xFFA3361F, 0xFFE5806A)
    val BadTint get() = c(0xFFF8E1DA, 0xFF3D2420)
    val Code get() = c(0xFF1F1E1B, 0xFF151513)
    val CodeText = Color(0xFFE8E6DC)                 // text on Code (dark in both themes)
    val Live get() = c(0xFF4C9A6A, 0xFF5FB37F)
    val Offline get() = c(0xFFB5B3AA, 0xFF6B6962)
}

/** User override for [Relay.dark]; persisted in SharedPreferences "relay". */
object Appearance {
    val options = listOf("System", "Light", "Dark")
    var mode by mutableStateOf("System")
        private set
    private var prefs: SharedPreferences? = null
    fun init(ctx: Context) {
        prefs = ctx.getSharedPreferences("relay", Context.MODE_PRIVATE)
        mode = prefs!!.getString("appearance", "System")!!
    }
    fun set(m: String) { mode = m; prefs?.edit()?.putString("appearance", m)?.apply() }
}

val Inter = FontFamily(
    Font(R.font.inter_400, FontWeight.Normal),
    Font(R.font.inter_500, FontWeight.Medium),
    Font(R.font.inter_600, FontWeight.SemiBold),
)
val Serif = FontFamily(
    Font(R.font.source_serif_400, FontWeight.Normal),
    Font(R.font.source_serif_600, FontWeight.SemiBold),
)
val Mono = FontFamily(
    Font(R.font.jetbrains_mono_400, FontWeight.Normal),
    Font(R.font.jetbrains_mono_500, FontWeight.Medium),
)

/** Shared motion: springs everywhere, never linear tweens for UI movement. */
object Motion {
    fun <T> snappy() = spring<T>(dampingRatio = 0.82f, stiffness = Spring.StiffnessMediumLow)
    fun <T> soft() = spring<T>(dampingRatio = 0.9f, stiffness = Spring.StiffnessLow)
    fun <T> bouncy() = spring<T>(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMedium)
    const val PRESS_SCALE = 0.97f
}

/** Text styles used across screens (sizes match the mock at 390dp). */
object Type {
    val screenTitle get() = TextStyle(fontFamily = Serif, fontWeight = FontWeight.SemiBold, fontSize = 26.sp, letterSpacing = (-0.2).sp)
    val sheetTitle get() = TextStyle(fontFamily = Serif, fontWeight = FontWeight.SemiBold, fontSize = 22.sp)
    val sectionLabel get() = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 12.sp, letterSpacing = 0.7.sp, color = Relay.Muted)
    val rowTitle get() = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 14.5.sp, color = Relay.Ink)
    val body get() = TextStyle(fontFamily = Inter, fontSize = 14.sp, color = Relay.Ink)
    val small get() = TextStyle(fontFamily = Inter, fontSize = 12.5.sp, color = Relay.Muted)
    val path get() = TextStyle(fontFamily = Mono, fontSize = 11.5.sp, color = Relay.Muted)
    val prose get() = TextStyle(fontFamily = Serif, fontSize = 16.sp, lineHeight = 24.8.sp, color = Relay.Ink)
    val bubble get() = TextStyle(fontFamily = Inter, fontSize = 14.5.sp, lineHeight = 21.sp, color = Relay.Ink)
    val code get() = TextStyle(fontFamily = Mono, fontSize = 11.5.sp, lineHeight = 17.sp)
}

@Composable
fun RelayTheme(content: @Composable () -> Unit) {
    val dark = when (Appearance.mode) { "Light" -> false; "Dark" -> true; else -> isSystemInDarkTheme() }
    Relay.dark = dark // ponytail: plain snapshot write; every Relay.X read below recomposes on flip
    val scheme = if (dark) darkColorScheme() else lightColorScheme()
    CompositionLocalProvider(androidx.compose.ui.platform.LocalLayoutDirection provides androidx.compose.ui.unit.LayoutDirection.Ltr) {
        MaterialTheme(
            colorScheme = scheme.copy(
                primary = Relay.Rust, onPrimary = Color.White, secondary = Relay.Clay,
                background = Relay.Ivory, onBackground = Relay.Ink, surface = Relay.Ivory, onSurface = Relay.Ink,
                surfaceContainerLow = Relay.Ivory, surfaceContainer = Relay.Surface, surfaceContainerHigh = Relay.Surface,
                surfaceVariant = Relay.Sand, onSurfaceVariant = Relay.Muted, outline = Relay.Line, outlineVariant = Relay.LineSoft,
                error = Relay.Bad, surfaceTint = Color.Transparent,
            ),
            typography = Typography(bodyMedium = Type.body, bodyLarge = Type.body.copy(fontSize = 15.sp)),
            content = content,
        )
    }
}
