package app.relay.ui.chat

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.compose.foundation.Canvas
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp

/**
 * In-app dictation on the phone's speech service, no system dialog. Words stream into the box as they're heard;
 * the recognizer stops itself after a pause, so it's restarted until the user taps stop.
 */
class Dictation(private val ctx: Context, private val onText: (String) -> Unit, private val onError: (String) -> Unit) {
    var listening by mutableStateOf(false); private set
    var level by mutableFloatStateOf(0f); private set
    private var rec: SpeechRecognizer? = null
    private var base = ""

    private fun join(a: String, b: String) = when {
        b.isBlank() -> a
        a.isBlank() -> b.replaceFirstChar { it.uppercase() }
        else -> a.trimEnd() + " " + b
    }

    private val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) { level = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f) }
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() { level = 0f }
        override fun onEvent(eventType: Int, params: Bundle?) {}
        override fun onPartialResults(r: Bundle?) { heard(r)?.let { onText(join(base, it)) } }
        override fun onResults(r: Bundle?) {
            base = join(base, heard(r).orEmpty()); onText(base)
            next()
        }
        override fun onError(error: Int) {
            when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT, SpeechRecognizer.ERROR_CLIENT -> next()
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> fail("Relay needs microphone access for voice input")
                SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> fail("Voice input needs a connection")
                else -> fail("Voice input stopped (error $error)")
            }
        }
    }

    private fun heard(r: Bundle?) = r?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()

    // Keep going after a pause until stop() is tapped.
    private fun next() { if (listening) rec?.startListening(intent) else release() }

    private fun fail(msg: String) { listening = false; release(); onError(msg) }

    fun start(existing: String) {
        if (!SpeechRecognizer.isRecognitionAvailable(ctx)) return onError("No speech service on this phone")
        base = existing
        rec = SpeechRecognizer.createSpeechRecognizer(ctx).apply { setRecognitionListener(listener); startListening(intent) }
        listening = true
    }

    /** Finish: the last phrase still arrives through onResults. */
    fun stop() { listening = false; level = 0f; rec?.stopListening() }

    fun release() { level = 0f; rec?.destroy(); rec = null }
}

@Composable
fun rememberDictation(onText: (String) -> Unit, onError: (String) -> Unit): Dictation {
    val ctx = LocalContext.current
    val text by rememberUpdatedState(onText)
    val error by rememberUpdatedState(onError)
    val d = remember { Dictation(ctx, { text(it) }, { error(it) }) }
    DisposableEffect(d) { onDispose { d.stop(); d.release() } }
    return d
}

/** Scrolling bars that follow the voice level, newest on the right. */
@Composable
fun VoiceBars(level: Float, color: Color, modifier: Modifier = Modifier) {
    val bars = 14
    val history = remember { mutableStateListOf<Float>().apply { repeat(bars) { add(0f) } } }
    val latest by rememberUpdatedState(level)
    LaunchedEffect(Unit) {
        while (true) {
            kotlinx.coroutines.delay(70)
            history.removeAt(0); history.add(latest)
        }
    }
    Canvas(modifier) {
        val w = 3.dp.toPx(); val gap = (size.width - bars * w) / (bars - 1)
        history.forEachIndexed { i, v ->
            val h = (size.height * (0.12f + 0.88f * v)).coerceAtLeast(w)
            drawRoundRect(color, Offset(i * (w + gap), (size.height - h) / 2), Size(w, h), CornerRadius(w / 2))
        }
    }
}
