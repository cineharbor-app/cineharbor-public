package app.cineharbor.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import java.util.concurrent.atomic.AtomicLong

/**
 * "Pause" on the copying notification: it stops the copying under way, and nothing else. It used to cancel the work
 * by its id, and when the run was the 6-hour one that cancelled the 6-hour look itself: nothing was copied again by
 * itself until the page asked (review before release). A count of the taps: a run notes it when it starts, and stops
 * when it has grown; a later run notes the new count, so a tap never pauses a run that had not begun.
 * The count itself is plain JVM, so a test can hold it.
 */
object OfflinePause {
    private val asked = AtomicLong(0)

    /** The tap. */
    fun ask() {
        asked.incrementAndGet()
    }

    /** Noted by a run when it starts. */
    fun mark(): Long = asked.get()

    /** Pause was tapped since the run noted [mark]. */
    fun askedSince(mark: Long): Boolean = asked.get() != mark
}

/** The notification's Pause (not exported: only the app's own immutable notification starts it). */
class OfflinePauseReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        OfflinePause.ask()
        AppLog.add("offline", "copying paused by the notification's Pause; the part stays")
    }
}
