package app.relay.data

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReducerTest {
    private fun ev(seq: Long, type: String, data: String) = Event(seq, type, Json.parseToJsonElement(data))

    @Test fun reducesTranscript() {
        val items = toItems(listOf(
            ev(1, "relay_prompt", """{"text":"hi"}"""),
            ev(2, "assistant", """{"parent_tool_use_id":null,"message":{"content":[
                {"type":"text","text":"  "},{"type":"text","text":"ok"},
                {"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}"""),
            ev(3, "assistant", """{"parent_tool_use_id":"t1","message":{"content":[{"type":"text","text":"sub"}]}}"""),
            ev(4, "user", """{"message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,
                "content":[{"type":"text","text":"a"},{"type":"image"}]}]}}"""),
            ev(5, "result", """{"subtype":"error_during_execution"}"""),
            ev(6, "result", """{"subtype":"success","is_error":true,"result":"boom"}"""),
            ev(7, "relay_error", """{"message":"bad"}"""),
        ))
        assertEquals(listOf(
            ChatItem.User("hi", seq = 1),
            ChatItem.Text("ok"),
            ChatItem.Tool("t1", "Bash", "ls", "{\n  \"command\": \"ls\"\n}", ToolResult("a\n[image]", true)),
            ChatItem.Note("Stopped"),
            ChatItem.Note("boom", bad = true),
            ChatItem.Note("bad", bad = true),
        ), items)
    }

    // Typed on the computer while the phone's prompt still waits here: it stays Queued (and cancellable); only one the
    // computer already has can be overtaken.
    @Test fun queuedPromptKeepsItsMarkWhenTheComputerTypesOne() {
        val events = listOf(
            ev(1, "relay_prompt", "{\"text\":\"go\"}"),
            ev(2, "relay_prompt", "{\"text\":\"phone: also\",\"queued\":true,\"bridged\":\"desktop\"}"),
            ev(3, "relay_prompt", "{\"text\":\"typed at the computer\",\"from\":\"user\"}"),
        )
        assertEquals(ChatItem.User("phone: also", seq = 2, queued = true), toItems(events).last())
        assertEquals(ChatItem.User("phone: also", seq = 2), toItems(events + ev(4, "relay_delivered", "{\"seq\":2}")).filterIsInstance<ChatItem.User>()[1])
    }

    @Test fun queuedPromptWaitsLastThenMovesWhereItRan() {
        val turn = listOf(
            ev(1, "relay_prompt", "{\"text\":\"go\"}"),
            ev(2, "relay_prompt", "{\"text\":\"also\",\"queued\":true}"),
            ev(3, "assistant", "{\"parent_tool_use_id\":null,\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}"),
        )
        assertEquals(listOf(ChatItem.User("go", seq = 1), ChatItem.Text("done"), ChatItem.User("also", seq = 2, queued = true)), toItems(turn))
        assertEquals(ChatItem.User("also", seq = 2, queued = true, sent = true), toItems(turn + ev(4, "relay_delivered", "{\"seq\":2}")).last()) // the computer has it: no Cancel
        assertEquals(listOf(ChatItem.User("go", seq = 1), ChatItem.Text("done"), ChatItem.User("also", seq = 2)),
            toItems(turn + ev(4, "relay_unqueued", "{\"seq\":2}")))
        // Turned down by the computer: stays where it was sent, unmarked.
        assertEquals(listOf(ChatItem.User("go", seq = 1), ChatItem.User("also", seq = 2), ChatItem.Text("done")),
            toItems(turn + ev(4, "relay_unqueued", "{\"seq\":2,\"dropped\":true}")))
    }

    @Test fun promptHeldByAStopIsQueuedThenCancelledOrTakenOver() {
        val held = listOf(
            ev(1, "relay_prompt", "{\"text\":\"one\"}"),
            ev(2, "relay_queued", "{\"seq\":1}"),
            ev(3, "relay_held", "{\"surface\":\"desktop\"}"),
            ev(4, "relay_prompt", "{\"text\":\"two\",\"queued\":true}"),
        )
        val note = toItems(held)[0] as ChatItem.Note
        assert(note.text.startsWith("Stopped in the desktop app"))
        assertEquals(listOf(ChatItem.User("one", seq = 1, queued = true), ChatItem.User("two", seq = 4, queued = true)), toItems(held).drop(1))
        assertEquals(listOf(ChatItem.User("two", seq = 4, cancelled = true), ChatItem.User("one", seq = 1, queued = true)),
            toItems(held + ev(5, "relay_unqueued", "{\"seq\":4,\"cancelled\":true}")).drop(1))
        assertEquals(listOf(ChatItem.Note("Taken over from your computer: Claude runs it here now"), ChatItem.User("one", seq = 1), ChatItem.User("two", seq = 4)),
            toItems(held + ev(5, "relay_takeover", "{}") + ev(6, "relay_unqueued", "{\"seq\":1}") + ev(7, "relay_unqueued", "{\"seq\":4}")).drop(1))
    }

    @Test fun reducesSettingsAndLocalCommands() {
        val items = toItems(listOf(
            ev(1, "relay_settings", """{"model":"sonnet","effort":"high"}"""),
            ev(2, "relay_settings", """{"permission_mode":"plan","effort":null,"compact_window":"200000"}"""),
            ev(3, "relay_settings", """{}"""),
            ev(4, "user", """{"message":{"content":"<local-command-stdout>  Total cost: $0.01\n</local-command-stdout>"}}"""),
            ev(5, "user", """{"message":{"content":"<local-command-stderr>nope</local-command-stderr>"}}"""),
            ev(6, "user", """{"message":{"content":"plain echo"}}"""),
            ev(7, "assistant", """{"message":{"model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}"""),
            ev(8, "relay_settings", """{"model":"sonnet","speed":"priority"}"""),
            ev(9, "relay_settings", """{"speed":null}"""),
        ))
        assertEquals(listOf(
            ChatItem.Note("Switched to Sonnet · effort high"),
            ChatItem.Note("Plan mode · effort default · auto-compact 200K"),
            ChatItem.Note("Total cost: $0.01", mono = true),
            ChatItem.Note("nope", bad = true, mono = true),
            ChatItem.Text("No response requested."),
            ChatItem.Note("Switched to Sonnet · fast speed"),
            ChatItem.Note("Standard speed"),
        ), items)
    }

    @Test fun formatsTokens() {
        assertEquals(listOf("999", "1K", "32.1K", "200K", "1M", "1.5M"), listOf(999L, 1000L, 32146L, 200_000L, 1_000_000L, 1_500_000L).map(::tokens))
    }

    private val contextMd = """## Context Usage

**Model:** claude-sonnet-5-5  
**Tokens:** 30.4k / 200k (15%)

### Estimated usage by category

| Category | Tokens | Percentage |
|----------|--------|------------|
| System prompt | 3.4k | 1.7% |
| MCP tools (deferred) | 13.2k | 6.6% |
| Messages | 15.1k | 7.6% |
| Free space | 136.3k | 68.2% |
| Autocompact buffer | 33k | 16.5% |

### MCP Tools

| Tool | Server | Tokens |
|------|--------|--------|
| mcp__relay__message_session | relay | 116 |
| mcp__relay__start_session | relay | 297 |

### Skills

| Skill | Source | Tokens |
|-------|--------|--------|
| ckm:brand | User | ~70 |
| xlsx | claude.ai sync | < 20 |
"""

    @Test fun limitCardFollowsItsSchedule() {
        val hit = listOf(ev(1, "relay_prompt", """{"text":"go"}"""), ev(2, "relay_limit", """{"resetsAt":5000}"""))
        assertEquals(ChatItem.Limit(2, 5000), toItems(hit).last())
        val on = hit + ev(3, "relay_limit_set", """{"seq":2,"state":"scheduled","at":65000}""")
        assertEquals(ChatItem.Limit(2, 5000, state = "scheduled", at = 65000), toItems(on).last())
        assertEquals(ChatItem.Limit(2, 5000, open = true, state = "scheduled", at = 65000), toItems(on + ev(4, "relay_prompt", """{"text":"report","from":"child"}"""))[1])
        val typed = on + ev(4, "relay_limit_set", """{"seq":2,"state":"cancelled"}""") + ev(5, "relay_prompt", """{"text":"never mind"}""")
        assertEquals(ChatItem.Limit(2, 5000, open = false, state = "cancelled"), toItems(typed)[1])
    }

    @Test fun parsesContextOutput() {
        val r = parseContext(contextMd)!!
        assertEquals(30_400L, r.usage.totalTokens)
        assertEquals(200_000L, r.usage.maxTokens)
        assertEquals(15.0, r.usage.percentage, 0.0)
        assertEquals("claude-sonnet-5-5", r.usage.model)
        assertEquals(listOf(
            ContextCategory("System prompt", 3_400, "used"),
            ContextCategory("MCP tools (deferred)", 13_200, "deferred"),
            ContextCategory("Messages", 15_100, "used"),
            ContextCategory("Free space", 136_300, "free"),
            ContextCategory("Autocompact buffer", 33_000, "buffer"),
        ), r.usage.categories)
        assertEquals(listOf("MCP Tools", "Skills"), r.details.map { it.title })
        assertEquals(listOf("Tool", "Server", "Tokens"), r.details[0].header)
        assertEquals(listOf("xlsx", "claude.ai sync", "< 20"), r.details[1].rows[1])
        assertEquals(null, parseContext("## Something else"))
        // Synthetic assistant message with /context markdown becomes a card, not prose.
        val items = toItems(listOf(ev(1, "assistant", buildString {
            append("""{"message":{"model":"<synthetic>","content":[{"type":"text","text":""")
            append(Json.encodeToString(kotlinx.serialization.json.JsonPrimitive.serializer(), kotlinx.serialization.json.JsonPrimitive(contextMd)))
            append("}]}}")
        })))
        assertEquals(listOf(ChatItem.Context(r)), items)
    }

    @Test fun reducesSubSessions() {
        val report = "[Sub-session \"pong\" (c1) finished]\n\nPONG"
        val items = toItems(listOf(
            ev(1, "relay_prompt", """{"text":"go","from":"user"}"""),
            ev(2, "assistant", """{"message":{"content":[{"type":"tool_use","id":"t1","name":"mcp__relay__start_session","input":{"prompt":"Reply PONG","title":"pong"}}]}}"""),
            ev(3, "relay_child", """{"id":"c1","title":"pong","status":"running"}"""),
            ev(4, "relay_child", """{"id":"c2","title":"other","status":"running"}"""),
            ev(5, "relay_child", """{"id":"c1","title":"pong","status":"idle","summary":"PONG"}"""),
            ev(6, "relay_prompt", Json.encodeToString(kotlinx.serialization.json.JsonObject.serializer(),
                kotlinx.serialization.json.buildJsonObject { put("text", kotlinx.serialization.json.JsonPrimitive(report)); put("from", kotlinx.serialization.json.JsonPrimitive("child")) })),
            ev(7, "relay_child", """{"id":"c2","status":"error"}"""),
        ))
        assertEquals(listOf(
            ChatItem.User("go", seq = 1),
            ChatItem.Tool("t1", "Start sub-session", "pong", "{\n  \"prompt\": \"Reply PONG\",\n  \"title\": \"pong\"\n}", null),
            ChatItem.Child("c1", "pong", "idle", "PONG"),
            ChatItem.Child("c2", "other", "error", ""),
            ChatItem.Report("pong", report),
        ), items)
    }

    @Test fun normalizesMachineUrls() {
        val k = "https://host.tail1234.ts.net"
        assertEquals("https://box.tail1234.ts.net", normalizeMachineUrl(" box ", k))
        assertEquals("https://box.other.ts.net", normalizeMachineUrl("box.other.ts.net/", k))
        assertEquals("http://10.0.0.2:8787", normalizeMachineUrl("http://10.0.0.2:8787/api", k))
        assertEquals(null, normalizeMachineUrl("  ", k))
    }

    @Test fun nestsSubSessions() {
        fun s(id: String, parent: String? = null) = Session(id, "/", id, "opus", "default", status = "idle", createdAt = 0, updatedAt = 0, parentId = parent)
        val all = listOf(s("a"), s("b", "a"), s("c", "b"), s("d", "gone"))
        val tops = topLevel(all)
        assertEquals(listOf("a", "d"), tops.map { it.id })
        assertEquals(listOf("a", "t/a"), sessionTree(tops.take(1), all) { false }.map { (if (it.kids != null) "t/" else "") + it.s.id })
        assertEquals(listOf("a:0", "t/a:1", "b:1", "t/b:2", "c:2"),
            sessionTree(tops.take(1), all) { true }.map { (if (it.kids != null) "t/" else "") + it.s.id + ":" + it.depth })
    }

    @Test fun reducesApprovals() {
        val items = toItems(listOf(
            ev(1, "relay_approval", """{"id":"a1","tool":"Bash","input":{"command":"touch x"},"canAlways":true,"reason":"needs ok"}"""),
            ev(2, "relay_approval", """{"id":"a2","tool":"Bash","input":{"command":"rm y"},"canAlways":false}"""),
            ev(3, "relay_approval", """{"id":"a3","tool":"AskUserQuestion","input":{"questions":[{"question":"Pick a color","header":"Color","options":[{"label":"Red"},{"label":"Blue"}],"multiSelect":false}]}}"""),
            ev(4, "relay_approval", """{"id":"a4","tool":"ExitPlanMode","input":{"plan":"# Plan"}}"""),
            ev(5, "relay_approval", """{"id":"a5","tool":"Write","input":{"file_path":"/a"}}"""),
            ev(6, "relay_approval_result", """{"id":"a1","decision":"always"}"""),
            ev(7, "relay_approval_result", """{"id":"a2","decision":"deny","message":"not now"}"""),
            ev(8, "relay_approval_result", """{"id":"a3","decision":"allow","answers":{"Pick a color":"Blue"}}"""),
            ev(9, "relay_approval_result", """{"id":"a4","decision":"allow"}"""),
            ev(10, "relay_approval_result", """{"id":"nope","decision":"allow"}"""),
        )).map { it as ChatItem.Approval }
        assertEquals(listOf("a1", "a2", "a3", "a4", "a5"), items.map { it.id })
        assertEquals(true, items[0].canAlways)
        assertEquals("needs ok", items[0].reason)
        assertEquals(listOf("Always allowed · Bash touch x", "Denied: not now", "Answered: Blue", "Plan approved", ""), items.map(::approvalLine))
        assertEquals(ApprovalResult("allow", null, mapOf("Pick a color" to "Blue")), items[2].result)
        // a5: pending while the server holds it, expired once it doesn't; unknown (null) = pending.
        assertEquals(false, items[4].expired(setOf("a5")))
        assertEquals(true, items[4].expired(emptySet()))
        assertEquals(false, items[4].expired(null))
        assertEquals(false, items[0].expired(emptySet())) // decided, not expired
        val cancelled = items[4].copy(result = ApprovalResult("cancelled", null, null))
        assertEquals("Cancelled · Write /a", approvalLine(cancelled))
        // An MCP server's form (fields left empty) and its link.
        assertEquals("Answered: Blue · 2", approvalLine(items[2].copy(result = ApprovalResult("allow", null, mapOf("Color" to "Blue", "Note" to "", "Count" to "2")))))
        val link = toItems(listOf(ev(1, "relay_approval", """{"id":"l","tool":"OpenLink","input":{"server":"asker","host":"a.example","url":"https://a.example/x"}}"""),
            ev(2, "relay_approval_result", """{"id":"l","decision":"allow"}"""))).single() as ChatItem.Approval
        assertEquals("Allowed · Open a link https://a.example/x", approvalLine(link))
    }

    @Test fun exitPlanFallsBackToPlanFile() {
        val items = toItems(listOf(
            ev(1, "assistant", """{"message":{"content":[{"type":"tool_use","id":"w","name":"Write","input":{"file_path":"/h/.claude/plans/p.md","content":"# Plan: x"}}]}}"""),
            ev(2, "relay_approval", """{"id":"a","tool":"ExitPlanMode","input":{}}"""),
            ev(3, "relay_approval", """{"id":"b","tool":"ExitPlanMode","input":{"plan":"own"}}"""),
        ))
        assertEquals("# Plan: x", ((items[1] as ChatItem.Approval).input["plan"] as kotlinx.serialization.json.JsonPrimitive).content)
        assertEquals("own", ((items[2] as ChatItem.Approval).input["plan"] as kotlinx.serialization.json.JsonPrimitive).content)
    }

    @Test fun parsesMentions() {
        val id = "0b6c7a9e-1111-2222-3333-444455556666"
        val other = "9b6c7a9e-1111-2222-3333-444455556666"
        val sent = encodeMentions("what did @Say hi in 3 words. reply? and @Say", mapOf("Say hi in 3 words." to id, "Say" to other, "Gone" to id))
        assertEquals("what did @[Say hi in 3 words.](session:$id) reply? and @[Say](session:$other)", sent)
        assertEquals("what did @Say hi in 3 words. reply? and @Say", plainMentions(sent))
        assertEquals("no mentions", encodeMentions("no mentions", mapOf("x" to id)))
        assertEquals(0 to "Sa", mentionQuery("@Sa", 3))
        assertEquals(4 to "", mentionQuery("hey @", 5))
        assertEquals(null, mentionQuery("a@b", 3))
        assertEquals(null, mentionQuery("@Say hi", 7))
        assertEquals("hey " to 4, backspaceMention("hey @Say", "hey @Sa", listOf("Say")))
        assertEquals("hi  x" to 3, backspaceMention("hi @Say x", "hi @Sy x", listOf("Say")))
        assertEquals(null, backspaceMention("hi @Say x", "hi @Sayx", listOf("Say"))) // deleting the trailing space is normal
        assertEquals(null, backspaceMention("hello", "hell", listOf("Say")))
        fun s(t: String, w: String?) = Session("x", "/", t, "opus", "default", status = "idle", createdAt = 0, updatedAt = 0,
            waiting = w?.let { Json.parseToJsonElement(it) })
        assertEquals("ask @Say", s("ask @[Say](session:$id)", null).label)
        assertEquals(2, s("t", "2").waitingCount)
        assertEquals(listOf("a"), s("t", "[\"a\"]").waitingIds)
        assertEquals(0, s("t", null).waitingCount)
    }

    @Test fun hidesTaskEventsAndSubagentMessages() {
        val items = toItems(listOf(
            ev(1, "assistant", """{"message":{"content":[{"type":"tool_use","id":"tA","name":"Agent","input":{"description":"Look","run_in_background":true}}]}}"""),
            ev(2, "system", """{"subtype":"task_started","task_id":"a1","tool_use_id":"tA","task_type":"local_agent"}"""),
            ev(3, "user", """{"message":{"content":[{"type":"tool_result","tool_use_id":"tA","content":"Async agent launched"}]}}"""),
            ev(4, "assistant", """{"parent_tool_use_id":"tA","message":{"content":[{"type":"tool_use","id":"tS","name":"Read","input":{"file_path":"/x"}}]}}"""),
            ev(5, "user", """{"parent_tool_use_id":"tA","message":{"content":[{"type":"tool_result","tool_use_id":"tS","content":"x"}]}}"""),
            ev(6, "system", """{"subtype":"task_progress","task_id":"a1","usage":{"tool_uses":1}}"""),
            ev(7, "system", """{"subtype":"task_updated","task_id":"a1","patch":{"status":"completed"}}"""),
            ev(8, "system", """{"subtype":"task_notification","task_id":"a1","status":"completed","summary":"s"}"""),
        ))
        assertEquals(1, items.size)
        assertEquals("tA", (items[0] as ChatItem.Tool).id)
    }

    @Test fun mapsTaskProgressToToolCards() {
        val agent = BgTask("a1", toolUseId = "tA", type = "local_agent", subagentType = "general-purpose", status = "running", toolUses = 8, lastTool = "Read")
        val shell = BgTask("b1", toolUseId = "tB", type = "local_bash", backgrounded = true, status = "running")
        val tasks = listOf(agent, shell)
        val card = ChatItem.Tool("tA", "Agent", "Look", "{}", null)
        assertEquals(agent, taskFor(card, tasks))
        assertEquals(null, taskFor(card.copy(id = "other"), tasks))
        assertEquals("Running · 8 tool uses · Read", taskLine(agent))
        assertEquals("Running · 1 tool use", taskLine(agent.copy(toolUses = 1, lastTool = null)))
        assertEquals("Done · 9s", taskLine(agent.copy(status = "completed", durationMs = 9_087)))
        assertEquals("Failed", taskLine(agent.copy(status = "failed")))
        assertEquals("Stopped", taskLine(agent.copy(status = "killed")))
        assertEquals("Background · running", taskLine(shell))
        assertEquals("Background · done", taskLine(shell.copy(status = "completed")))
        assertEquals("Background · stopped", taskLine(shell.copy(status = "killed")))
        assertEquals("Claude is waiting for this to finish", taskLine(shell.copy(backgrounded = false)))
        assertEquals("Command · done", taskLine(shell.copy(backgrounded = false, status = "completed")))
        assertEquals("8 tool uses · 45.8K tokens · 2m 5s", taskMeta(agent.copy(tokens = 45_838, durationMs = 125_000)))
        assertEquals(listOf("b1", "a1"), sortTasks(listOf(agent.copy(status = "completed"), shell)).map { it.id })
    }

    @Test fun promptImages() {
        assertEquals(listOf(ChatItem.User("", listOf("/api/uploads/a.jpg", "/api/uploads/b.png"), 1)), toItems(listOf(
            ev(1, "relay_prompt", """{"text":"","images":[{"id":"a","media_type":"image/jpeg"},{"id":"b","media_type":"image/png"}]}"""))))
    }

    @Test fun rewindNote() {
        assertEquals(listOf(ChatItem.User("a", seq = 1), ChatItem.Note("Rewound on your computer · 2 files restored")), toItems(listOf(
            ev(1, "relay_prompt", """{"text":"a"}"""),
            ev(3, "relay_rewind", """{"from":2,"text":"b","on":"computer","files":["x","y"]}"""))))
    }

    @Test fun `the newest list of loops counts, unknown fields and all`() {
        val events = listOf(
            ev(1, "relay_loops", """{"loops":[{"id":"wakeup","kind":"wakeup","text":"watch CI","at":5,"state":"waiting","prompt":"/loop watch CI"}]}"""),
            ev(2, "relay_loops", """{"loops":[{"id":"goal","kind":"goal","text":"ship","state":"paused","held":true}]}"""),
        )
        assertEquals(listOf(Loop("goal", "goal", "ship", state = "paused", held = true)), liveLoops(events))
        assertEquals("Goal paused", liveLoops(events)!!.first().mark)
        assertNull(liveLoops(emptyList()))
    }
}
