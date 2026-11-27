package app.relay.data

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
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
            ChatItem.User("hi"),
            ChatItem.Text("ok"),
            ChatItem.Tool("t1", "Bash", "ls", "{\n  \"command\": \"ls\"\n}", ToolResult("a\n[image]", true)),
            ChatItem.Note("Stopped"),
            ChatItem.Note("boom", bad = true),
            ChatItem.Note("bad", bad = true),
        ), items)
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
        ))
        assertEquals(listOf(
            ChatItem.Note("Switched to Sonnet · effort high"),
            ChatItem.Note("Plan mode · effort default · auto-compact 200K"),
            ChatItem.Note("Total cost: $0.01", mono = true),
            ChatItem.Note("nope", bad = true, mono = true),
            ChatItem.Text("No response requested."),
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
            ChatItem.User("go"),
            ChatItem.Tool("t1", "Start sub-session", "pong", "{\n  \"prompt\": \"Reply PONG\",\n  \"title\": \"pong\"\n}", null),
            ChatItem.Child("c1", "pong", "idle", "PONG"),
            ChatItem.Child("c2", "other", "error", ""),
            ChatItem.Report("pong", report),
        ), items)
    }

    @Test fun normalizesMachineUrls() {
        val k = "https://alienware.tail26f3eb.ts.net"
        assertEquals("https://box.tail26f3eb.ts.net", normalizeMachineUrl(" box ", k))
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
}
