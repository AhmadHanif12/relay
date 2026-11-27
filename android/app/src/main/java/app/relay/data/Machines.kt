package app.relay.data

import android.content.Context
import android.content.SharedPreferences
import app.relay.BuildConfig
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer

/** A Relay server the app talks to. [accent] indexes the UI's accent palette. */
@Serializable
data class Machine(val id: String, val name: String, val url: String, val accent: Int = 0) {
    val api get() = RelayApi.at(url)
}

/** On-device machine list (SharedPreferences JSON), seeded with the build's machine. */
object Machines {
    private lateinit var prefs: SharedPreferences
    private val _list = MutableStateFlow(listOf(Machine("m0", "Alienware", BuildConfig.BASE_URL)))
    val list: StateFlow<List<Machine>> get() = _list

    fun init(ctx: Context) {
        if (::prefs.isInitialized) return
        prefs = ctx.getSharedPreferences("relay", Context.MODE_PRIVATE)
        prefs.getString("machines", null)?.let { s ->
            runCatching { RelayApi.json.decodeFromString(ListSerializer(Machine.serializer()), s) }.getOrNull()
                ?.takeIf { it.isNotEmpty() }?.let { _list.value = it }
        }
    }

    /** Unknown id (removed machine) falls back to the first. */
    operator fun get(id: String): Machine = _list.value.find { it.id == id } ?: _list.value.first()

    fun add(name: String, url: String): Machine {
        val m = Machine("m" + System.currentTimeMillis().toString(36), name, url, _list.value.maxOf { it.accent } + 1)
        save(_list.value + m)
        return m
    }
    fun rename(id: String, name: String) = save(_list.value.map { if (it.id == id) it.copy(name = name) else it })
    fun remove(id: String) { if (_list.value.size > 1) save(_list.value.filter { it.id != id }) }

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
