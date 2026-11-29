package app.relay.data

import org.junit.Assert.assertEquals
import org.junit.Test

class TaskLabelTest {
    private fun agent(s: String = "running") = BgTask("a1", description = "Speed up loading", type = "local_agent", subagentType = "Explore", status = s)
    private fun shell(s: String = "running") = BgTask("b1", type = "local_bash", status = s)

    @Test fun chip() {
        assertEquals("2 agents running", chipLabel(listOf(agent(), agent())))
        assertEquals("1 agent · 3 commands running", chipLabel(listOf(agent(), shell(), shell(), shell(), agent("completed"))))
        assertEquals("1 command running", chipLabel(listOf(shell(), agent("completed"))))
        assertEquals("2 tasks", chipLabel(listOf(shell("completed"), agent("killed"))))
        assertEquals("1 task", chipLabel(listOf(shell("completed"))))
    }

    @Test fun pill() {
        assertEquals("Explore: Speed up loading", agentsLabel(listOf(agent())))
        assertEquals("2 agents running", agentsLabel(listOf(agent(), agent())))
    }

    @Test fun message() {
        assertEquals("Message for background agent \"Speed up loading\" (id a1): hi\n\nForward this to that agent with SendMessage (to: \"a1\") and carry on.",
            agentMessage(agent(), "hi"))
    }
}
