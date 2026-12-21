package com.portal.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class TodoList(val id: String, val name: String, val column: Int, val order: Double)

data class TodoItem(
    val id: String,
    val listId: String,
    val parentId: String?,
    val text: String,
    val order: Double,
    val dueDate: String?,
    val createdAt: String,
    val done: Boolean,
)

/** The last answer from `/api/todo`, kept so the widget still shows something off Tailscale. */
data class Todos(val lists: List<TodoList>, val items: List<TodoItem>) {
    /** Open top-level items, ordered as the web page orders them. */
    fun open(listId: String) = items.filter { it.listId == listId && it.parentId == null && !it.done }
        .sortedWith(compareBy<TodoItem> { it.order }.thenByDescending { it.createdAt }.thenBy { it.id })

    fun openSubs(parentId: String) = items.filter { it.parentId == parentId && !it.done }
        .sortedWith(compareBy<TodoItem> { it.order }.thenBy { it.createdAt })
}

object TodoRepo {
    private fun prefs(c: Context) = c.getSharedPreferences("todo", Context.MODE_PRIVATE)

    /**
     * The last copy from Portal with this phone's unsent changes applied: items marked done are left out
     * (with their subtasks) and items added here are put on top of their list. `keep` are items still
     * shown while their check animation plays.
     */
    fun cached(c: Context, keep: Set<String> = emptySet()): Todos {
        val all = prefs(c).getString("data", null)?.let { parse(JSONObject(it)) } ?: Todos(emptyList(), emptyList())
        val ops = synchronized(this) { ops(c) }
        if (ops.isEmpty()) return all
        val gone = ops.filter { it.getString("t") == "done" }.map { it.getString("id") }.toSet() - keep
        var items = all.items
        val known = items.map { it.id }.toSet()
        for (op in ops.filter { it.getString("t") == "add" && it.getString("id") !in known }) {
            val list = op.getString("listId")
            val top = items.filter { it.listId == list && it.parentId == null }.minOfOrNull { it.order } ?: 1.0
            items = items + TodoItem(
                op.getString("id"), list, null, op.getString("text"), top - 1,
                if (op.isNull("dueDate")) null else op.getString("dueDate"), op.getString("createdAt"), false,
            )
        }
        return all.copy(items = items.filter { it.id !in gone && it.parentId !in gone })
    }

    /** Changes made on this phone and not yet sent, kept on disk so they survive being offline or restarted. */
    private fun ops(c: Context): List<JSONObject> =
        prefs(c).getString("outbox", null)?.let { runCatching { JSONArray(it) }.getOrNull() }
            ?.let { a -> (0 until a.length()).mapNotNull { a.optJSONObject(it) } } ?: emptyList()

    private fun setOps(c: Context, ops: List<JSONObject>) {
        prefs(c).edit().putString("outbox", JSONArray(ops).toString()).commit()
    }

    private fun queue(c: Context, op: JSONObject) = synchronized(this) {
        setOps(c, ops(c) + op.put("k", java.util.UUID.randomUUID().toString()))
    }

    fun hasPending(c: Context) = synchronized(this) { ops(c).isNotEmpty() }

    /** Marks an item done on this phone straight away; [sync] sends it when Portal can be reached. */
    fun markDone(c: Context, id: String) = queue(c, JSONObject().put("t", "done").put("id", id))

    /** Adds an item on this phone straight away (the main list when `listId` is null); [sync] sends it later. */
    fun addItem(c: Context, text: String, listId: String?, dueDate: String?) = queue(
        c,
        JSONObject().put("t", "add").put("id", java.util.UUID.randomUUID().toString().replace("-", "").take(16))
            .put("listId", listId ?: "main").put("text", text).put("dueDate", dueDate ?: JSONObject.NULL)
            .put("createdAt", java.time.Instant.now().toString()),
    )

    private val syncing = java.util.concurrent.locks.ReentrantLock()

    /** Sends the queued changes. Stops (keeping the rest) when Portal can't be reached; true when all went. */
    fun sync(c: Context): Boolean {
        if (!syncing.tryLock()) return false // another send is running
        try {
            for (op in synchronized(this) { ops(c) }) {
                try {
                    when (op.getString("t")) {
                        "done" -> PortalApi.request("api/todo/items/${op.getString("id")}", "PATCH", JSONObject().put("done", true))
                        "add" -> PortalApi.request(
                            "api/todo/items", "POST",
                            JSONObject().put("id", op.getString("id")).put("listId", op.getString("listId"))
                                .put("text", op.getString("text")).put("dueDate", op.opt("dueDate"))
                                .put("createdAt", op.getString("createdAt")),
                        )
                    }
                } catch (e: HttpError) {
                    // A refusal that won't change (the item is gone, the list was deleted) is dropped;
                    // a server error is kept for the next try.
                    android.util.Log.w("PortalSync", "refused ${op}: ${e.message}")
                    if (e.code >= 500) return false
                } catch (e: Exception) {
                    android.util.Log.w("PortalSync", "send failed ${op}: $e")
                    return false // no connection, or an answer that couldn't be read: keep it and try again
                }
                synchronized(this) { setOps(c, ops(c).filter { it.optString("k") != op.optString("k") }) }
            }
            return true
        } finally {
            syncing.unlock()
        }
    }

    /** Sends what is queued, then fetches and caches; false (keeping the old copy) when Portal can't be reached. */
    fun refresh(c: Context): Boolean = runCatching {
        if (!sync(c)) return false
        val json = PortalApi.request("api/todo")
        parse(json)
        prefs(c).edit().putString("data", json.toString()).commit()
    }.isSuccess

    private fun parse(json: JSONObject): Todos {
        fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
        fun JSONObject.stringOrNull(key: String) = if (isNull(key)) null else getString(key)
        return Todos(
            // Lists come in column by column, the order the phone layout of the web page stacks them.
            json.getJSONArray("lists").objects()
                .map { TodoList(it.getString("id"), it.getString("name"), it.optInt("column"), it.optDouble("order", 0.0)) }
                .sortedWith(compareBy<TodoList> { it.column }.thenBy { it.order }.thenBy { it.name }),
            json.getJSONArray("items").objects().map {
                TodoItem(
                    it.getString("id"), it.getString("listId"), it.stringOrNull("parentId"), it.getString("text"),
                    it.optDouble("order", 0.0), it.stringOrNull("dueDate"), it.optString("createdAt"), it.stringOrNull("doneAt") != null,
                )
            },
        )
    }
}

/** Each widget's own list order and hidden lists, independent of the app and the desktop. */
object WidgetPrefs {
    private fun prefs(c: Context) = c.getSharedPreferences("widgets", Context.MODE_PRIVATE)
    private fun strings(c: Context, key: String): List<String> =
        prefs(c).getString(key, null)?.let { JSONArray(it) }?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList()

    fun hidden(c: Context, widget: Int): Set<String> = strings(c, "hidden_$widget").toSet()

    /** All lists in this widget's order; ones it has never seen go last. */
    fun ordered(c: Context, widget: Int, lists: List<TodoList>): List<TodoList> {
        val order = strings(c, "order_$widget")
        return lists.sortedBy { l -> order.indexOf(l.id).let { if (it < 0) Int.MAX_VALUE else it } }
    }

    fun save(c: Context, widget: Int, order: List<String>, hidden: Set<String>) {
        prefs(c).edit()
            .putString("order_$widget", JSONArray(order).toString())
            .putString("hidden_$widget", JSONArray(hidden.toList()).toString())
            .apply()
    }

    /** Parent tasks folded up in this widget (their subtasks hidden). */
    fun collapsed(c: Context, widget: Int): Set<String> = strings(c, "collapsed_$widget").toSet()

    fun toggleCollapsed(c: Context, widget: Int, item: String) {
        val now = collapsed(c, widget).let { if (item in it) it - item else it + item }
        prefs(c).edit().putString("collapsed_$widget", JSONArray(now.toList()).toString()).apply()
    }

    fun remove(c: Context, widget: Int) =
        prefs(c).edit().remove("order_$widget").remove("hidden_$widget").remove("collapsed_$widget").apply()
}
