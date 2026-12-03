package app.relay.data

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class NextStepTest {
    private var seq = 0L
    private fun ev(type: String, data: String) = Event(++seq, type, Json.parseToJsonElement(data))
    private fun tool(name: String, input: String) = ev("assistant", """{"message":{"content":[{"type":"tool_use","id":"t$seq","name":"$name","input":$input}]}}""")
    private fun steps(i: ChatItem) = (i as ChatItem.Plan).steps.map { "${it.status}:${it.content}" }

    @Test fun desktopPlanAndNextStep() {
        val items = toItems(listOf(
            ev("relay_prompt", """{"text":"go"}"""),
            tool("mcp__ccd_turn__update_plan", """{"items":[{"content":"A","status":"in_progress"},{"content":"B","status":"pending"},{"content":"C","status":"pending"}],"scope":"first_task"}"""),
            tool("mcp__ccd_turn__update_plan", """{"advance":true}"""),
            tool("mcp__ccd_turn__wrap_up", """{"recap":"Did A, B.","ask":"Ship it?","actions":[{"label":"Yes"},{"action":"commit"},{"action":"archive"}]}"""),
            ev("assistant", """{"message":{"content":[{"type":"text","text":"Closing words."}]}}"""),
        ))
        assertEquals(listOf("User", "Plan", "Text", "Next"), items.map { it::class.simpleName })
        assertEquals(listOf("completed:A", "completed:B", "pending:C"), steps(items[1])) // wrap_up checks off the running step
        assertEquals(ChatItem.Next("Did A, B.", "Ship it?", listOf("Yes", "Commit"), open = true), items[3])
        // A reply closes the box.
        val after = toItems(listOf(ev("relay_prompt", """{"text":"x"}"""), tool("mcp__ccd_turn__wrap_up", """{"recap":"r","ask":"q?"}"""), ev("relay_prompt", """{"text":"Yes"}""")))
        assertEquals(false, (after[1] as ChatItem.Next).open)
        // A recap alone draws nothing, like the desktop app.
        assertEquals(listOf("User"), toItems(listOf(ev("relay_prompt", """{"text":"x"}"""), tool("mcp__ccd_turn__wrap_up", """{"recap":"r"}"""))).map { it::class.simpleName })
    }

    @Test fun cliTasksAndTodoWrite() {
        val items = toItems(listOf(
            tool("TaskCreate", """{"subject":"Read","description":"d"}"""),
            tool("TaskCreate", """{"subject":"Fix","description":"d"}"""),
            tool("TaskUpdate", """{"taskId":"1","status":"completed"}"""),
            tool("TaskUpdate", """{"taskId":"2","status":"in_progress","subject":"Fix bug"}"""),
            tool("TaskList", """{}"""),
            tool("TodoWrite", """{"todos":[{"content":"X","status":"in_progress","activeForm":"Doing X"}]}"""),
        ))
        assertEquals(2, items.size) // TaskList draws nothing; TodoWrite replaces the list with a new card
        assertEquals(listOf("completed:Read", "in_progress:Fix bug"), steps(items[0]))
        assertEquals(listOf("in_progress:X"), steps(items[1]))
    }
}
