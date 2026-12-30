package app.relay.data

import org.junit.Assert.assertEquals
import org.junit.Test

class MdImagesTest {
    @Test fun `images in a reply are found by their path on the computer`() {
        assertEquals(listOf(LinePart("Calls", 0, "/home/me/.codex/a-b.png")), splitImages("![Calls](/home/me/.codex/a-b.png)", "/w"))
        assertEquals(listOf(LinePart("see ", 0), LinePart("", 4, "/w/out/x.JPG"), LinePart(" ok", 18)), splitImages("see ![](out/x.JPG) ok", "/w"))
        assertEquals("/a b/c (1).png", splitImages("![x](/a b/c (1).png)", null)!![0].path)
        assertEquals("/a b/c.png", splitImages("![x](</a b/c.png>)", null)!![0].path)
        assertEquals("/a b/c.png", imagePath("file:///a%20b/c.png", null))
        assertEquals("C:\\x\\c.png", imagePath("C:\\x\\c.png", "/w"))
        assertEquals("/a/c.png", imagePath("/a/c.png \"title\"", null))
        for (s in listOf("![x](https://e.com/a.png)", "`![x](/a.png)`", "![x](/a.pdf)", "[x](/a.png)", "![x](/a.png", "![x](a.png)")) assertEquals(s, null, splitImages(s, null))
    }
}
