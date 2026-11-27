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
}
