package app.relay.data

/** An image in a reply: `![alt](path)`, not inside `code`. The path may hold spaces and (balanced) parentheses. */
private val MD_IMAGE = Regex("""(?<!`)!\[([^\]\n]*)\]\((<[^<>\n]+>|[^()<>\n]+(?:\([^()\n]*\)[^()<>\n]*)*)\)""")
private val TITLE = Regex("""\s+(?:"[^"]*"|'[^']*')$""")
private val IMAGE_FILE = Regex("""\.(?:png|jpe?g|gif|webp)$""", RegexOption.IGNORE_CASE)
private val ABSOLUTE = Regex("""^(?:/|[A-Za-z]:[\\/])""")

/** Where that image is on the computer; null = on the web (not fetched by itself) or not one the app can draw. */
fun imagePath(src: String, cwd: String?): String? {
    var p = src.trim().replace(TITLE, "").removeSurrounding("<", ">")
    if (p.startsWith("file://")) p = p.removePrefix("file://").replace(Regex("^/(?=[A-Za-z]:)"), "")
    else if ("://" in p || p.startsWith("data:")) return null
    if (Regex("%[0-9A-Fa-f]{2}") in p) p = runCatching { java.net.URLDecoder.decode(p.replace("+", "%2B"), "UTF-8") }.getOrDefault(p)
    if (!IMAGE_FILE.containsMatchIn(p)) return null
    return if (ABSOLUTE.containsMatchIn(p)) p else cwd?.let { "$it/$p" }
}

/** A line cut around its images. [at] = offset in the line; [path] set: an image, [text] its description. */
data class LinePart(val text: String, val at: Int, val path: String? = null)

/** null = no image in it to draw. */
fun splitImages(line: String, cwd: String?): List<LinePart>? {
    val out = mutableListOf<LinePart>()
    var from = 0
    fun words(to: Int) { if (line.substring(from, to).isNotBlank()) out += LinePart(line.substring(from, to), from) }
    for (m in MD_IMAGE.findAll(line)) {
        val path = imagePath(m.groupValues[2], cwd) ?: continue
        words(m.range.first)
        out += LinePart(m.groupValues[1], m.range.first, path)
        from = m.range.last + 1
    }
    if (from == 0) return null
    words(line.length)
    return out
}
