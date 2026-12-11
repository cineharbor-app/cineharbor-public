package app.cineharbor.android

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView

/**
 * "On the phone": the copies taken for a flight, native, so it works with no connection at all (the web pages cannot
 * load on a plane). Poster, title, size and how much was watched; a tap plays it full screen (OfflinePlayerActivity).
 * Delete, "Delete what was watched", "Delete all": one tap, no question (the owner dislikes them); an Undo bar for 10 s
 * instead, and the files go only when it ends. Words in the phone's language (Hebrew right to left, or English).
 */
class OfflineActivity : Activity() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var store: OfflineStore
    private lateinit var list: LinearLayout
    private lateinit var room: TextView
    private lateinit var lastTry: TextView
    private lateinit var undoBar: LinearLayout
    private lateinit var undoText: TextView
    /** The delete waiting for its 10 s of Undo (main thread only). */
    private var waiting: Offline.PendingDelete? = null
    /** What the list shows now, so it is built again only when it changes. */
    private var shownKey: String? = null
    private val posters = HashMap<String, Bitmap?>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = OfflineWork.store(this)
        window.statusBarColor = Color.parseColor(BG)
        window.navigationBarColor = Color.parseColor(BG)
        val root = FrameLayout(this)
        root.setBackgroundColor(Color.parseColor(BG))
        // Between the system bars (Android 15 draws apps edge to edge), as the main screen.
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                v.setPadding(i.left, i.top, i.right, i.bottom)
            } else {
                @Suppress("DEPRECATION")
                v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            }
            insets
        }
        val page = LinearLayout(this)
        page.orientation = LinearLayout.VERTICAL
        page.setPadding(dp(16), dp(16), dp(16), 0)
        root.addView(page, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        page.addView(text(getString(R.string.offline_title), 22f, "#F9FAFB", bold = true))
        room = text("", 14f, "#9CA3AF")
        page.addView(room)
        // What the copying did last (2 December 2026: "Copy now" said nothing, and a copy late by 7 minutes looked stuck).
        lastTry = text("", 14f, "#93C5FD")
        page.addView(lastTry)
        val buttons = LinearLayout(this)
        buttons.orientation = LinearLayout.HORIZONTAL
        buttons.addView(button(getString(R.string.offline_delete_watched)) { delete(Offline.watchedIds(store.read())) })
        buttons.addView(button(getString(R.string.offline_delete_all)) { delete(Offline.allIds(store.read())) })
        page.addView(buttons)

        val scroll = ScrollView(this)
        list = LinearLayout(this)
        list.orientation = LinearLayout.VERTICAL
        list.setPadding(0, dp(8), 0, dp(96))
        scroll.addView(list)
        page.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        // The Undo bar, at the bottom over the list.
        undoBar = LinearLayout(this)
        undoBar.orientation = LinearLayout.HORIZONTAL
        undoBar.gravity = Gravity.CENTER_VERTICAL
        undoBar.setBackgroundColor(Color.parseColor("#1F2937"))
        undoBar.setPadding(dp(16), dp(8), dp(8), dp(8))
        undoText = text("", 15f, "#F9FAFB")
        undoBar.addView(undoText, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        undoBar.addView(button(getString(R.string.offline_undo)) { undo() })
        undoBar.visibility = View.GONE
        root.addView(undoBar, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
        setContentView(root)
        AppLog.add("offline", "the On the phone screen opened")
    }

    override fun onResume() {
        super.onResume()
        refresh()
        // Core's list read now (the phone's own was last read by a copying run, maybe long ago): a copy ready on the Mac
        // is not shown as "being prepared · 27%". With no connection (a plane) nothing changes.
        OfflineWork.refreshList(this) {
            main.post {
                if (isDestroyed) return@post
                shownKey = null
                refresh()
            }
        }
    }

    override fun onPause() {
        main.removeCallbacks(tick)
        super.onPause()
    }

    override fun onStop() {
        // Leaving the screen ends the Undo: what was deleted is deleted (nobody can see the bar any more).
        commitWaiting()
        super.onStop()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    /** Every 2 s while on the screen: a copy's progress, a copy that landed, a position sent. */
    private val tick = Runnable { refresh() }

    private fun refresh() {
        main.removeCallbacks(tick)
        val items = Offline.shown(store.read(), waiting)
        room.text = getString(R.string.offline_room, Offline.sizeText(OfflineWork.freeBytes(this)), Offline.sizeText(store.bytesUsed()))
        val rows = items.map { it to store.partBytes(it.id) }
        lastTry.text = lastTryText()
        lastTry.visibility = if (lastTry.text.isNullOrEmpty()) View.GONE else View.VISIBLE
        val key = rows.joinToString("|") { (i, part) ->
            "${i.id}:${Offline.rowState(i, part)}:${Offline.copiedShare(part, i.sizeBytes)?.times(100)?.toInt()}:${(Offline.watchedShare(i) * 100).toInt()}:${(i.progress * 100).toInt()}:${store.poster(i.id).exists()}"
        }
        if (key != shownKey) {
            shownKey = key
            list.removeAllViews()
            if (rows.isEmpty()) list.addView(text(getString(R.string.offline_empty), 15f, "#9CA3AF").apply { setPadding(0, dp(24), 0, 0) })
            for ((item, part) in rows) list.addView(row(item, part))
        }
        main.postDelayed(tick, 2_000)
    }

    private fun row(item: OfflineItem, partBytes: Long): View {
        val r = LinearLayout(this)
        r.orientation = LinearLayout.HORIZONTAL
        r.gravity = Gravity.CENTER_VERTICAL
        r.setPadding(0, dp(8), 0, dp(8))
        val img = ImageView(this)
        img.scaleType = ImageView.ScaleType.CENTER_CROP
        img.setBackgroundColor(Color.parseColor("#1F2937"))
        poster(item.id)?.let { img.setImageBitmap(it) }
        r.addView(img, LinearLayout.LayoutParams(dp(56), dp(84)))

        val col = LinearLayout(this)
        col.orientation = LinearLayout.VERTICAL
        col.setPadding(dp(12), 0, dp(12), 0)
        val episode = item.kind == "episode" && item.showTitle != null
        col.addView(text(if (episode) item.showTitle!! else item.title, 16f, "#F9FAFB", bold = true))
        if (episode) col.addView(text(listOf(Offline.episodeCode(item.season, item.episode), item.title).filter { it.isNotBlank() }.joinToString(" · "), 14f, "#D1D5DB"))
        val state = Offline.rowState(item, partBytes)
        col.addView(text(stateText(item, state, partBytes), 13f, if (state == Offline.RowState.ON_PHONE || state == Offline.RowState.WATCHED) "#34D399" else "#9CA3AF"))
        val bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal)
        bar.max = 1000
        bar.progress = (Offline.watchedShare(item) * 1000).toInt()
        col.addView(bar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(6)))
        // The one exception to Wi-Fi only (the owner, 2 December 2026): one tap copies this item on mobile data, the
        // size written on the button (no dialog); Stop while it is allowed. Never offered while roaming.
        if (item.mobileOk && !item.copied) {
            col.addView(button(getString(R.string.offline_stop_mobile)) {
                OfflineWork.stopMobile(this, item.id)
                refresh()
            })
        } else if (state == Offline.RowState.WAITING_WIFI && OfflineWork.phoneNet(this) == "cellular") {
            val left = maxOf(0L, (item.sizeBytes ?: 0L) - partBytes)
            col.addView(button(getString(R.string.offline_copy_mobile, Offline.sizeText(left))) {
                OfflineWork.copyOnMobile(this, item.id)
                refresh()
            })
        }
        r.addView(col, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))

        r.addView(button(getString(R.string.offline_delete)) { delete(setOf(item.id)) })
        if (item.copied) {
            r.isClickable = true
            r.setOnClickListener { play(item.id) }
        }
        return r
    }

    /** "Copying to the phone…", "Copied 3 to the phone just now", or "The last copy try at 04:42: <why, in plain words>". */
    private fun lastTryText(): String {
        if (OfflineWork.copying.get()) return getString(R.string.offline_copying_now)
        val last = try { store.lastRun() } catch (e: Exception) { null } ?: return ""
        val now = System.currentTimeMillis()
        val n = Offline.copiedJustNow(last, now)
        if (n > 0) return resources.getQuantityString(R.plurals.offline_copied_now, n, n)
        val at = android.text.format.DateFormat.getTimeFormat(this).format(java.util.Date(last.at))
        return getString(R.string.offline_last_try, at, getString(endText(last.end)))
    }

    private fun stateText(item: OfflineItem, state: Offline.RowState, partBytes: Long): String = when (state) {
        Offline.RowState.ON_PHONE -> getString(R.string.offline_on_phone, Offline.sizeText(store.video(item.id).length()))
        Offline.RowState.WATCHED -> getString(R.string.offline_watched_state, Offline.sizeText(store.video(item.id).length()))
        Offline.RowState.COPYING -> getString(R.string.offline_copying, ((Offline.copiedShare(partBytes, item.sizeBytes) ?: 0.0) * 100).toInt())
        Offline.RowState.WAITING_WIFI -> getString(R.string.offline_waiting_wifi)
        Offline.RowState.PREPARING -> getString(R.string.offline_preparing, (item.progress.coerceIn(0.0, 1.0) * 100).toInt())
        Offline.RowState.FAILED -> getString(R.string.offline_failed)
    }

    private fun play(id: String) {
        commitWaiting()
        startActivity(Intent(this, OfflinePlayerActivity::class.java).putExtra(OfflinePlayerActivity.EXTRA_ID, id))
    }

    // ---------- delete, with Undo ----------

    /** One tap deletes: the rows go at once, the files when the Undo bar's 10 s end (or the screen is left). */
    private fun delete(ids: Set<String>) {
        val step = Offline.deleteTapped(waiting, ids, SystemClock.elapsedRealtime())
        if (step.doNow.isNotEmpty()) deleteForGood(step.doNow)
        waiting = step.pending
        val w = waiting ?: return
        undoText.text = resources.getQuantityString(R.plurals.offline_deleted, w.ids.size, w.ids.size)
        undoBar.visibility = View.VISIBLE
        main.removeCallbacks(undoEnds)
        main.postDelayed(undoEnds, Offline.UNDO_MS)
        refresh()
    }

    private val undoEnds = Runnable { commitWaiting() }

    private fun undo() {
        main.removeCallbacks(undoEnds)
        waiting = null
        undoBar.visibility = View.GONE
        AppLog.add("offline", "a delete was undone")
        refresh()
    }

    private fun commitWaiting() {
        main.removeCallbacks(undoEnds)
        val w = waiting ?: return
        waiting = null
        undoBar.visibility = View.GONE
        deleteForGood(w.ids)
    }

    /**
     * The delete itself: first the records say "deleted" (rule 1: a crash in between still deletes, and Core is still
     * told), then the files go, then Core is told (on any network, whenever there is one).
     */
    private fun deleteForGood(ids: Set<String>) {
        store.update { all -> all.map { if (it.id in ids) it.copy(removed = true) else it } }
        for (id in ids) {
            store.deleteFiles(id)
            posters.remove(id)
        }
        AppLog.add("offline", "${ids.size} deleted from the phone")
        OfflineWork.report(this)
    }

    // ---------- small views ----------

    /** An item's poster from the phone (kept once read; one not there yet is looked for again: it comes with the list). */
    private fun poster(id: String): Bitmap? = posters[id] ?: run {
        try {
            val f = store.poster(id)
            if (!f.exists()) return@run null
            val o = BitmapFactory.Options()
            o.inJustDecodeBounds = true
            BitmapFactory.decodeFile(f.path, o)
            var sample = 1
            while (o.outWidth / (sample * 2) >= dp(56)) sample *= 2
            BitmapFactory.decodeFile(f.path, BitmapFactory.Options().apply { inSampleSize = sample })
        } catch (e: Exception) {
            null
        }
    }?.also { posters[id] = it }

    private fun text(s: String, size: Float, color: String, bold: Boolean = false): TextView {
        val t = TextView(this)
        t.text = s
        t.textSize = size
        t.setTextColor(Color.parseColor(color))
        if (bold) t.setTypeface(t.typeface, Typeface.BOLD)
        // The start of the line is the right in Hebrew, the left in English; a Hebrew title in an English list keeps
        // its own direction (each text's first strong letter).
        t.textAlignment = View.TEXT_ALIGNMENT_VIEW_START
        t.textDirection = View.TEXT_DIRECTION_FIRST_STRONG
        t.setPadding(0, dp(2), 0, dp(2))
        return t
    }

    private fun button(s: String, onTap: () -> Unit): Button {
        val b = Button(this, null, android.R.attr.borderlessButtonStyle)
        b.text = s
        b.isAllCaps = false
        b.setTextColor(Color.parseColor("#93C5FD"))
        b.setOnClickListener { onTap() }
        return b
    }

    private fun dp(v: Int): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    companion object {
        private const val BG = "#0B0F19"

        /** A run's end (Offline.ENDS) in plain words. */
        fun endText(end: String): Int = when (end) {
            "copied" -> R.string.offline_end_copied
            "nothing_to_copy" -> R.string.offline_end_nothing_to_copy
            "busy" -> R.string.offline_end_busy
            "paused" -> R.string.offline_end_paused
            "no_wifi" -> R.string.offline_end_no_wifi
            "no_address" -> R.string.offline_end_no_address
            "old_core" -> R.string.offline_end_old_core
            "sign_in" -> R.string.offline_end_sign_in
            "list_failed" -> R.string.offline_end_list_failed
            "no_room" -> R.string.offline_end_no_room
            "copy_failed" -> R.string.offline_end_copy_failed
            "stopped" -> R.string.offline_end_stopped
            "roaming" -> R.string.offline_end_roaming
            else -> R.string.offline_end_error
        }
    }
}
