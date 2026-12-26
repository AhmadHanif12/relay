package app.relay.data

import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class ChangesTest {
    private fun ev(seq: Long, type: String, data: String) = Event(seq, type, Json.parseToJsonElement(data))
    private val json = RelayApi.json

    @Test fun reducesChangesAndDone() {
        val items = toItems(listOf(
            ev(1, "relay_prompt", """{"text":"fix it"}"""),
            ev(2, "relay_changes", """{"root":"/r","from":"aaaaaaa","to":"bbbbbbb","files":[
                {"path":"a.kt","status":"M","add":3,"del":1},
                {"path":"img.png","status":"A","add":null,"del":null},
                {"path":"new.kt","status":"R","add":0,"del":0,"old":"old.kt"}]}"""),
            ev(3, "relay_changes", """{"root":"/r","from":"bbbbbbb","to":"ccccccc","files":[{"path":"b.kt","status":"D","add":0,"del":9}],"truncated":true}"""),
            ev(4, "relay_changes", """{"root":"/r","from":"c","to":"c","files":[]}"""), // nothing changed: no card
            ev(5, "relay_changes_done", """{"seq":2,"action":"committed","commit":"abc1234","files":["a.kt"]}"""),
            ev(6, "relay_changes_done", """{"seq":3,"action":"reverted","files":["b.kt"]}"""),
            ev(7, "relay_changes_done", """{"seq":99,"action":"reverted","files":[]}"""), // its card isn't loaded
            ev(8, "relay_changes", """{"bogus":true}"""),
        ))
        assertEquals(3, items.size)
        val a = items[1] as ChatItem.Changes
        val b = items[2] as ChatItem.Changes
        assertEquals(2L, a.seq)
        assertEquals(TurnChanges("/r", "aaaaaaa", "bbbbbbb", listOf(
            ChangedFile("a.kt", "M", 3, 1), ChangedFile("img.png", "A"), ChangedFile("new.kt", "R", 0, 0, "old.kt"))), a.c)
        assertEquals(ChangesDone("committed", "abc1234"), a.done)
        assertEquals(ChangesDone("reverted", null), b.done)
        assertEquals(true, b.c.truncated)
        assertEquals("3 files changed · +3 −1", changesLine(a.c.files))
        assertEquals("1 file changed · +0 −9", changesLine(b.c.files))
        assertEquals("2+ files changed · +3 −1", changesLine(a.c.files.take(2), truncated = true))
    }

    @Test fun reducesChecks() {
        val items = toItems(listOf(
            ev(1, "relay_checks", """{"repo":{"host":"github.com","owner":"a","name":"b"},"branch":"x","sha":"abc1234f","pr":7,"url":"https://github.com/a/b/pull/7","ok":false,"failed":["CI / test"],"total":2}"""),
            ev(2, "relay_checks_sent", """{"seq":1}"""),
            ev(3, "relay_checks", """{"branch":"x","sha":"def","url":"https://x","ok":true,"failed":[],"total":2}"""),
        ))
        assertEquals(listOf(ChatItem.Checks(1, "x", "abc1234f", 7, "https://github.com/a/b/pull/7", false, listOf("CI / test"), sent = true),
            ChatItem.Checks(3, "x", "def", null, "https://x", true, emptyList())), items)
        assertEquals("1 of 3 checks failed, 1 running", checksLine(PrChecks(3, 1, listOf("a"))))
    }

    @Test fun parsesGitStatus() {
        val g = json.decodeFromString<GitStatus>("""{"root":"/r","branch":"main","head":"abc","worktrees":[
            {"path":"/r","branch":"main","current":true},{"path":"/r/.wt/x","branch":null,"current":false}],
            "files":[{"path":"a","status":"M","add":1,"del":2}],"extra":1}""")
        assertEquals("main", g.branch)
        assertEquals(listOf(Worktree("/r", "main", true), Worktree("/r/.wt/x")), g.worktrees)
        assertEquals(listOf(ChangedFile("a", "M", 1, 2)), g.files)
        assertEquals(false, g.truncated)
        val none = json.decodeFromString<GitStatus>("""{"root":null,"branch":null,"head":null,"worktrees":[],"files":[]}""")
        assertEquals(GitStatus(), none)
    }

    @Test fun parsesActionsAndPreviews() {
        assertEquals(listOf("a", "b"), json.decodeFromString<Reverted>("""{"reverted":["a","b"]}""").reverted)
        assertEquals("abc1234", json.decodeFromString<Committed>("""{"commit":"abc1234"}""").commit)
        assertEquals(Started("s1", "codex"), json.decodeFromString<Started>("""{"id":"s1","agent":"codex"}"""))
        assertEquals("https://box.ts.net:3000/", json.decodeFromString<PreviewUrl>("""{"url":"https://box.ts.net:3000/"}""").url)
        val p = json.decodeFromString<Previews>("""{"ports":[{"port":5173,"name":"vite"},{"port":8000,"name":"python3"}],"url":"https://b.ts.net:8443"}""")
        assertEquals(listOf(PreviewPort(5173, "vite"), PreviewPort(8000, "python3")), p.ports)
        assertEquals(Previews(p.ports, "https://b.ts.net:8443"), p)
        val e = json.decodeFromString<Previews>("""{"ports":[{"port":3000,"name":"next"}],"fix":"sudo tailscale set --operator=${'$'}USER"}""")
        assertEquals("sudo tailscale set --operator=\$USER", e.fix)
        assertEquals(null, e.error)
    }

    @Test fun localLinks() {
        assertEquals(3000 to "", localLink("http://localhost:3000"))
        assertEquals(3000 to "/", localLink("http://localhost:3000/"))
        assertEquals(5173 to "/app/x?q=1#top", localLink("https://127.0.0.1:5173/app/x?q=1#top"))
        assertEquals(8080 to "?a=b", localLink("http://0.0.0.0:8080?a=b"))
        assertEquals(4000 to "/p", localLink("http://[::1]:4000/p"))
        assertEquals(null, localLink("http://localhost/"))          // no port
        assertEquals(null, localLink("http://example.com:3000/"))
        assertEquals(null, localLink("http://localhost:99999/"))
        assertEquals(null, localLink("http://localhost.evil.com:3000/"))
        val base = "https://b.ts.net:8443/__relay/5173"
        assertEquals("$base/app/x?q=1#top", previewUrl(base, "/app/x?q=1#top"))
        assertEquals("$base/app", previewUrl("$base/", "/app")) // no double slash
        assertEquals("$base?a=b", previewUrl(base, "?a=b"))
        assertEquals(base, previewUrl(base, ""))
        assertEquals("$base/", previewUrl(base, "/"))
    }

    @Test fun diffLines() {
        val d = "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,3 +1,2 @@\n same\n--- drop table\n-old\n+++ y\n"
        assertEquals(listOf("@@ -1,3 +1,2 @@", " same", "--- drop table", "-old", "+++ y"), hunks(d))
        assertEquals(listOf(2, 0, -1, -1, 1), hunks(d).map(::diffKind)) // "--- drop table" is a removed "-- drop table"
        assertEquals(listOf("Binary files a/p and b/p differ"), hunks("diff --git a/p b/p\nindex 1..2\nBinary files a/p and b/p differ\n"))
        assertEquals(emptyList<String>(), hunks("diff --git a/p b/p\nold mode 100644\nnew mode 100755\n"))
    }

    @Test fun approvalLinesAreAllThere() {
        val long = "x".repeat(5000)
        assertEquals(long, codeLines(long, 0).joinToString("") { it.second })
        assertEquals(100, codeLines((1..100).joinToString("\n"), 1).size)
        assertEquals(listOf(-1 to "- a", -1 to "- "), codeLines("a\n", -1))
    }

    @Test fun archivingHidesTheWholeTree() {
        fun s(id: String, parent: String? = null) = Session(id = id, cwd = "/", title = id, model = "m", permissionMode = "plan", status = "idle", createdAt = 0, updatedAt = 0, parentId = parent, machineId = "m")
        val all = listOf(s("a"), s("b", "a"), s("c", "b"), s("d"))
        assertEquals(listOf("d"), withoutTrees(all, setOf("m/a")).map { it.id })
        assertEquals(all, withoutTrees(all, emptySet()))
    }
}
