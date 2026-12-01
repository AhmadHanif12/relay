package app.relay.update

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdaterTest {
    @Test fun versions() {
        assertTrue(Updater.newer("v0.1.10", "0.1.9"))
        assertTrue(Updater.newer("0.2.0", "0.1.14"))
        assertTrue(Updater.newer("0.1.14.1", "0.1.14"))
        assertFalse(Updater.newer("v0.1.14", "0.1.14"))
        assertFalse(Updater.newer("0.1.9", "0.1.10"))
    }
}
