package app.relay.ui.chat

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import app.relay.data.ChatItem
import app.relay.data.PrChecks
import app.relay.data.PrInfo
import app.relay.data.PushInfo
import app.relay.data.RelayApi
import app.relay.data.checksLine
import app.relay.data.commitsLabel
import app.relay.ui.PickerRow
import app.relay.ui.Skeleton
import app.relay.ui.card
import app.relay.ui.pressable
import app.relay.ui.theme.Inter
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private fun tone(c: PrChecks) = when { c.failed.isNotEmpty() -> Relay.Bad; c.pending > 0 -> Relay.Amber; c.total > 0 -> Relay.Ok; else -> Relay.Muted }

/** Push and pull request of the branch checked out in [root]. [reload] changes when something was committed.
 *  [onPr]: the open pull request's base branch, once known (what "all on this branch" is compared with). */
@Composable
internal fun ShipSection(api: RelayApi, sid: String, root: String, reload: Int, onPr: (String?) -> Unit, onDone: (String) -> Unit) {
    var again by remember { mutableIntStateOf(0) }
    var push by remember(root) { mutableStateOf<PushInfo?>(null) }
    var pushErr by remember(root) { mutableStateOf<String?>(null) }
    var info by remember(root) { mutableStateOf<PrInfo?>(null) }
    var infoErr by remember(root) { mutableStateOf<String?>(null) }
    var confirm by remember(root) { mutableStateOf<PushInfo?>(null) }
    var form by remember(root) { mutableStateOf<PushInfo?>(null) } // the commit the form was opened on
    var pushing by remember { mutableStateOf(false) }
    var failed by remember(root) { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val uri = LocalUriHandler.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(root, reload, again) { pushErr = null; push = tryOr({ pushErr = it.message ?: "Couldn't look at the remote" }) { api.pushInfo(root) } ?: push }
    // Refreshed while its checks run and this is on screen. No checks yet: they take a moment, or there's no CI, so not forever.
    LaunchedEffect(root, reload, again) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            var empty = 0
            while (true) {
                infoErr = null
                val i = tryOr({ infoErr = it.message ?: "Couldn't ask GitHub" }) { api.prInfo(root) } ?: break
                if (i.pr != null || info?.pr == null || empty > 0) { info = i; onPr(i.pr?.base) } // just created: GitHub's list can lag once
                val c = info?.pr?.checks ?: break
                if (c.pending == 0 && (c.total > 0 || ++empty >= 15)) break
                delay(20_000)
            }
        }
    }
    val p = push
    Column(Modifier.padding(horizontal = 20.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (p == null) { if (pushErr != null) Text(pushErr!!, style = Type.small) else Skeleton(Modifier.fillMaxWidth().height(56.dp)); return@Column }
        val todo = p.isNew || p.ahead > 0
        val there = "${p.remote}/${p.branch}"
        Column(Modifier.fillMaxWidth().card().animateContentSize(Motion.snappy())) {
            if (todo) PickerRow("Push", if (p.ahead > 0) commitsLabel(p.ahead) else "New branch", "To $there" + if (p.behind > 0) ", which has ${commitsLabel(p.behind)} you don't" else "") { failed = null; confirm = p }
            else Text(if (p.behind > 0) "$there has ${commitsLabel(p.behind)} you don't" else "Pushed to $there", Modifier.padding(14.dp), style = Type.small)
            val i = info
            val pr = i?.pr
            if (pr != null) {
                HorizontalDivider(color = Relay.LineSoft)
                Column(Modifier.fillMaxWidth().pressable { if (pr.url.startsWith("https://")) uri.openUri(pr.url) }.padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("#${pr.number} ${pr.title}", style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text((if (pr.draft) "Draft · " else "") + checksLine(pr.checks), style = Type.small.copy(color = tone(pr.checks)))
                    if (pr.checks.failed.isNotEmpty()) Text(pr.checks.failed.joinToString(", "), style = Type.small, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            } else if (i != null && !i.isBase) {
                HorizontalDivider(color = Relay.LineSoft)
                if (todo) Text("Push to open a pull request", Modifier.padding(14.dp), style = Type.small)
                else if (form == null) PickerRow("Create pull request", "", "In ${i.repo}") { form = p }
                else PrForm(api, sid, root, form!!, i, onCancel = { form = null }) { made, existing ->
                    form = null; info = i.copy(pr = made); onPr(made.base)
                    onDone(if (existing) "#${made.number} was already open" else "Opened #${made.number}")
                    again++
                }
            }
        }
        failed?.let { Text(it, Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState()), style = Type.small.copy(color = Relay.Bad)) }
        infoErr?.let { Text(it, style = Type.small) }
        if (pushing) Text("Pushing…", style = Type.small)
    }
    confirm?.let { c ->
        AlertDialog(onDismissRequest = { confirm = null }, containerColor = Relay.Ivory,
            title = { Text("Push?", style = Type.sheetTitle, color = Relay.Ink) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("Remote" to "${c.remote}\n${c.url}", "Branch" to c.branch + if (c.isNew) " (new there)" else "",
                        "Commit" to c.head.take(7) + if (c.ahead > 0) ", ${commitsLabel(c.ahead)} to push" else "").forEach { (k, v) ->
                        Column { Text(k, style = Type.small); Text(v, style = Type.code.copy(fontSize = 12.5.sp, color = Relay.Ink)) }
                    }
                    if (c.isDefault) Text("${c.branch} is the default branch. This pushes straight to it, without a pull request.",
                        Modifier.clip(RoundedCornerShape(10.dp)).background(Relay.AmberTint).padding(10.dp), style = Type.small.copy(color = Relay.Amber))
                }
            },
            confirmButton = { TextButton(enabled = !pushing, onClick = {
                confirm = null; pushing = true; failed = null
                scope.launch {
                    tryOr({ failed = it.message ?: "Couldn't push" }) { api.push(root, sid, c); onDone("Pushed to ${c.remote}/${c.branch}") }
                    pushing = false; again++
                }
            }) { Text(if (c.isDefault) "Push to ${c.branch}" else "Push", color = Relay.Rust, fontWeight = FontWeight.SemiBold) } },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text("Cancel", color = Relay.Ink) } })
    }
}

@Composable
private fun PrForm(api: RelayApi, sid: String, root: String, p: PushInfo, i: PrInfo, onCancel: () -> Unit, onMade: (app.relay.data.PullRequest, Boolean) -> Unit) {
    var title by remember { mutableStateOf(i.title) }
    var body by remember { mutableStateOf(i.body) }
    var into by remember { mutableStateOf(i.bases.firstOrNull().orEmpty()) }
    var draft by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("New pull request in ${i.repo}", style = Type.rowTitle)
        Field(title, "Title") { title = it.replace("\n", " ") }
        Field(body, "Description") { body = it }
        Text("Merge ${p.branch} into", style = Type.small)
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            i.bases.forEach { b -> Chip(b, b == into) { into = b } }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { Chip("Ready for review", !draft) { draft = false }; Chip("Draft", draft) { draft = true } }
        err?.let { Text(it, style = Type.small.copy(color = Relay.Bad)) }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Btn("Cancel", enabled = !busy, modifier = Modifier.weight(1f)) { onCancel() }
            Btn(if (busy) "Creating…" else "Create", primary = true, enabled = !busy && title.isNotBlank() && into.isNotEmpty(), modifier = Modifier.weight(1f)) {
                busy = true; err = null
                scope.launch { tryOr({ err = it.message ?: "Couldn't create it" }) { api.createPr(root, sid, p, into, title.trim(), body, draft) }?.let { onMade(it.pr, it.existing) }; busy = false }
            }
        }
    }
}

/** relay_checks: how CI ended on something pushed from here; Fix it sends the failure to the session. */
@Composable
internal fun ChecksCard(api: RelayApi, sid: String?, c: ChatItem.Checks, modifier: Modifier) {
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val uri = LocalUriHandler.current
    Column(modifier.fillMaxWidth().card(14.dp).padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(Modifier.fillMaxWidth().pressable { if (c.url.startsWith("https://")) uri.openUri(c.url) }, verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(if (c.ok) "All checks passed" else "Checks failed", fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = if (c.ok) Relay.Ok else Relay.Bad)
            Text((c.pr?.let { "#$it · " } ?: "") + "${c.branch} · ${c.sha.take(7)}", style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (!c.ok) Text(c.failed.joinToString(", "), style = Type.small.copy(color = Relay.Body))
        }
        if (!c.ok) {
            if (c.sent) Text("Sent to the session to fix", style = Type.small)
            else Btn(if (busy) "Getting the log…" else "Fix it", enabled = !busy && sid != null, modifier = Modifier.fillMaxWidth()) {
                busy = true; err = null
                scope.launch { tryOr({ err = it.message ?: "Couldn't send it" }) { api.fixChecks(sid!!, c.seq) }; busy = false }
            }
            err?.let { Text(it, style = Type.small.copy(color = Relay.Bad)) }
        }
    }
}
