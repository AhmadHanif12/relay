package app.relay.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SkillsTest {
    @Test fun slashQueryOnlyAtWordStart() {
        assertEquals("pro", slashQuery("/pro", 4))
        assertEquals("mat", slashQuery("/prod-ssh check then /mat", 25))
        assertEquals("", slashQuery("hi /", 4))
        assertNull(slashQuery("see src/foo", 11))
        assertNull(slashQuery("/home/x", 7))
    }

    @Test fun insertReplacesOnlyTheTypedWord() {
        assertEquals("/prod-ssh " to 10, insertCommand("/pro", 4, "prod-ssh"))
        val t = "/prod-ssh check then /mat"
        assertEquals("/prod-ssh check then /mattermost " to 33, insertCommand(t, t.length, "mattermost"))
        assertEquals("fix it /review " to 15, insertCommand("fix it", 6, "review"))
    }

    @Test fun chipsStackLeadingCommands() {
        assertEquals("/a do x", withCommand("do x", "a"))
        assertEquals("/a /b do x", withCommand("/a do x", "b"))
        assertEquals("/a do x", withCommand("/a do x", "a"))
    }
}
