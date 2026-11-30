package app.relay.data

import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer

/** A Relay server the app talks to. [accent] indexes the UI's accent palette. */
@Serializable
data class Machine(val id: String, val name: String, val url: String, val accent: Int = 0) {
    val api get() = RelayApi.at(url)
}

/** Builds up to 0.1.3 had this machine built in. Kept for people updating from those; fresh installs start empty.
 *  Comes from Gradle property `relay.legacyUrl` (kept out of git); empty = no seeding. */
private val LEGACY_URL = app.relay.BuildConfig.LEGACY_URL

/** On-device machine list (SharedPreferences JSON). Empty until the user adds a machine. */
object Machines {
    private lateinit var prefs: SharedPreferences
    private val _list = MutableStateFlow<List<Machine>>(emptyList())
    val list: StateFlow<List<Machine>> get() = _list

    fun init(ctx: Context) {
        if (::prefs.isInitialized) return
        prefs = ctx.getSharedPreferences("relay", Context.MODE_PRIVATE)
        val saved = prefs.getString("machines", null)
        if (saved != null) {
            runCatching { RelayApi.json.decodeFromString(ListSerializer(Machine.serializer()), saved) }.getOrNull()?.let { _list.value = it }
            return
        }
        // Nothing saved yet: decided once, then persisted. Old builds never saved an untouched default,
        // so "installed earlier than this update" is how an updater with the built-in machine looks.
        val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        save(if (LEGACY_URL.isNotEmpty() && pi.firstInstallTime != pi.lastUpdateTime) listOf(Machine("m0", LEGACY_URL.substringAfter("://").substringBefore('.').replaceFirstChar { it.uppercase() }, LEGACY_URL)) else emptyList())
    }

    fun find(id: String): Machine? = _list.value.find { it.id == id }

    /** Unknown id (removed machine) falls back to the first; throws only if there are no machines at all. */
    operator fun get(id: String): Machine = find(id) ?: _list.value.firstOrNull() ?: error("no machines")

    fun add(name: String, url: String): Machine {
        val m = Machine("m" + System.currentTimeMillis().toString(36), name, url, (_list.value.maxOfOrNull { it.accent } ?: -1) + 1)
        save(_list.value + m)
        return m
    }
    fun rename(id: String, name: String) = save(_list.value.map { if (it.id == id) it.copy(name = name) else it })
    fun remove(id: String) = save(_list.value.filter { it.id != id })

    private fun save(l: List<Machine>) {
        _list.value = l
        prefs.edit().putString("machines", RelayApi.json.encodeToString(ListSerializer(Machine.serializer()), l)).apply()
    }
}

/**
 * "box" -> https://box.<tailnet of [known]>, "box.tail1.ts.net" -> https://box.tail1.ts.net,
 * full URLs kept (trailing slash and path dropped). null if blank.
 */
fun normalizeMachineUrl(input: String, known: String?): String? {
    var s = input.trim().trimEnd('/')
    if (s.isEmpty()) return null
    if ("://" !in s) {
        if ('.' !in s) {
            val tailnet = known?.substringAfter("://")?.substringBefore('/')?.substringAfter('.', "")
            if (!tailnet.isNullOrEmpty()) s = "$s.$tailnet"
        }
        s = "https://$s"
    }
    val scheme = s.substringBefore("://")
    return scheme + "://" + s.substringAfter("://").substringBefore('/')
}
