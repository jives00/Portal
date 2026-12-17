package com.portal.app

import android.content.Context
import android.view.View
import android.view.WindowInsets

fun Context.dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

/** Android draws apps under the status and navigation bars; keep the content (and keyboard) clear. */
fun View.fitSystemBars() {
    val left = paddingLeft
    val top = paddingTop
    val right = paddingRight
    val bottom = paddingBottom
    setOnApplyWindowInsetsListener { v, insets ->
        val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
        v.setPadding(left + bars.left, top + bars.top, right + bars.right, bottom + bars.bottom)
        insets
    }
}
