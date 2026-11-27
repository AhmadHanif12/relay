package app.relay.ui

import androidx.compose.animation.AnimatedVisibilityScope
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.core.*
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.clickable
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.relay.ui.theme.*

/** Clickable with a 0.97 spring press-scale and no ripple. Use on every tappable thing. */
fun Modifier.pressable(enabled: Boolean = true, role: Role = Role.Button, onClick: () -> Unit): Modifier = composed {
    val src = remember { MutableInteractionSource() }
    val pressed by src.collectIsPressedAsState()
    val s by animateFloatAsState(if (pressed) Motion.PRESS_SCALE else 1f, Motion.bouncy(), label = "press")
    this.graphicsLayer { scaleX = s; scaleY = s }
        .clickable(interactionSource = src, indication = null, enabled = enabled, role = role, onClick = onClick)
}

/** White rounded card with hairline border, as in the mock. */
fun Modifier.card(radius: Dp = 16.dp) =
    clip(RoundedCornerShape(radius)).background(Color.White).border(1.dp, Relay.Line, RoundedCornerShape(radius))

@Composable
fun SectionLabel(text: String, modifier: Modifier = Modifier) =
    Text(text.uppercase(), style = Type.sectionLabel, modifier = modifier)

/** Shimmering placeholder block (skeletons, never spinners). */
@Composable
fun Skeleton(modifier: Modifier, radius: Dp = 8.dp) {
    val t = rememberInfiniteTransition(label = "sk")
    val x by t.animateFloat(-1f, 2f, infiniteRepeatable(tween(1300, easing = LinearEasing)), label = "x")
    Box(modifier.clip(RoundedCornerShape(radius)).drawBehind {
        drawRect(Relay.Sand)
        drawRect(Brush.linearGradient(
            listOf(Color.Transparent, Color.White.copy(alpha = 0.55f), Color.Transparent),
            start = Offset(size.width * x - size.width, 0f), end = Offset(size.width * x, size.height)))
    })
}

/** Clay spark glyph from the mock (asterisk of four strokes). */
@Composable
fun Spark(size: Dp = 20.dp, color: Color = Relay.Clay, modifier: Modifier = Modifier) {
    Box(modifier.size(size).drawBehind {
        val w = this.size.width; val c = w / 2; val r = w * 0.375f; val d = r * 0.707f
        val st = w * 0.083f
        drawLine(color, Offset(c, c - r), Offset(c, c + r), st, StrokeCap.Round)
        drawLine(color, Offset(c - r, c), Offset(c + r, c), st, StrokeCap.Round)
        drawLine(color, Offset(c - d, c - d), Offset(c + d, c + d), st, StrokeCap.Round)
        drawLine(color, Offset(c + d, c - d), Offset(c - d, c + d), st, StrokeCap.Round)
    })
}

/** Spinning clay arc around a breathing spark: a live/running session. */
@Composable
fun RunningRing(size: Dp = 36.dp) {
    val t = rememberInfiniteTransition(label = "ring")
    val rot by t.animateFloat(0f, 360f, infiniteRepeatable(tween(1400, easing = LinearEasing)), label = "rot")
    val breathe by t.animateFloat(1f, 0.82f, infiniteRepeatable(tween(700, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "b")
    Box(Modifier.size(size), contentAlignment = Alignment.Center) {
        Box(Modifier.matchParentSize().rotate(rot).drawBehind {
            val st = 2.5.dp.toPx()
            drawArc(Relay.RustTint, 0f, 360f, false, style = Stroke(st), topLeft = Offset(st / 2, st / 2), size = Size(this.size.width - st, this.size.height - st))
            drawArc(Relay.Clay, -90f, 100f, false, style = Stroke(st, cap = StrokeCap.Round), topLeft = Offset(st / 2, st / 2), size = Size(this.size.width - st, this.size.height - st))
        })
        Spark(size * 0.45f, modifier = Modifier.scale(breathe))
    }
}

/** Primary rust button (white text), 52dp tall, full width by default. */
@Composable
fun PrimaryButton(text: String, enabled: Boolean = true, modifier: Modifier = Modifier.fillMaxWidth(), trailing: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    val bg by animateColorAsState(if (enabled) Relay.Rust else Relay.Rust.copy(alpha = 0.45f), label = "bg")
    Row(modifier.height(52.dp).clip(RoundedCornerShape(16.dp)).background(bg).pressable(enabled, onClick = onClick),
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
        Text(text, color = Color.White, fontFamily = Inter, fontSize = 15.sp, fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold)
        if (trailing != null) { Spacer(Modifier.width(8.dp)); trailing() }
    }
}

@Composable
fun rememberHaptics(): (HapticFeedbackType) -> Unit { val h = LocalHapticFeedback.current; return { h.performHapticFeedback(it) } }

// ---- Shared element plumbing (session title flies from its row into the chat header) ----

@OptIn(ExperimentalSharedTransitionApi::class)
val LocalSharedScope = staticCompositionLocalOf<SharedTransitionScope?> { null }
val LocalNavScope = staticCompositionLocalOf<AnimatedVisibilityScope?> { null }

@OptIn(ExperimentalSharedTransitionApi::class)
@Composable
fun Modifier.sharedTitle(sessionId: String): Modifier {
    val shared = LocalSharedScope.current ?: return this
    val nav = LocalNavScope.current ?: return this
    return with(shared) {
        this@sharedTitle.sharedBounds(rememberSharedContentState("title-$sessionId"), nav,
            boundsTransform = { _, _ -> Motion.snappy() }, resizeMode = SharedTransitionScope.ResizeMode.ScaleToBounds())
    }
}
