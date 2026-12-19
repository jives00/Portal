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

    fun cached(c: Context): Todos = prefs(c).getString("data", null)?.let { parse(JSONObject(it)) } ?: Todos(emptyList(), emptyList())

    /** Fetches and caches; returns false (keeping the old copy) when Portal can't be reached. */
    fun refresh(c: Context): Boolean = runCatching {
        val json = PortalApi.request("api/todo")
        parse(json)
        prefs(c).edit().putString("data", json.toString()).commit()
    }.isSuccess

    fun markDone(c: Context, id: String): Boolean = runCatching {
        PortalApi.request("api/todo/items/$id", "PATCH", JSONObject().put("done", true))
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
