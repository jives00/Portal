package com.portal.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.RemoteViews
import android.widget.Toast
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import kotlin.concurrent.thread

/** One scrolling list of every ToDo list, with a tap on an item's circle marking it done. */
class TodoWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        ids.forEach { draw(context, it) } // the cached copy first, then whatever Portal has now
        background { if (TodoRepo.refresh(context)) drawAll(context) }
        if (TodoRepo.hasPending(context)) SyncJob.schedule(context)
    }

    override fun onDeleted(context: Context, ids: IntArray) = ids.forEach { WidgetPrefs.remove(context, it) }

    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_REFRESH -> background {
                val ok = TodoRepo.refresh(context)
                drawAll(context)
                if (!ok) toast(context)
            }
            ACTION_DONE -> if (intent.hasExtra(EXTRA_FOLD)) {
                val widget = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, -1)
                WidgetPrefs.toggleCollapsed(context, widget, intent.getStringExtra(EXTRA_FOLD)!!)
                draw(context, widget)
            } else intent.getStringExtra(EXTRA_ITEM)?.let { id ->
                background {
                    // Done on the phone at once: a check, a fade, then gone. Portal hears about it after
                    // (or whenever it can be reached; a failed send stays queued).
                    TodoRepo.markDone(context, id)
                    SyncJob.schedule(context) // sends it even if this animation is cut short
                    completing[id] = CHECKED
                    drawAll(context)
                    Thread.sleep(280)
                    completing[id] = FADING
                    drawAll(context)
                    Thread.sleep(300)
                    completing.remove(id)
                    drawAll(context)
                    SyncJob.schedule(context)
                    if (TodoRepo.refresh(context)) drawAll(context)
                }
            }
            else -> super.onReceive(context, intent)
        }
    }

    private fun background(work: () -> Unit) {
        val pending = goAsync()
        thread {
            try { work() } finally { pending.finish() }
        }
    }

    private fun toast(context: Context) = context.mainExecutor.execute {
        Toast.makeText(context, "Couldn't reach Portal. Is Tailscale on?", Toast.LENGTH_SHORT).show()
    }

    companion object {
        private const val ACTION_REFRESH = "com.portal.app.REFRESH"
        private const val ACTION_DONE = "com.portal.app.DONE"
        private const val EXTRA_ITEM = "item"
        private const val EXTRA_FOLD = "fold"
        private const val CHECKED = 1
        private const val FADING = 2

        /** Items just ticked off whose row is still showing its check and fade, by stage. */
        private val completing = java.util.concurrent.ConcurrentHashMap<String, Int>()

        fun drawAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            manager.getAppWidgetIds(ComponentName(context, TodoWidget::class.java)).forEach { draw(context, it) }
        }

        fun draw(context: Context, widget: Int) {
            val views = RemoteViews(context.packageName, R.layout.widget_todo)
            val immutable = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

            val open = PendingIntent.getActivity(context, 0, MainActivity.intentFor(context, "todo"), immutable)
            views.setOnClickPendingIntent(R.id.widget_title, open)
            views.setOnClickPendingIntent(
                R.id.widget_add,
                PendingIntent.getActivity(context, 1, Intent(context, QuickAddActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), immutable),
            )
            val refresh = Intent(context, TodoWidget::class.java).setAction(ACTION_REFRESH)
            views.setOnClickPendingIntent(R.id.widget_refresh, PendingIntent.getBroadcast(context, 0, refresh, immutable))
            val config = Intent(context, WidgetConfigActivity::class.java)
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widget)
                .setData(Uri.parse("portal://widget/$widget"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            views.setOnClickPendingIntent(R.id.widget_config, PendingIntent.getActivity(context, widget, config, immutable))

            // Mutable so each row can add its item id.
            val done = Intent(context, TodoWidget::class.java).setAction(ACTION_DONE)
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widget)
                .setData(Uri.parse("portal://widget/$widget/rows"))
            views.setPendingIntentTemplate(
                R.id.widget_list,
                PendingIntent.getBroadcast(context, widget, done, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE),
            )
            views.setRemoteAdapter(R.id.widget_list, rows(context, widget))
            views.setEmptyView(R.id.widget_list, R.id.widget_empty)
            AppWidgetManager.getInstance(context).updateAppWidget(widget, views)
        }

        private fun rows(context: Context, widget: Int): RemoteViews.RemoteCollectionItems {
            val todos = TodoRepo.cached(context, completing.keys)
            val hidden = WidgetPrefs.hidden(context, widget)
            val folded = WidgetPrefs.collapsed(context, widget)
            val today = LocalDate.now()
            val due = DateTimeFormatter.ofPattern("MMM d")
            val items = RemoteViews.RemoteCollectionItems.Builder().setViewTypeCount(3).setHasStableIds(false)
            var row = 0L

            fun item(i: TodoItem, layout: Int, subs: Int = 0) {
                val v = RemoteViews(context.packageName, layout)
                if (layout == R.layout.widget_item) {
                    v.setViewVisibility(R.id.row_fold, if (subs > 0) View.VISIBLE else View.INVISIBLE)
                    if (subs > 0) {
                        v.setImageViewResource(R.id.row_fold, if (i.id in folded) R.drawable.ic_chev_right else R.drawable.ic_chev_down)
                        v.setOnClickFillInIntent(R.id.row_fold, Intent().putExtra(EXTRA_FOLD, i.id))
                    }
                }
                v.setTextViewText(R.id.row_text, i.text)
                val day = i.dueDate?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
                v.setViewVisibility(R.id.row_due, if (day == null) View.GONE else View.VISIBLE)
                if (day != null) {
                    v.setTextViewText(R.id.row_due, day.format(due))
                    v.setTextColor(R.id.row_due, if (day < today) 0xFFFFB4AB.toInt() else context.getColor(R.color.ink2))
                }
                // Rows are reused by the launcher, so every row sets all of its state, not just the odd ones.
                val stage = completing[i.id]
                v.setImageViewResource(R.id.row_check, if (stage == null) R.drawable.ic_circle else R.drawable.ic_check_circle)
                v.setInt(R.id.row_check, "setImageAlpha", if (stage == FADING) 90 else 255)
                v.setTextColor(R.id.row_text, if (stage == FADING) 0x66F2F4F7 else context.getColor(R.color.ink))
                if (day != null && stage == FADING) v.setTextColor(R.id.row_due, 0x669AA4B2)
                if (stage == null) v.setOnClickFillInIntent(R.id.row_check, Intent().putExtra(EXTRA_ITEM, i.id))
                else v.setOnClickFillInIntent(R.id.row_check, Intent()) // already done: a tap does nothing
                items.addItem(row++, v)
            }

            for (list in WidgetPrefs.ordered(context, widget, todos.lists)) {
                val open = todos.open(list.id)
                if (list.id in hidden || open.isEmpty()) continue
                val header = RemoteViews(context.packageName, R.layout.widget_header)
                header.setTextViewText(R.id.row_text, list.name)
                items.addItem(row++, header)
                for (i in open) {
                    val subs = todos.openSubs(i.id)
                    item(i, R.layout.widget_item, subs.size)
                    if (i.id !in folded) subs.forEach { item(it, R.layout.widget_sub) }
                }
            }
            return items.build()
        }
    }
}
