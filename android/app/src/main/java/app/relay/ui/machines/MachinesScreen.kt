package app.relay.ui.machines

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.draw.scale
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.compose.LifecycleEventEffect
import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import app.relay.notify.Notices
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import app.relay.data.Machine
import app.relay.data.Peer
import androidx.compose.runtime.saveable.rememberSaveable
import app.relay.data.Machines
import app.relay.data.RelayApi
import app.relay.data.ServerUpdate
import app.relay.data.normalizeMachineUrl
import app.relay.ui.*
import app.relay.ui.theme.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val INSTALL = "curl -fsSL https://github.com/AhmadHanif12/relay/releases/latest/download/install.sh | bash"
private const val INSTALL_WIN = "irm https://github.com/AhmadHanif12/relay/releases/latest/download/install.ps1 | iex"

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MachinesScreen(onBack: () -> Unit) {
    val machines by Machines.list.collectAsState()
    val online = remember { mutableStateMapOf<String, Boolean>() } // by url
    val peers = remember { mutableStateMapOf<String, Peer>() } // tailnet computers not added yet, by url
    val hasRelay = remember { mutableStateMapOf<String, Boolean>() } // peer url -> answers as Relay
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                Machines.list.value.map { it.url }.distinct().forEach { u ->
                    launch { online[u] = try { RelayApi.at(u).machine(); true } catch (e: CancellationException) { throw e } catch (e: Exception) { false } }
                    // Ask each machine for the owner's other computers, then see which of them answer as Relay.
                    launch {
                        val found = try { RelayApi.at(u).peers() } catch (e: CancellationException) { throw e } catch (e: Exception) { emptyList() }
                        found.forEach { p ->
                            if (Machines.list.value.any { it.url.equals(p.url, true) }) return@forEach
                            peers[p.url] = p
                            launch { hasRelay[p.url] = try { RelayApi.at(p.url).machine(); true } catch (e: CancellationException) { throw e } catch (e: Exception) { false } }
                        }
                    }
                }
                delay(10_000)
            }
        }
    }
    val scope = rememberCoroutineScope()
    val haptic = rememberHaptics()
    var editing by remember { mutableStateOf<Machine?>(null) }
    var input by remember { mutableStateOf(TextFieldValue()) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun add(typed: String = input.text) {
        val url = normalizeMachineUrl(typed, machines.firstOrNull()?.url) ?: return
        machines.find { it.url == url }?.let { error = "Already added as ${it.name}"; return }
        busy = true; error = null
        scope.launch {
            try {
                val info = RelayApi.at(url).machine()
                Machines.add(info.name.replaceFirstChar(Char::uppercase), url)
                online[url] = true
                input = TextFieldValue()
                peers.remove(url)
                haptic(HapticFeedbackType.LongPress)
            } catch (e: CancellationException) { throw e } catch (e: Exception) {
                error = "Couldn't reach $url: ${e.message ?: e.javaClass.simpleName}"
            }
            busy = false
        }
    }

    Column(Modifier.fillMaxSize().background(Relay.Ivory).imePadding()) {
        Row(Modifier.statusBarsPadding().padding(start = 8.dp, end = 20.dp, top = 12.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(44.dp).clip(CircleShape).pressable(onClick = onBack), contentAlignment = Alignment.Center) {
                Glyph("M15 5L8 12L15 19", Relay.Ink, 22.dp, stroke = 2f)
            }
            Spacer(Modifier.width(4.dp))
            Text("Machines", style = Type.sheetTitle, color = Relay.Ink)
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp).navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (machines.isNotEmpty()) SectionLabel("Your machines")
            Column(Modifier.fillMaxWidth().card().animateContentSize(Motion.snappy())) {
                machines.forEachIndexed { i, m ->
                    key(m.id) {
                        if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                        Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).stagger(i).pressable { editing = m }.padding(horizontal = 14.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Box(Modifier.size(32.dp).clip(RoundedCornerShape(10.dp)).background(accent(m.accent)), contentAlignment = Alignment.Center) {
                                Text(m.name.take(1).uppercase(), color = Color.White, fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                            }
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(m.name, style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(m.url.substringAfter("://"), style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            OnlineDot(online[m.url], 8.dp)
                            Glyph(G.CHEVRON, size = 16.dp)
                        }
                    }
                }
            }

            val waiting = peers.values.filter { p -> machines.none { it.url.equals(p.url, true) } }.sortedBy { hasRelay[it.url] != true }
            AddMachine(waiting, hasRelay, input, { input = it; error = null }, error, busy, ::add)

            AppearanceSettings()
            NotificationSettings()
            UpdateSection()
            Spacer(Modifier.height(24.dp))
        }
    }

    editing?.let { m -> EditSheet(m, canRemove = true, onDismiss = { editing = null }) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun EditSheet(m: Machine, canRemove: Boolean, onDismiss: () -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    // Whole name selected, so typing replaces it.
    var tf by remember { mutableStateOf(TextFieldValue(m.name, TextRange(0, m.name.length))) }
    val name = tf.text
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    fun save() { if (name.isNotBlank()) Machines.rename(m.id, name.trim()); scope.hideThen(state, onDismiss) }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = Relay.Ivory, scrimColor = Relay.Scrim,
        dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp).navigationBarsPadding().imePadding().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(m.name, style = Type.sheetTitle, color = Relay.Ink)
            Text(m.url, style = Type.path)
            Field(tf, { tf = it }, "Name", KeyboardType.Text, Modifier.focusRequester(focus), onDone = ::save)
            PrimaryButton("Save", enabled = name.isNotBlank()) { save() }
            if (canRemove) Box(Modifier.fillMaxWidth().height(48.dp).clip(RoundedCornerShape(16.dp)).pressable {
                Machines.remove(m.id); scope.hideThen(state, onDismiss)
            }, contentAlignment = Alignment.Center) {
                Text("Remove machine", style = Type.body.copy(fontWeight = FontWeight.Medium, color = Relay.Bad))
            }
            ServerUpdates(m.url)
        }
    }
}

/** Relay version on that machine, Update now, and the auto-update switch. */
@Composable
private fun ServerUpdates(url: String) {
    val api = remember(url) { RelayApi.at(url) }
    val scope = rememberCoroutineScope()
    var u by remember { mutableStateOf<ServerUpdate?>(null) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(url) { while (true) { try { u = api.serverUpdate() } catch (e: CancellationException) { throw e } catch (_: Exception) {}; delay(10_000) } }
    fun act(f: suspend () -> ServerUpdate) {
        busy = true; failed = null
        scope.launch { try { u = f() } catch (e: CancellationException) { throw e } catch (e: Exception) { failed = e.message }; busy = false }
    }
    val s = u ?: return
    val line = failed ?: s.error ?: when {
        s.installing -> "Downloading ${s.latest}…"
        s.staged != null -> "${s.staged} installed. Switches over when nothing is running."
        s.available -> "${s.latest} is available"
        s.managed -> "Up to date"
        else -> "Runs from a source checkout (update it with git)"
    }
    SectionLabel("Relay on this computer", Modifier.padding(top = 8.dp))
    Column(Modifier.fillMaxWidth().card()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(start = 14.dp, end = 10.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("Version ${s.version}", style = Type.rowTitle)
                Text(line, style = Type.small.copy(color = when {
                    failed != null || s.error != null -> Relay.Bad
                    s.available || s.staged != null -> Relay.RustText
                    else -> Relay.Muted
                }))
            }
            if (s.managed) when {
                s.available -> SmallButton(if (busy || s.installing) "Updating…" else "Update now", primary = true, enabled = !busy && !s.installing) { act(api::applyUpdate) }
                s.staged == null -> SmallButton(if (busy) "Checking…" else "Check", primary = false, enabled = !busy) { act(api::checkUpdate) }
            }
        }
        if (s.managed) {
            HorizontalDivider(color = Relay.LineSoft)
            SwitchRow("Update automatically", "Checks every hour; never interrupts running work", s.auto, enabled = !busy) { on -> act { api.setAutoUpdate(on) } }
        }
        if (s.keepAwake != null) { // null = an older server without it
            HorizontalDivider(color = Relay.LineSoft)
            SwitchRow("Keep awake while working", "Stops this computer sleeping while an agent works; locking is fine", s.keepAwake, enabled = !busy) { on -> act { api.setKeepAwake(on) } }
        }
    }
}

@Composable
private fun Field(value: TextFieldValue, onChange: (TextFieldValue) -> Unit, placeholder: String, type: KeyboardType = KeyboardType.Uri, modifier: Modifier = Modifier, onDone: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val border by animateColorAsState(if (focused) Relay.Clay else Relay.Line, Motion.snappy(), label = "border")
    val shape = RoundedCornerShape(14.dp)
    BasicTextField(value, onChange, singleLine = true,
        textStyle = Type.body.copy(fontSize = 15.sp), cursorBrush = SolidColor(Relay.Clay),
        keyboardOptions = KeyboardOptions(keyboardType = type, imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { onDone() }),
        modifier = modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused }.clip(shape).background(Relay.Surface)
            .border(if (focused) 1.5.dp else 1.dp, border, shape).padding(horizontal = 14.dp, vertical = 14.dp),
        decorationBox = { inner ->
            Box { if (value.text.isEmpty()) Text(placeholder, style = Type.body.copy(fontSize = 15.sp, color = Relay.Muted.copy(alpha = 0.7f))); inner() }
        })
}

/** System / Light / Dark segmented control. */
@Composable
private fun AppearanceSettings() {
    SectionLabel("Appearance", Modifier.padding(top = 16.dp))
    Row(Modifier.fillMaxWidth().card(14.dp).padding(4.dp).selectableGroup(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Appearance.options.forEach { o ->
            val on = Appearance.mode == o
            val bg by animateColorAsState(if (on) Relay.Ink else Color.Transparent, Motion.soft(), label = "seg")
            Box(Modifier.weight(1f).height(38.dp).clip(RoundedCornerShape(10.dp)).background(bg)
                .selectable(on, role = Role.RadioButton) { Appearance.set(o) }, contentAlignment = Alignment.Center) {
                Text(o, style = Type.small.copy(fontSize = 13.5.sp, fontWeight = FontWeight.Medium, color = if (on) Relay.Ivory else Relay.Body))
            }
        }
    }
}

@Composable
private fun NotificationSettings() {
    val ctx = LocalContext.current
    val power = remember { ctx.getSystemService(PowerManager::class.java) }
    var permitted by remember { mutableStateOf(Notices.permitted(ctx)) }
    var ignoring by remember { mutableStateOf(power.isIgnoringBatteryOptimizations(ctx.packageName)) }
    var bg by remember { mutableStateOf(Notices.background(ctx)) }
    var done by remember { mutableStateOf(Notices.finished(ctx)) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        permitted = Notices.permitted(ctx); ignoring = power.isIgnoringBatteryOptimizations(ctx.packageName); Notices.sync(ctx)
    }
    // Denied for good (no dialog shown) -> the system settings page is the only way left.
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        permitted = ok
        if (ok) Notices.sync(ctx)
        else ctx.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName))
    }
    SectionLabel("Notifications", Modifier.padding(top = 16.dp))
    if (!permitted) Column(Modifier.fillMaxWidth().card().padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("Allow notifications to get approval requests and finished turns while Relay is in the background.", style = Type.small)
        PrimaryButton("Allow notifications") { if (Build.VERSION.SDK_INT >= 33) ask.launch(Manifest.permission.POST_NOTIFICATIONS) }
    } else Column(Modifier.fillMaxWidth().card().animateContentSize(Motion.snappy())) {
        SwitchRow("Background notifications", "Approvals and finished turns", bg) { bg = it; Notices.setBackground(ctx, it) }
        HorizontalDivider(color = Relay.LineSoft)
        SwitchRow("Finished turns", "When a turn ends while Relay is closed", done && bg, enabled = bg) { done = it; Notices.setFinished(ctx, it) }
        if (!ignoring && bg) {
            HorizontalDivider(color = Relay.LineSoft)
            Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).pressable {
                @android.annotation.SuppressLint("BatteryLife")
                val i = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${ctx.packageName}"))
                ctx.startActivity(i)
            }.padding(horizontal = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Allow running in background", Modifier.weight(1f), style = Type.body.copy(fontWeight = FontWeight.Medium, color = Relay.Clay))
                Glyph(G.CHEVRON, size = 16.dp)
            }
        }
    }
    Text("Keep Tailscale connected (Always-on VPN) for notifications to arrive.", Modifier.padding(horizontal = 4.dp), style = Type.small)
}

@Composable
private fun SwitchRow(title: String, sub: String, on: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).toggleable(on, enabled = enabled, role = Role.Switch, onValueChange = onChange)
        .padding(start = 14.dp, end = 8.dp, top = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = Type.rowTitle.copy(color = if (enabled) Relay.Ink else Relay.Muted))
            Text(sub, style = Type.small)
        }
        Switch(on, onCheckedChange = null, enabled = enabled, modifier = Modifier.scale(0.8f), colors = SwitchDefaults.colors(
            checkedTrackColor = Relay.Clay, checkedThumbColor = Color.White,
            uncheckedTrackColor = Relay.Sand, uncheckedThumbColor = Relay.Muted, uncheckedBorderColor = Relay.Line,
        ))
    }
}

/** Found computers (one-tap add), setup steps per OS with copy/share, and a manual address field. */
@Composable
private fun AddMachine(
    found: List<Peer>, hasRelay: Map<String, Boolean>, input: TextFieldValue, onInput: (TextFieldValue) -> Unit,
    error: String?, busy: Boolean, add: (String) -> Unit,
) {
    val ctx = LocalContext.current
    var windows by rememberSaveable { mutableStateOf(false) }
    var setupFor by rememberSaveable { mutableStateOf<String?>(null) } // name of the found computer being set up
    var manual by rememberSaveable { mutableStateOf(false) }

    SectionLabel("Add a machine", Modifier.padding(top = 16.dp))
    if (found.isNotEmpty()) Column(Modifier.fillMaxWidth().card().animateContentSize(Motion.snappy())) {
        found.forEachIndexed { i, p ->
            key(p.url) {
                if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                val ready = hasRelay[p.url]
                Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(start = 14.dp, end = 10.dp, top = 10.dp, bottom = 10.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Box(Modifier.size(32.dp).clip(RoundedCornerShape(10.dp)).background(Relay.Sand), contentAlignment = Alignment.Center) {
                        Glyph(G.MONITOR, Relay.Muted, 18.dp)
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(p.name, style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(when (ready) { true -> "Relay is running"; false -> "Relay isn't installed yet"; null -> "Checking…" },
                            style = Type.small.copy(color = if (ready == true) Relay.Ok else Relay.Muted))
                    }
                    when (ready) {
                        true -> SmallButton(if (busy) "Adding…" else "Add", primary = true, enabled = !busy) { add(p.url) }
                        false -> SmallButton("Set up", primary = false) { windows = p.os == "windows"; setupFor = p.name }
                        null -> {}
                    }
                }
            }
        }
    }

    // Setup steps
    val cmd = if (windows) INSTALL_WIN else INSTALL
    Column(Modifier.fillMaxWidth().card().padding(14.dp).animateContentSize(Motion.snappy()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(setupFor?.let { "Set up $it" } ?: "Set up a new computer", Modifier.weight(1f), style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(Modifier.clip(RoundedCornerShape(10.dp)).background(Relay.Sand).padding(3.dp).selectableGroup()) {
                listOf(false to "Mac / Linux", true to "Windows").forEach { (w, label) ->
                    val on = windows == w
                    val bg by animateColorAsState(if (on) Relay.Surface else Color.Transparent, Motion.soft(), label = "os")
                    Box(Modifier.clip(RoundedCornerShape(8.dp)).background(bg).selectable(on, role = Role.RadioButton) { windows = w }
                        .padding(horizontal = 10.dp, vertical = 6.dp)) {
                        Text(label, style = Type.small.copy(fontSize = 12.5.sp, fontWeight = FontWeight.Medium, color = if (on) Relay.Ink else Relay.Muted))
                    }
                }
            }
        }
        Step(1, "Install Tailscale on the computer and sign in with the same account as this phone.") {
            Text("Get Tailscale", Modifier.clip(RoundedCornerShape(8.dp)).pressable {
                ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://tailscale.com/download")))
            }.padding(vertical = 4.dp), style = Type.small.copy(fontWeight = FontWeight.SemiBold, color = Relay.RustText))
        }
        Step(2, if (windows) "Open PowerShell on the computer and run:" else "Open Terminal on the computer and run:") {
            CommandBox(cmd, share = "Run this on the computer to install Relay${if (windows) " (in PowerShell)" else ""}:\n\n$cmd")
        }
        Step(3, if (found.isNotEmpty() || setupFor != null) "It shows up above with an Add button in a few seconds." else "Add the address it prints below.")
    }

    // Manual address (tucked away once computers are found)
    val showField = manual || found.isEmpty() || input.text.isNotEmpty()
    if (showField) Field(input, onInput, "hostname or https://host.tailnet.ts.net", onDone = { add(input.text) })
    else Text("Enter an address instead", Modifier.clip(RoundedCornerShape(8.dp)).pressable { manual = true }.padding(horizontal = 4.dp, vertical = 6.dp),
        style = Type.small.copy(fontWeight = FontWeight.Medium, color = Relay.RustText))
    AnimatedVisibility(error != null, enter = fadeIn(Motion.snappy()) + expandVertically(Motion.snappy()), exit = fadeOut(Motion.snappy()) + shrinkVertically(Motion.snappy())) {
        Text(error.orEmpty(), style = Type.small.copy(fontSize = 13.sp, color = Relay.Bad))
    }
    if (showField) PrimaryButton(if (busy) "Checking…" else "Add machine", enabled = input.text.isNotBlank() && !busy) { add(input.text) }
}

@Composable
private fun Step(n: Int, text: String, extra: (@Composable () -> Unit)? = null) {
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(Modifier.size(22.dp).clip(CircleShape).background(Relay.RustTint), contentAlignment = Alignment.Center) {
            Text("$n", style = Type.small.copy(fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Relay.RustText))
        }
        Column(Modifier.weight(1f).padding(top = 2.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(text, style = Type.small.copy(color = Relay.Body, lineHeight = 18.sp))
            extra?.invoke()
        }
    }
}

@Composable
fun CommandBox(cmd: String, share: String? = null, alsoComputer: (suspend () -> Unit)? = null) {
    val ctx = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val haptic = rememberHaptics()
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf<String?>(null) }
    var why by remember { mutableStateOf<String?>(null) } // the computer's clipboard couldn't be set
    Column(Modifier.fillMaxWidth().codeBox(10.dp)) {
        Text(cmd, Modifier.padding(start = 12.dp, end = 12.dp, top = 10.dp), style = Type.code.copy(color = Relay.CodeText))
        why?.let { Text(it, Modifier.padding(start = 12.dp, end = 12.dp, top = 8.dp), style = Type.small.copy(fontSize = 12.sp, color = Relay.CodeText)) }
        Row(Modifier.fillMaxWidth().padding(4.dp), horizontalArrangement = Arrangement.End) {
            CodeAction(if (copied != null) G.CHECK else G.COPY, copied ?: "Copy", if (copied != null) Relay.Live else Relay.CodeText) {
                clipboard.setText(AnnotatedString(cmd)); haptic(HapticFeedbackType.TextHandleMove)
                copied = "Copied"; why = null
                scope.launch {
                    if (alsoComputer != null) runCatching { alsoComputer() }
                        .onSuccess { copied = "Copied here and on the computer" }
                        .onFailure { copied = "Copied here only"; why = it.message }
                    delay(2000); copied = null
                }
            }
            if (share != null) CodeAction(G.SHARE, "Send to computer", Relay.CodeText) {
                ctx.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, share), "Send the install command"))
            }
        }
    }
}

@Composable
private fun CodeAction(glyph: String, label: String, color: Color, onClick: () -> Unit) {
    Row(Modifier.clip(RoundedCornerShape(8.dp)).pressable(onClick = onClick).padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Glyph(glyph, color, 15.dp)
        Text(label, style = Type.small.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium, color = color))
    }
}

@Composable
private fun SmallButton(text: String, primary: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Box(Modifier.clip(shape).then(if (primary) Modifier.background(if (enabled) Relay.Rust else Relay.Rust.copy(alpha = 0.45f)) else Modifier.border(1.dp, Relay.Line, shape))
        .pressable(enabled, onClick = onClick).padding(horizontal = 14.dp, vertical = 8.dp)) {
        Text(text, style = Type.small.copy(fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, color = if (primary) Color.White else Relay.Ink))
    }
}
