package app.relay.ui.chat

import android.content.Context
import androidx.compose.animation.*
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.relay.data.BranchChanges
import app.relay.data.ChangedFile
import app.relay.data.ChatItem
import app.relay.data.GitStatus
import app.relay.data.Previews
import app.relay.data.RelayApi
import app.relay.data.RelayException
import app.relay.data.Session
import app.relay.data.baseName
import app.relay.data.changesLine
import app.relay.data.commitsLabel
import app.relay.data.diffKind
import app.relay.data.hunks
import app.relay.data.tilde
import app.relay.ui.G
import app.relay.ui.Glyph
import app.relay.ui.PrimaryButton
import app.relay.ui.Skeleton
import app.relay.ui.card
import app.relay.ui.machines.CommandBox
import app.relay.ui.newsession.FolderSheet
import app.relay.ui.pressable
import app.relay.ui.theme.Inter
import app.relay.ui.theme.Motion
import app.relay.ui.theme.Relay
import app.relay.ui.theme.Type
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** One file's diff to show: a turn's ([from], [to]) trees, or working tree vs HEAD when null. */
data class DiffTarget(val dir: String, val path: String, val from: String? = null, val to: String? = null)

internal suspend fun <T> tryOr(onErr: (Exception) -> Unit, block: suspend () -> T): T? =
    try { block() } catch (e: CancellationException) { throw e } catch (e: Exception) { onErr(e); null }

// ---------------------------------------------------------------- chat card

/** relay_changes: "N files changed · +A −D", tap to list files and act (Revert, Commit, Second opinion). */
@Composable
fun ChangesCard(api: RelayApi, s: Session?, home: String?, it: ChatItem.Changes, modifier: Modifier,
                onDiff: (DiffTarget) -> Unit, onSecond: (Long) -> Unit, onDone: (String) -> Unit) {
    var open by rememberSaveable(it.seq) { mutableStateOf(false) }
    var confirm by remember { mutableStateOf(false) }
    var committing by remember { mutableStateOf(false) }
    var message by remember(s?.label) { mutableStateOf(s?.label.orEmpty()) }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    var conflicts by remember { mutableStateOf(emptyList<String>()) }
    val scope = rememberCoroutineScope()
    val c = it.c
    val rot by animateFloatAsState(if (open) 90f else 0f, Motion.snappy(), label = "chev")
    fun act(block: suspend () -> String) {
        if (busy || s == null) return
        busy = true; err = null; conflicts = emptyList()
        scope.launch {
            tryOr({ e -> err = e.message ?: "Couldn't do that"; conflicts = (e as? RelayException)?.conflicts.orEmpty() }) { onDone(block()); committing = false }
            busy = false
        }
    }
    Column(modifier.fillMaxWidth().card(14.dp).animateContentSize(Motion.snappy())) {
        Row(Modifier.pressable { open = !open }.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(26.dp).clip(RoundedCornerShape(8.dp)).background(Relay.Paper), contentAlignment = Alignment.Center) { Glyph(G.DOC, Relay.Muted, 15.dp) }
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(changesText(changesLine(c.files, c.truncated)), fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Relay.Ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (s != null && c.root.trimEnd('/', '\\') != s.cwd.trimEnd('/', '\\')) Text(tilde(c.root, home), style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            it.done?.let { d ->
                Spacer(Modifier.width(8.dp))
                Text(if (d.action == "committed") "Committed ${d.commit.orEmpty()}".trim() else "Reverted",
                    Modifier.clip(CircleShape).background(if (d.action == "committed") Relay.OkTint else Relay.Paper).padding(horizontal = 8.dp, vertical = 2.dp),
                    color = if (d.action == "committed") Relay.Ok else Relay.Muted, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 11.sp, maxLines = 1)
            }
            Spacer(Modifier.width(6.dp))
            Box(Modifier.graphicsLayer { rotationZ = rot }) { Glyph(G.CHEVRON, Relay.Muted, 14.dp) }
        }
        if (open) Column(Modifier.fillMaxWidth().drawBehind { drawLine(Relay.Sand, Offset.Zero, Offset(size.width, 0f), 1.dp.toPx()) }) {
            FileRows(c.files) { f -> onDiff(DiffTarget(c.root, f.path, c.from, c.to)) }
            if (c.truncated) Text("Only the first ${c.files.size} files are listed.", Modifier.padding(horizontal = 12.dp, vertical = 6.dp), style = Type.small)
            val done = it.done
            if (done?.action != "reverted") Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (done == null && committing) {
                    Field(message, "Commit message", autofocus = true) { message = it }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Btn("Cancel", enabled = !busy, modifier = Modifier.weight(1f)) { committing = false }
                        Btn("Commit", primary = true, enabled = !busy && message.isNotBlank(), modifier = Modifier.weight(1f)) {
                            act { "Committed " + api.commitChanges(s!!.id, it.seq, message.trim()) }
                        }
                    }
                } else Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (done == null) {
                        Btn("Revert", enabled = !busy, modifier = Modifier.weight(1f)) { confirm = true }
                        Btn("Commit", enabled = !busy, modifier = Modifier.weight(1f)) { committing = true; err = null; conflicts = emptyList() }
                    }
                    if (done?.action != "reverted") Btn("Second opinion", enabled = s != null, modifier = Modifier.weight(1.4f)) { onSecond(it.seq) }
                }
                err?.let { e -> Text(if (conflicts.isNotEmpty()) "Nothing was reverted: these files changed after this turn" else e, style = Type.small.copy(color = Relay.Bad)) }
                if (conflicts.isNotEmpty()) Text(conflicts.joinToString("\n"), style = Type.code.copy(fontSize = 12.sp, color = Relay.Bad))
            }
        }
    }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false }, containerColor = Relay.Ivory,
        title = { Text("Revert ${if (c.files.size == 1) "this file" else "these ${c.files.size} files"}?", style = Type.sheetTitle, color = Relay.Ink) },
        text = { Text("Puts the files this turn changed back the way they were before it. Files it added are deleted.", style = Type.small, color = Relay.Body) },
        confirmButton = { TextButton(onClick = { confirm = false; act { api.revertChanges(s!!.id, it.seq); "Reverted" } }) { Text("Revert", color = Relay.Bad, fontWeight = FontWeight.SemiBold) } },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancel", color = Relay.Ink) } })
}

/** "N files changed · +A −D" with the counts in green/red. */
@Composable
private fun changesText(line: String) = buildAnnotatedString {
    val i = line.lastIndexOf(" · ")
    append(line.substring(0, i + 3))
    val (a, d) = line.substring(i + 3).split(' ')
    withStyle(SpanStyle(color = Relay.Ok)) { append(a) }
    append(" ")
    withStyle(SpanStyle(color = Relay.Bad)) { append(d) }
}

/** Status badge, name, folder and +/− per file; tap for its diff. */
@Composable
internal fun FileRows(files: List<ChangedFile>, onFile: (ChangedFile) -> Unit) {
    files.forEachIndexed { i, f ->
        if (i > 0) HorizontalDivider(color = Relay.LineSoft)
        Row(Modifier.fillMaxWidth().pressable { onFile(f) }.heightIn(min = 46.dp).padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            val (bg, fg) = when (f.status) { "A" -> Relay.OkTint to Relay.Ok; "D" -> Relay.BadTint to Relay.Bad; "M" -> Relay.RustTint to Relay.RustText; else -> Relay.Paper to Relay.Muted }
            Box(Modifier.size(20.dp).clip(RoundedCornerShape(6.dp)).background(bg), contentAlignment = Alignment.Center) {
                Text(f.status, style = Type.code.copy(fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = fg))
            }
            Column(Modifier.weight(1f)) {
                Text(baseName(f.path), style = Type.rowTitle.copy(fontSize = 13.5.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
                val dir = f.path.substringBeforeLast('/', "")
                val sub = listOfNotNull(dir.ifEmpty { null }, f.old?.let { "from $it" }).joinToString(" · ")
                if (sub.isNotEmpty()) Text(sub, style = Type.path, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (f.add == null) Text("binary", style = Type.small.copy(fontSize = 12.sp))
            else Text(buildAnnotatedString {
                if (f.add > 0 || f.del == 0) withStyle(SpanStyle(color = Relay.Ok)) { append("+${f.add}") }
                if (f.add > 0 && (f.del ?: 0) > 0) append(" ")
                if ((f.del ?: 0) > 0) withStyle(SpanStyle(color = Relay.Bad)) { append("−${f.del}") }
            }, style = Type.code.copy(fontSize = 12.sp))
        }
    }
}

// ---------------------------------------------------------------- diff sheet

/** Colored unified diff of one file; scrolls both ways, lines never wrap. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DiffSheet(api: RelayApi, t: DiffTarget, home: String?, onDismiss: () -> Unit) {
    var text by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(t) { text = tryOr({ err = it.message ?: "Couldn't load the diff" }) { api.diff(t.dir, t.path, t.from, t.to) } }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Relay.Ivory, scrimColor = Relay.Scrim, dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(0.88f).padding(start = 20.dp, end = 20.dp, bottom = 16.dp)) {
            Text(baseName(t.path), style = Type.sheetTitle, color = Relay.Ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(tilde(t.dir.trimEnd('/') + "/" + t.path, home), style = Type.path, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 2.dp, bottom = 12.dp))
            val d = text
            Box(Modifier.fillMaxWidth().weight(1f, fill = false).card(12.dp)) {
                when {
                    err != null -> Text(err!!, Modifier.padding(14.dp), style = Type.small.copy(color = Relay.Bad))
                    d == null -> Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { listOf(0.9f, 0.6f, 0.75f, 0.5f).forEach { Skeleton(Modifier.fillMaxWidth(it).height(12.dp)) } }
                    d.isBlank() -> Text("No differences.", Modifier.padding(14.dp), style = Type.small)
                    else -> BoxWithConstraints {
                        // ponytail: one composable per line, capped; a 1 MB diff shows its first 3000 lines.
                        val lines = remember(d) { hunks(d).ifEmpty { listOf("(no textual changes)") } }
                        val shown = lines.take(3000)
                        SelectionContainer {
                            Column(Modifier.verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState())
                                .widthIn(min = maxWidth).width(IntrinsicSize.Max).padding(vertical = 6.dp)) {
                                shown.forEach { l ->
                                    val k = diffKind(l)
                                    Text(l.ifEmpty { " " }, Modifier.fillMaxWidth().background(when (k) { 1 -> Relay.OkTint; -1 -> Relay.BadTint; 2 -> Relay.Paper; else -> Relay.Surface })
                                        .padding(horizontal = 10.dp), softWrap = false,
                                        style = Type.code.copy(fontSize = 12.sp, fontFeatureSettings = "liga 0, calt 0", // show code as written, not "=>" as an arrow
                                            color = when (k) { 1 -> Relay.Ok; -1 -> Relay.Bad; 2 -> Relay.Muted; else -> Relay.Body }))
                                }
                                if (lines.size > shown.size) Text("… ${lines.size - shown.size} more lines", Modifier.padding(10.dp), style = Type.small)
                            }
                        }
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------- changes sheet (session menu)

/** Uncommitted changes (or all on the branch, with push and pull request) of the repo the session works in, or a worktree / folder the user picks (remembered per session). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChangesSheet(api: RelayApi, s: Session, home: String?, onDismiss: () -> Unit, onDiff: (DiffTarget) -> Unit, onDone: (String) -> Unit) {
    val prefs = LocalContext.current.getSharedPreferences("relay.changesDir", Context.MODE_PRIVATE)
    var dir by remember { mutableStateOf(prefs.getString(s.id, null) ?: s.cwd) }
    fun pick(p: String) { dir = p; prefs.edit().apply { if (p == s.cwd) remove(s.id) else putString(s.id, p) }.apply() }
    var reload by remember { mutableIntStateOf(0) }
    var g by remember { mutableStateOf<GitStatus?>(null) }
    var err by remember { mutableStateOf<String?>(null) }
    var browsing by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf(s.label) }
    var busy by remember { mutableStateOf(false) }
    var commitErr by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    var all by remember { mutableStateOf(false) } // the whole branch against its base
    var prBase by remember(dir) { mutableStateOf<String?>(null) }
    var branch by remember(dir) { mutableStateOf<BranchChanges?>(null) }
    var branchErr by remember(dir) { mutableStateOf<String?>(null) }
    LaunchedEffect(dir, reload, all, prBase) { if (all) { branchErr = null; branch = tryOr({ branchErr = it.message ?: "Couldn't compare the branch" }) { api.branchChanges(dir, prBase) } } }
    LaunchedEffect(dir, reload) { err = null; g = tryOr({ err = it.message ?: "Couldn't read the repository" }) { api.git(dir) } }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Relay.Ivory, scrimColor = Relay.Scrim, dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            val st = g
            Column(Modifier.padding(horizontal = 20.dp)) {
                Text("Changes", style = Type.sheetTitle, color = Relay.Ink)
                Text(st?.root?.let { r -> baseName(r) + " · " + (st.branch ?: "detached") } ?: tilde(dir, home), style = Type.small, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            // Worktrees of this repo, plus any folder: the session may run in the main checkout while work happens elsewhere.
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                // Picked a folder outside the session's repo (or one that's gone): keep a way back to the session's own folder.
                if (dir != s.cwd && st?.worktrees.orEmpty().none { it.path.trimEnd('/') == s.cwd.trimEnd('/') }) Chip(baseName(s.cwd), false) { pick(s.cwd) }
                st?.worktrees.orEmpty().forEach { w ->
                    Chip(baseName(w.path) + (w.branch?.let { " · $it" } ?: ""), w.path.trimEnd('/') == st?.root?.trimEnd('/')) { pick(w.path) }
                }
                Chip("Browse…", false) { browsing = true }
            }
            if (err == null && st?.root != null) {
                ShipSection(api, s.id, st.root, reload, onPr = { prBase = it }, onDone = onDone)
                Row(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Chip("Uncommitted", !all) { all = false }
                    Chip("All on this branch", all) { all = true }
                }
            }
            val b = branch
            Column(Modifier.padding(horizontal = 20.dp).fillMaxWidth().card()) {
                when {
                    all && st?.root != null && branchErr != null -> Text(branchErr!!, Modifier.padding(14.dp), style = Type.small.copy(color = Relay.Bad))
                    all && st?.root != null && b != null -> {
                        Text("Since ${b.base}: ${commitsLabel(b.commits)}, and what isn't committed yet", Modifier.padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 4.dp), style = Type.small)
                        if (b.files.isNotEmpty()) Text(changesText(changesLine(b.files, b.truncated)), Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                            fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Relay.Ink)
                        FileRows(b.files) { f -> onDiff(DiffTarget(st.root, f.path, b.from, b.to)) }
                    }
                    all && err == null && st?.root != null -> Column(Modifier.padding(14.dp)) { Skeleton(Modifier.fillMaxWidth(0.7f).height(14.dp)) }
                    err != null -> Text(err!!, Modifier.padding(14.dp), style = Type.small.copy(color = Relay.Bad))
                    st == null -> Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) { repeat(3) { Skeleton(Modifier.fillMaxWidth(0.7f).height(14.dp)) } }
                    st.root == null -> Text("${tilde(dir, home)} isn't in a git repository. Browse to one above.", Modifier.padding(14.dp), style = Type.small)
                    st.files.isEmpty() -> Text("No uncommitted changes", Modifier.padding(14.dp), style = Type.small)
                    else -> {
                        Text(changesText(changesLine(st.files, st.truncated)), Modifier.padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 4.dp),
                            fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Relay.Ink)
                        FileRows(st.files) { f -> onDiff(DiffTarget(st.root, f.path)) }
                    }
                }
            }
            if (!all && st?.root != null && st.files.isNotEmpty()) Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Field(message, "Commit message") { message = it }
                PrimaryButton(if (busy) "Committing…" else "Commit all", enabled = !busy && message.isNotBlank()) {
                    busy = true; commitErr = null
                    scope.launch {
                        tryOr({ commitErr = it.message ?: "Couldn't commit" }) { onDone("Committed " + api.commitAll(st.root, message.trim())); reload++ }
                        busy = false
                    }
                }
                commitErr?.let { Text(it, style = Type.small.copy(color = Relay.Bad)) }
            }
        }
    }
    if (browsing) FolderSheet(api, start = dir, home = home, onDismiss = { browsing = false }) { pick(it) }
}

@Composable
internal fun Chip(text: String, on: Boolean, onClick: () -> Unit) {
    val bg by animateColorAsState(if (on) Relay.Ink else Relay.Surface, Motion.soft(), label = "chip")
    Text(text, Modifier.clip(CircleShape).background(bg).border(1.dp, if (on) Relay.Ink else Relay.Line, CircleShape)
        .pressable(onClick = onClick).padding(horizontal = 14.dp, vertical = 8.dp),
        style = Type.small.copy(fontSize = 13.sp, fontWeight = FontWeight.Medium, color = if (on) Relay.Ivory else Relay.Body), maxLines = 1)
}

// ---------------------------------------------------------------- previews

/** Dev servers listening on the computer; Open shares one privately over the tailnet. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PreviewSheet(api: RelayApi, onDismiss: () -> Unit, onOpen: (Int) -> Unit) {
    var p by remember { mutableStateOf<Previews?>(null) }
    LaunchedEffect(Unit) { p = tryOr({ p = Previews(error = it.message ?: "Couldn't list ports") }) { api.previews() } ?: p }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Relay.Ivory, scrimColor = Relay.Scrim, dragHandle = { BottomSheetDefaults.DragHandle(color = Relay.Line) }) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Preview", style = Type.sheetTitle, color = Relay.Ink)
            Text("Dev servers running on the computer. Open one to view it here, privately over your tailnet.", style = Type.small.copy(lineHeight = 18.sp))
            val v = p
            when {
                v?.fix != null -> SetupFix(v.fix)
                v?.error != null -> Text(v.error, style = Type.small.copy(color = Relay.Bad))
            }
            Column(Modifier.fillMaxWidth().card()) {
                when {
                    v == null -> Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) { repeat(2) { Skeleton(Modifier.fillMaxWidth(0.6f).height(14.dp)) } }
                    v.ports.isEmpty() -> Text("No dev servers running", Modifier.padding(14.dp), style = Type.small)
                    else -> v.ports.forEachIndexed { i, port ->
                        if (i > 0) HorizontalDivider(color = Relay.LineSoft)
                        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 14.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Column(Modifier.weight(1f)) {
                                Text(port.name.ifEmpty { "Port ${port.port}" }, style = Type.rowTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(":${port.port}", style = Type.path)
                            }
                            Btn("Open", primary = true, modifier = Modifier.width(72.dp)) { onOpen(port.port) }
                        }
                    }
                }
            }
        }
    }
}

/** The one-time setup line and its command (copyable). */
@Composable
private fun SetupFix(fix: String) {
    Text("Previews need a one-time setup on this computer:", style = Type.small.copy(color = Relay.Body))
    CommandBox(fix)
}

/** Opening a preview hit the missing one-time setup (409): show the command, copyable. */
@Composable
fun FixDialog(fix: String, onDismiss: () -> Unit) {
    AlertDialog(onDismissRequest = onDismiss, containerColor = Relay.Ivory,
        title = { Text("Couldn't open the preview", style = Type.sheetTitle, color = Relay.Ink) },
        text = { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) { SetupFix(fix) } },
        confirmButton = { TextButton(onClick = onDismiss) { Text("OK", color = Relay.Ink, fontWeight = FontWeight.SemiBold) } })
}
