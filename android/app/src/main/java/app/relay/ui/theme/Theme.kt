package app.relay.ui.theme

import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import app.relay.R

/** Palette from the approved mock. */
object Relay {
    val Ivory = Color(0xFFFAF9F5)
    val Ink = Color(0xFF141413)
    val Clay = Color(0xFFD97757)
    val Rust = Color(0xFFB4532F)       // primary buttons, white text
    val RustTint = Color(0xFFFBEAE1)
    val Sand = Color(0xFFEFEDE4)
    val Paper = Color(0xFFF5F3EC)
    val Line = Color(0xFFE8E6DC)
    val LineSoft = Color(0xFFF0EEE6)
    val Muted = Color(0xFF5E5D59)
    val Body = Color(0xFF3D3D3A)
    val Amber = Color(0xFF8A4B12)
    val Ok = Color(0xFF2F6B45)
    val OkTint = Color(0xFFE3EFE6)
    val Bad = Color(0xFFA3361F)
    val BadTint = Color(0xFFF8E1DA)
    val Code = Color(0xFF1F1E1B)
    val Live = Color(0xFF4C9A6A)
    val Offline = Color(0xFFB5B3AA)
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
    val screenTitle = TextStyle(fontFamily = Serif, fontWeight = FontWeight.SemiBold, fontSize = 26.sp, letterSpacing = (-0.2).sp)
    val sheetTitle = TextStyle(fontFamily = Serif, fontWeight = FontWeight.SemiBold, fontSize = 22.sp)
    val sectionLabel = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 12.sp, letterSpacing = 0.7.sp, color = Relay.Muted)
    val rowTitle = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 14.5.sp, color = Relay.Ink)
    val body = TextStyle(fontFamily = Inter, fontSize = 14.sp, color = Relay.Ink)
    val small = TextStyle(fontFamily = Inter, fontSize = 12.5.sp, color = Relay.Muted)
    val path = TextStyle(fontFamily = Mono, fontSize = 11.5.sp, color = Relay.Muted)
    val prose = TextStyle(fontFamily = Serif, fontSize = 16.sp, lineHeight = 24.8.sp, color = Relay.Ink)
    val bubble = TextStyle(fontFamily = Inter, fontSize = 14.5.sp, lineHeight = 21.sp, color = Relay.Ink)
    val code = TextStyle(fontFamily = Mono, fontSize = 11.5.sp, lineHeight = 17.sp)
}

@Composable
fun RelayTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = lightColorScheme(
            primary = Relay.Rust, onPrimary = Color.White, secondary = Relay.Clay,
            background = Relay.Ivory, onBackground = Relay.Ink, surface = Relay.Ivory, onSurface = Relay.Ink,
            surfaceContainerLow = Relay.Ivory, surfaceContainer = Color.White, surfaceVariant = Relay.Sand,
            onSurfaceVariant = Relay.Muted, outline = Relay.Line, outlineVariant = Relay.LineSoft, error = Relay.Bad,
        ),
        typography = Typography(bodyMedium = Type.body, bodyLarge = Type.body.copy(fontSize = 15.sp)),
        content = content,
    )
}
