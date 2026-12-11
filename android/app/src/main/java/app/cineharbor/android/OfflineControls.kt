package app.cineharbor.android

import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import androidx.media3.common.C
import androidx.media3.common.Player

/**
 * Android's own media controls for the offline player (the owner, 2 December 2026: while a copy played, the lock screen
 * and the notification shade showed nothing). A MediaSession on the player and a media notification: the title, the
 * poster from the phone, back 10 s, play or pause, on 30 s, the next episode when there is one; a tap on it returns to
 * the player. Everything is on the phone: it works with no network.
 *
 * Android's own MediaSession, as PlaybackService has it (no new library). The notification's buttons come back to the
 * player through a receiver of this app that is not exported ([OfflineControlReceiver]). What the video does when the
 * screen locks is unchanged (the player pauses when it is out of sight): the controls stay, and Play goes on with the
 * sound while the phone is locked.
 *
 * Never two sessions at once: starting, it stops the sound on the phone (PlaybackService) if that plays; the sound on
 * the phone starting later takes over ([current], [giveWay]).
 */
class OfflineControls(private val activity: Activity, private val player: Player, private val store: OfflineStore) {
    private val nm = activity.getSystemService(NotificationManager::class.java)
    private val session = MediaSession(activity, "CineHarbor offline")
    private var art: Pair<String, Bitmap?>? = null
    private var released = false

    private val listener = object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) = update()
    }

    init {
        session.setCallback(object : MediaSession.Callback() {
            override fun onPlay() = command("play")
            override fun onPause() = command("pause")
            override fun onRewind() = command("rew")
            override fun onFastForward() = command("ffwd")
            override fun onSkipToNext() = command("next")
            // The lock screen of Android 13+ shows the session's custom actions, not rewind and fast-forward: the two
            // jumps are custom actions too, with the same commands as the notification's buttons.
            override fun onCustomAction(action: String, extras: android.os.Bundle?) = command(action)
            override fun onStop() = command("pause")
            override fun onSeekTo(pos: Long) {
                player.seekTo(pos)
            }
        })
        session.setSessionActivity(openPlayer())
        session.isActive = true
        player.addListener(listener)
        current?.release()
        current = this
        update()
    }

    fun command(cmd: String) {
        if (released) return
        when (cmd) {
            "play" -> player.play()
            "pause" -> player.pause()
            "rew" -> player.seekTo(maxOf(0L, player.currentPosition - 10_000))
            "ffwd" -> {
                val d = player.duration
                player.seekTo(if (d != C.TIME_UNSET && d > 0) minOf(d, player.currentPosition + 30_000) else player.currentPosition + 30_000)
            }
            "next" -> if (player.hasNextMediaItem()) player.seekToNextMediaItem()
        }
    }

    /** The intent that brings the player back (the one already open: no second player). */
    private fun openPlayer(): PendingIntent {
        val i = Intent(activity, OfflinePlayerActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
        player.currentMediaItem?.mediaId?.let { i.putExtra(OfflinePlayerActivity.EXTRA_ID, it) }
        return PendingIntent.getActivity(activity, 1, i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun button(cmd: String, n: Int): PendingIntent =
        PendingIntent.getBroadcast(activity, 100 + n, Intent(activity, OfflineControlReceiver::class.java).putExtra(EXTRA_CMD, cmd), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    /** The poster of [id] from the phone, read once per item (small: the copy's poster is 300 px). */
    private fun poster(id: String): Bitmap? {
        art?.takeIf { it.first == id }?.let { return it.second }
        val b = try { store.poster(id).takeIf { it.exists() }?.let { BitmapFactory.decodeFile(it.path) } } catch (e: Exception) { null }
        art = id to b
        return b
    }

    /** The session's state and the notification, after every change of the player. */
    fun update() {
        if (released) return
        try {
            val id = player.currentMediaItem?.mediaId
            val item = id?.let { store.get(it) }
            val title = player.mediaMetadata.title?.toString() ?: item?.title ?: ""
            val playing = player.playWhenReady && player.playbackState != Player.STATE_ENDED
            val hasNext = player.hasNextMediaItem()
            val pic = id?.let { poster(it) }
            var actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SEEK_TO or
                PlaybackState.ACTION_REWIND or PlaybackState.ACTION_FAST_FORWARD or PlaybackState.ACTION_STOP
            if (hasNext) actions = actions or PlaybackState.ACTION_SKIP_TO_NEXT
            session.setPlaybackState(
                PlaybackState.Builder().setActions(actions)
                    .addCustomAction(PlaybackState.CustomAction.Builder("rew", activity.getString(R.string.offline_ctrl_rew), R.drawable.ic_rew10).build())
                    .addCustomAction(PlaybackState.CustomAction.Builder("ffwd", activity.getString(R.string.offline_ctrl_ffwd), R.drawable.ic_ff30).build())
                    .setState(if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, player.currentPosition, if (playing) 1f else 0f)
                    .build(),
            )
            // The second line: an episode's season and number, a film's "On the phone". Left out, Android writes "null".
            val second = if (item?.season != null && item.episode != null) activity.getString(R.string.offline_ctrl_episode, item.season, item.episode) else activity.getString(R.string.offline_ctrl_movie)
            val meta = MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, second).putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, second)
            val d = player.duration
            if (d != C.TIME_UNSET && d > 0) meta.putLong(MediaMetadata.METADATA_KEY_DURATION, d)
            if (pic != null) meta.putBitmap(MediaMetadata.METADATA_KEY_ART, pic)
            session.setMetadata(meta.build())
            session.setSessionActivity(openPlayer())

            OfflineWork.channel(activity)
            @Suppress("DEPRECATION")
            val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(activity, OfflineWork.CHANNEL) else Notification.Builder(activity)
            b.setSmallIcon(R.drawable.ic_stat_play).setContentTitle(title).setContentText(second).setContentIntent(openPlayer())
                .setVisibility(Notification.VISIBILITY_PUBLIC).setShowWhen(false).setOngoing(playing).setOnlyAlertOnce(true)
            if (pic != null) b.setLargeIcon(pic)
            val buttons = Offline.controls(playing, hasNext)
            buttons.forEachIndexed { n, cmd ->
                val (icon, words) = when (cmd) {
                    "rew" -> R.drawable.ic_rew10 to R.string.offline_ctrl_rew
                    "ffwd" -> R.drawable.ic_ff30 to R.string.offline_ctrl_ffwd
                    "pause" -> android.R.drawable.ic_media_pause to R.string.offline_ctrl_pause
                    "next" -> android.R.drawable.ic_media_next to R.string.offline_ctrl_next
                    else -> android.R.drawable.ic_media_play to R.string.offline_ctrl_play
                }
                @Suppress("DEPRECATION")
                b.addAction(Notification.Action.Builder(icon, activity.getString(words), button(cmd, n)).build())
            }
            b.setStyle(Notification.MediaStyle().setMediaSession(session.sessionToken).setShowActionsInCompactView(0, 1, 2))
            nm?.notify(NOTE_ID, b.build())
        } catch (e: Exception) {
            // Notifications refused, or the player gone meanwhile: the player itself plays on.
            AppLog.add("offline", "the media controls were not shown: ${e.javaClass.simpleName}")
        }
    }

    /** The sound on the phone (PlaybackService) began: this player pauses and its controls go (one session at a time). */
    fun giveWay() {
        if (released) return
        player.pause()
        release()
    }

    fun release() {
        if (released) return
        released = true
        if (current === this) current = null
        player.removeListener(listener)
        try { nm?.cancel(NOTE_ID) } catch (e: Exception) {}
        session.isActive = false
        session.release()
    }

    companion object {
        const val EXTRA_CMD = "cmd"
        private const val NOTE_ID = 7110

        /** The controls of the offline player shown now (main thread only), or null. */
        @Volatile
        var current: OfflineControls? = null
    }
}

/** The offline player's notification buttons (not exported: only the app's own immutable notification sends to it). */
class OfflineControlReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val cmd = intent.getStringExtra(OfflineControls.EXTRA_CMD) ?: return
        OfflineControls.current?.command(cmd)
    }
}
