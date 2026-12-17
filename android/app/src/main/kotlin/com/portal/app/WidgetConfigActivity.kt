package com.portal.app

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import kotlin.concurrent.thread

/** Which lists one widget shows, and in what order. Changes save as they're made. */
class WidgetConfigActivity : Activity() {
    private var widget = AppWidgetManager.INVALID_APPWIDGET_ID
    private val lists = mutableListOf<TodoList>()
    private val hidden = mutableSetOf<String>()
    private lateinit var rows: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        widget = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        if (widget == AppWidgetManager.INVALID_APPWIDGET_ID) return finish()
        setResult(RESULT_OK, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widget))

        rows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(16), dp(16), dp(16))
            addView(TextView(context).apply {
                text = "Lists in this widget"
                textSize = 20f
                setTextColor(getColor(R.color.ink))
                setPadding(0, 0, 0, dp(12))
            })
            addView(ScrollView(context).apply { addView(rows) }, LinearLayout.LayoutParams(-1, 0, 1f))
            addView(Button(context).apply {
                text = "Done"
                setOnClickListener { finish() }
            })
        }
        root.fitSystemBars()
        setContentView(root)

        load()
        thread { if (TodoRepo.refresh(this)) runOnUiThread { load() } }
    }

    private fun load() {
        lists.clear()
        lists.addAll(WidgetPrefs.ordered(this, widget, TodoRepo.cached(this).lists))
        hidden.clear()
        hidden.addAll(WidgetPrefs.hidden(this, widget))
        show()
    }

    private fun show() {
        rows.removeAllViews()
        if (lists.isEmpty()) {
            rows.addView(TextView(this).apply { text = "No lists yet. Is Tailscale on?"; setTextColor(getColor(R.color.ink2)) })
        }
        lists.forEachIndexed { index, list ->
            val row = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
            row.addView(CheckBox(this).apply {
                text = list.name
                textSize = 16f
                setTextColor(getColor(R.color.ink))
                isChecked = list.id !in hidden
                setOnCheckedChangeListener { _, on ->
                    if (on) hidden.remove(list.id) else hidden.add(list.id)
                    save()
                }
            }, LinearLayout.LayoutParams(0, -2, 1f))
            row.addView(arrow("▲", "Move ${list.name} up", index > 0) { move(index, index - 1) })
            row.addView(arrow("▼", "Move ${list.name} down", index < lists.lastIndex) { move(index, index + 1) })
            rows.addView(row)
        }
    }

    private fun arrow(label: String, description: String, enabled: Boolean, onClick: () -> Unit): View =
        Button(this, null, android.R.attr.borderlessButtonStyle).apply {
            text = label
            contentDescription = description
            isEnabled = enabled
            alpha = if (enabled) 1f else .25f
            minWidth = dp(48)
            minimumWidth = dp(48)
            setOnClickListener { onClick() }
        }

    private fun move(from: Int, to: Int) {
        lists.add(to, lists.removeAt(from))
        save()
        show()
    }

    private fun save() {
        WidgetPrefs.save(this, widget, lists.map { it.id }, hidden)
        TodoWidget.draw(this, widget)
    }
}
