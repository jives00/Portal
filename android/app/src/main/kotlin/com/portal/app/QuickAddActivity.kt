package com.portal.app

import android.app.Activity
import android.app.DatePickerDialog
import android.os.Bundle
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Spinner
import android.widget.TextView
import java.time.LocalDate
import kotlin.concurrent.thread

/** The widget's + : a small box for a new item. The list and date are optional; no list means ToDo. */
class QuickAddActivity : Activity() {
    private var due: LocalDate? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val lists = TodoRepo.cached(this).lists
        val text = EditText(this).apply {
            hint = "Add item"
            setHintTextColor(getColor(R.color.ink2))
            setTextColor(getColor(R.color.ink))
            isSingleLine = true
            imeOptions = EditorInfo.IME_ACTION_DONE
            setOnEditorActionListener { _, _, _ -> submit(this, lists); true }
        }
        val spinner = Spinner(this).apply {
            adapter = ArrayAdapter(context, android.R.layout.simple_spinner_dropdown_item, lists.map { it.name }.ifEmpty { listOf("ToDo") })
            setSelection(lists.indexOfFirst { it.id == "main" }.coerceAtLeast(0))
        }
        listSpinner = spinner
        val date = Button(this).apply {
            text = "Date"
            isAllCaps = false
            setOnClickListener {
                val d = due ?: LocalDate.now()
                DatePickerDialog(context, { _, y, m, day -> due = LocalDate.of(y, m + 1, day); this.text = due.toString() }, d.year, d.monthValue - 1, d.dayOfMonth).apply {
                    setButton(android.content.DialogInterface.BUTTON_NEUTRAL, "No date") { _, _ -> due = null; this@apply.dismiss(); this@Button.text = "Date" }
                }.show()
            }
        }
        val add = Button(this).apply { this.text = "Add"; setOnClickListener { submit(text, lists) } }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(12), dp(16), dp(8))
            addView(text, -1, -2)
            addView(LinearLayout(context).apply {
                addView(spinner, LinearLayout.LayoutParams(0, -2, 1f))
                addView(date, LinearLayout.LayoutParams(-2, -2))
                addView(add, LinearLayout.LayoutParams(-2, -2))
            }, -1, -2)
        })
        text.requestFocus()
        text.postDelayed({ getSystemService(InputMethodManager::class.java).showSoftInput(text, InputMethodManager.SHOW_IMPLICIT) }, 150)
    }

    private lateinit var listSpinner: Spinner

    private fun submit(box: EditText, lists: List<TodoList>) {
        val value = box.text.toString().trim()
        if (value.isEmpty()) return
        val list = lists.getOrNull(listSpinner.selectedItemPosition)?.id
        val day = due?.toString()
        val app = applicationContext
        thread {
            TodoRepo.addItem(app, value, list, day)
            TodoWidget.drawAll(app)
            SyncJob.schedule(app)
            if (TodoRepo.refresh(app)) TodoWidget.drawAll(app)
        }
        finish()
    }
}
