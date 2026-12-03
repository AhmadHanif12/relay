package app.relay.data

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class NextStepTest {
    private var seq = 0L
    private fun ev(type: String, data: String) = Event(++seq, type, Json.parseToJsonElement(data))
    private fun tool(name: String, input: String) = ev("assistant", """{"message":{"content":[{"type":"tool_use","id":"t$seq","name":"$name","input":$input}]}}""")

    @Test fun desktopPlanAndNextStep() {
        val items = toItems(listOf(
            ev("relay_prompt", """{"text":"go"}"""),
            tool("mcp__ccd_turn__update_plan", """{"items":[{"content":"A","status":"in_progress"},{"content":"B","status":"pending"},{"content":"C","status":"pending"}],"scope":"first_task"}"""),
            tool("mcp__ccd_turn__update_plan", """{"advance":true}"""),
            tool("mcp__ccd_turn__wrap_up", """{"recap":"Did A, B.","ask":"Ship it?","actions":[{"label":"Yes"},{"action":"commit"},{"action":"archive"}]}"""),
            ev("assistant", """{"message":{"content":[{"type":"text","text":"Closing words."}]}}"""),
        ))
        assertEquals(listOf("User", "Text", "Next"), items.map { it::class.simpleName }) // the list is pinned, not a row
        assertEquals(ChatItem.Next("Did A, B.", "Ship it?", listOf("Yes", "Commit"), open = true), items[2])
        // A reply closes the box.
        val after = toItems(listOf(ev("relay_prompt", """{"text":"x"}"""), tool("mcp__ccd_turn__wrap_up", """{"recap":"r","ask":"q?"}"""), ev("relay_prompt", """{"text":"Yes"}""")))
        assertEquals(false, (after[1] as ChatItem.Next).open)
        // A recap alone draws nothing, like the desktop app.
        assertEquals(listOf("User"), toItems(listOf(ev("relay_prompt", """{"text":"x"}"""), tool("mcp__ccd_turn__wrap_up", """{"recap":"r"}"""))).map { it::class.simpleName })
    }

    @Test fun pinnedPlanIsTheNewestRelayPlan() {
        val plan = """{"steps":[{"content":"A","status":"completed"},{"content":"B","status":"in_progress","id":"2"}],"n":2}"""
        val done = """{"steps":[{"content":"A","status":"completed"}],"n":1}"""
        assertEquals(null, livePlan(listOf(ev("relay_prompt", """{"text":"x"}"""))))
        assertEquals(listOf("completed:A", "in_progress:B"), livePlan(listOf(ev("relay_plan", done), ev("relay_plan", plan)))!!.map { "${it.status}:${it.content}" })
        assertEquals(listOf("A"), livePlan(listOf(ev("relay_plan", done)))!!.map { it.content }) // finished, still shown
        assertEquals(emptyList<Step>(), livePlan(listOf(ev("relay_plan", done), ev("relay_prompt", """{"text":"next"}""")))) // moved on
        // Task-list calls draw no rows of their own.
        assertEquals(emptyList<ChatItem>(), toItems(listOf(tool("TaskCreate", """{"subject":"Read"}"""), tool("TodoWrite", """{"todos":[]}"""))))
    }
}
