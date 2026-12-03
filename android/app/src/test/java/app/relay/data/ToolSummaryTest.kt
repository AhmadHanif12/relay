package app.relay.data

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class ToolSummaryTest {
    private fun s(name: String, input: String) = toolSummary(name, Json.parseToJsonElement(input))

    @Test fun label() {
        assertEquals("claude-in-chrome · computer", toolLabel("mcp__claude-in-chrome__computer"))
        assertEquals("ccd_session_mgmt · list_events", toolLabel("mcp__ccd_session_mgmt__list_events"))
        assertEquals("Start sub-session", toolLabel("mcp__relay__start_session"))
        assertEquals("Bash", toolLabel("Bash"))
    }

    @Test fun summary() {
        assertEquals("chart", s("mcp__visualize__show_widget", """{"title":"chart","widget_code":"<svg>\n</svg>"}"""))
        assertEquals("pdf", s("Skill", """{"skill":"pdf","args":"x"}"""))
        assertEquals("Ping", s("SendMessage", """{"to":"a1","message":"long","summary":"Ping"}"""))
        assertEquals("b2", s("TaskStop", """{"task_id":"b2"}"""))
        assertEquals("List", s("Bash", """{"command":"ls","description":"List"}""")) // what it is for, as the desktop app shows
        assertEquals("ls", s("Bash", """{"command":"ls"}"""))
        assertEquals("Which one?", s("AskUserQuestion", """{"questions":[{"question":"Which one?"}]}"""))
        assertEquals("Fix it", s("ExitPlanMode", """{"plan":"\n# Fix it\nmore"}"""))
        assertEquals("", s("mcp__claude-in-chrome__browser_batch", """{"actions":[{"action":"click"}]}"""))
        assertEquals("ok", s("X", """{"code":"${"x".repeat(300)}","name":"ok"}"""))
    }
}
