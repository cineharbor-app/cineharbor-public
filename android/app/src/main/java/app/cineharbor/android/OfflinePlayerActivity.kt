package app.cineharbor.android

import android.app.Activity
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.window.OnBackInvokedDispatcher
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView

/**
 * A copy on the phone, full screen, with no network: Media3's player (already the app's, for the sound on the phone)
 * with its usual controls. The .srt beside the film is a side track (the subtitles' own lines set their direction, so
 * Hebrew runs right to left). The subtitles are the ones the owner chose with the subtitles button: for this film, else
 * his last choice on this phone, else Hebrew first (Offline.subtitleChoice). Play starts where it stopped, also for a
 * film watched before; at the end of an episode the next one of the same show on the phone follows (the player's
 * playlist: Offline.playlist). Positions are kept on the phone every 10 s, at every pause and when Next leaves an
 * episode, and sent to Core by OfflineReportWorker once there is a network. A subtitle fetched while it is open
 * (OfflineStore.subtitleFetched) is added at once, where the film is, and said in a short line.
 */
@OptIn(UnstableApi::class)
class OfflinePlayerActivity : Activity() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var store: OfflineStore
    private var player: ExoPlayer? = null
    /** Android's media controls of this player (lock screen, notification shade). */
    private var controls: OfflineControls? = null
    private lateinit var view: PlayerView
    /**
     * The subtitle part of the player's track settings as this screen last saw or set it (textKey). A change of the
     * settings with another one is the owner's tap in the subtitles menu; any other change (his choice of sound, this
     * screen's own setting) is not.
     */
    private var textSeen: Any? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = OfflineWork.store(this)
        view = PlayerView(this)
        view.setBackgroundColor(Color.BLACK)
        view.keepScreenOn = true
        view.setShowSubtitleButton(true)
        // A way out (3 December 2026: on a plane the owner could not leave the player). Full screen hides the system
        // bars, so Back is a swipe that first only shows them: a close button at the top right corner (as Plex has it, in either language), shown with the
        // player's controls, and Back itself closes (onBackPressed, and Android 13's own Back below).
        val root = FrameLayout(this)
        root.setBackgroundColor(Color.BLACK)
        root.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val close = Button(this, null, android.R.attr.borderlessButtonStyle)
        close.text = "✕"
        close.textSize = 24f
        close.setTextColor(Color.WHITE)
        close.contentDescription = getString(R.string.offline_close_player)
        close.setOnClickListener { leave() }
        val dp = resources.displayMetrics.density
        root.addView(close, FrameLayout.LayoutParams((56 * dp).toInt(), (56 * dp).toInt(), Gravity.TOP or Gravity.RIGHT).apply {
            val m = (16 * dp).toInt()
            setMargins(m, m, m, m)
        })
        view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { v -> close.visibility = v })
        setContentView(root)
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { leave() }
        }
        fullScreen()
        val id = intent?.getStringExtra(EXTRA_ID)
        val items = store.read()
        val current = items.firstOrNull { it.id == id && it.copied && !it.removed }
        if (current == null || !store.video(current.id).exists()) {
            Toast.makeText(this, getString(R.string.offline_cannot_play), Toast.LENGTH_LONG).show()
            finish()
            return
        }
        start(current, items)
    }

    private fun start(current: OfflineItem, items: List<OfflineItem>) {
        val list = Offline.playlist(current, items).filter { store.video(it.id).exists() }
        val p = ExoPlayer.Builder(this).build()
        player = p
        // Another app's sound (a call) pauses it; headphones taken off pause it.
        p.setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
        p.setHandleAudioBecomingNoisy(true)
        // The subtitles chosen for this film, else the last choice on this phone, else Hebrew when there are some and
        // then English; the owner changes them with the subtitles button (subtitlesPicked keeps his choice).
        showSubtitles(p, Offline.subtitleChoice(current, store.lastSubChoice()))
        p.addListener(object : Player.Listener {
            override fun onTrackSelectionParametersChanged(parameters: TrackSelectionParameters) = subtitlesPicked(p, parameters)

            override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
                // A tap on Next leaves an episode in the middle: its place is kept as it was at the tap (save() would
                // keep the new episode's; before, the place was the one of the last 10 s' keeping).
                val left = oldPosition.mediaItem?.mediaId ?: return
                if (reason != Player.DISCONTINUITY_REASON_SEEK || left == newPosition.mediaItem?.mediaId) return
                store.change(left) { Offline.withPosition(it, oldPosition.positionMs, it.durationSec * 1000) }
            }

            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                // The film before ended by itself: it is watched. A tap on Next only moves on.
                if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
                    val before = p.getMediaItemAt((p.currentMediaItemIndex - 1).coerceAtLeast(0)).mediaId
                    store.change(before) { Offline.withPosition(it, 0, 0, ended = true) }
                }
                // The next episode starts where it stopped too, with its own subtitles (else the last choice). Not when
                // the same playlist was only set again (a subtitle that came while playing: subtitleArrived).
                if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_AUTO && reason != Player.MEDIA_ITEM_TRANSITION_REASON_SEEK) return
                val item = mediaItem?.mediaId?.let { store.get(it) } ?: return
                showSubtitles(p, Offline.subtitleChoice(item, store.lastSubChoice()))
                val at = Offline.startAt(item.positionMs, item.durationSec * 1000)
                if (at > 0) p.seekTo(at)
            }

            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_ENDED) {
                    save(ended = true)
                    report()
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (!isPlaying) {
                    save()
                    report()
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                AppLog.add("offline", "the player failed: ${error.errorCodeName}")
                Toast.makeText(this@OfflinePlayerActivity, getString(R.string.offline_cannot_play), Toast.LENGTH_LONG).show()
            }
        })
        val start = Offline.startAt(current.positionMs, current.durationSec * 1000)
        p.setMediaItems(list.map { mediaItem(it) }, 0, start)
        view.player = p
        p.prepare()
        p.playWhenReady = true
        // One session at a time: the sound on the phone (PlaybackService) stops; then this player's own controls.
        if (PlaybackService.soundId != null) {
            try {
                startService(android.content.Intent(this, PlaybackService::class.java).setAction(PlaybackService.ACTION_SOUND_STOP))
            } catch (e: Exception) {
                AppLog.add("offline", "the sound on the phone was not stopped: ${e.javaClass.simpleName}")
            }
        }
        controls = OfflineControls(this, p, store)
        main.postDelayed(keep, KEEP_MS)
        OfflineStore.listen(subtitles)
    }

    /** The subtitle part of the player's track settings: the text turned off, a text track chosen by hand, the flags ignored. */
    private fun textKey(t: TrackSelectionParameters): Any = Triple(
        t.disabledTrackTypes.contains(C.TRACK_TYPE_TEXT),
        t.overrides.values.filter { it.type == C.TRACK_TYPE_TEXT },
        t.ignoredTextSelectionFlags,
    )

    /**
     * Sets the player to a choice of subtitles ([Offline.subtitleLanguages]): "off" turns the text off; a language is
     * asked for first, then Hebrew and English; null (nothing ever chosen) is Hebrew, then English. Set by language,
     * never by a track chosen by hand: it holds for the next episode too, and for a subtitle file that comes later.
     */
    private fun showSubtitles(p: ExoPlayer, choice: String?) {
        val langs = Offline.subtitleLanguages(choice)
        val b = p.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setIgnoredTextSelectionFlags(0)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, langs == null)
            .setSelectUndeterminedTextLanguage(true)
        if (langs != null) b.setPreferredTextLanguages(*langs.toTypedArray())
        val wanted = b.build()
        // Before it is set: the player tells of the change (onTrackSelectionParametersChanged), and it is not a tap.
        textSeen = textKey(wanted)
        if (wanted != p.trackSelectionParameters) p.trackSelectionParameters = wanted
    }

    /**
     * The player's track settings changed. When their subtitle part did, the owner tapped in the subtitles menu ("None"
     * or a track): his choice is kept for the film on the screen and as the last choice on this phone (the owner,
     * 9 December 2026: "remember the kind of subtitles"), and the player is set to it by language (showSubtitles).
     * "None" has had two forms in the player's menu (the text turned off, or its flags ignored with no track chosen);
     * both are read as "off". A track that names no language stays as he chose it, for this viewing only.
     */
    private fun subtitlesPicked(p: ExoPlayer, t: TrackSelectionParameters) {
        val key = textKey(t)
        if (key == textSeen) return
        textSeen = key
        val picked = t.overrides.values.firstOrNull { it.type == C.TRACK_TYPE_TEXT && it.trackIndices.isNotEmpty() }
        val choice = Offline.subtitlePicked(
            off = t.disabledTrackTypes.contains(C.TRACK_TYPE_TEXT),
            picked = picked != null,
            language = picked?.let { it.mediaTrackGroup.getFormat(it.trackIndices[0]).language },
        ) ?: return
        val id = p.currentMediaItem?.mediaId ?: return
        store.change(id) { Offline.withSubChoice(it, choice) }
        store.setLastSubChoice(choice)
        AppLog.add("offline", "$id: subtitles chosen: $choice")
        showSubtitles(p, choice)
    }

    /** A subtitle fetched while the player is open: told on the worker's thread, acted on here, on the main one. */
    private val subtitles = OfflineStore.SubtitleListener { id, lang -> main.post { subtitleArrived(id, lang) } }

    /**
     * A subtitle of an item of this playlist came (new, or a newer version): its subtitles are given to the player again
     * (Media3 reads a side subtitle only when the item is set), at the same place, playing or paused as it was, with
     * the same item; the owner's choice of subtitles stays (the player's settings are by language, or off:
     * showSubtitles). Said in a short line when it is the film on the screen (3 December 2026: before, it showed only
     * the next time the film was opened).
     */
    private fun subtitleArrived(id: String, lang: String) {
        val p = player ?: return
        if (isFinishing || isDestroyed) return
        val at = (0 until p.mediaItemCount).firstOrNull { p.getMediaItemAt(it).mediaId == id } ?: return
        val item = store.get(id) ?: return
        if (!store.sub(id, lang).exists()) return
        save()
        val index = p.currentMediaItemIndex
        val position = p.currentPosition
        val items = (0 until p.mediaItemCount).map { if (it == at) mediaItem(item) else p.getMediaItemAt(it) }
        // setMediaItems keeps playWhenReady; the player loads the item again from this place.
        p.setMediaItems(items, index, position)
        if (p.playbackState == Player.STATE_IDLE) p.prepare()
        AppLog.add("offline", "$id: subtitles $lang added to the open player")
        if (at == index) {
            val name = getString(if (lang == "he") R.string.offline_sub_he else R.string.offline_sub_en)
            Toast.makeText(this, getString(R.string.offline_new_subs, name), Toast.LENGTH_SHORT).show()
        }
    }

    private fun mediaItem(item: OfflineItem): MediaItem {
        val subs = item.subtitles.mapNotNull { s ->
            val f = store.sub(item.id, s.lang)
            if (!f.exists()) return@mapNotNull null
            MediaItem.SubtitleConfiguration.Builder(Uri.fromFile(f))
                .setMimeType(MimeTypes.APPLICATION_SUBRIP)
                .setLanguage(s.lang)
                .setLabel(getString(if (s.lang == "he") R.string.offline_sub_he else R.string.offline_sub_en))
                .setSelectionFlags(if (s.lang == "he") C.SELECTION_FLAG_DEFAULT else 0)
                .build()
        }
        // The title and the poster on the phone, for the player and Android's own media controls (no network needed).
        val meta = MediaMetadata.Builder()
            .setTitle(if (item.kind == "episode" && item.showTitle != null) "${item.showTitle} ${Offline.episodeCode(item.season, item.episode)}" else item.title)
            .apply { store.poster(item.id).takeIf { it.exists() }?.let { setArtworkUri(Uri.fromFile(it)) } }
            .build()
        return MediaItem.Builder()
            .setMediaId(item.id)
            .setMediaMetadata(meta)
            .setUri(Uri.fromFile(store.video(item.id)))
            // The copy is Plex's conversion joined into one MPEG-TS file.
            .setMimeType(MimeTypes.VIDEO_MP2T)
            .setSubtitleConfigurations(subs)
            .build()
    }

    /** Every 10 s while it plays: the place is kept on the phone (a phone that dies on the plane loses 10 s at most). */
    private val keep = object : Runnable {
        override fun run() {
            if (player?.isPlaying == true) save()
            main.postDelayed(this, KEEP_MS)
        }
    }

    /** Closes the player: the place kept first (and reported), then back to "On the phone". */
    private fun leave() {
        player?.let {
            save()
            it.pause()
        }
        report()
        finish()
    }

    @Deprecated("Android 12 and older; Android 13+ uses the OnBackInvokedCallback above")
    override fun onBackPressed() = leave()

    /** The place of what plays now, kept in the phone's records (Core hears it later: report). */
    private fun save(ended: Boolean = false) {
        val p = player ?: return
        val id = p.currentMediaItem?.mediaId ?: return
        val duration = p.duration.takeIf { it != C.TIME_UNSET && it > 0 } ?: ((store.get(id)?.durationSec ?: 0) * 1000)
        val pos = p.currentPosition
        store.change(id) { Offline.withPosition(it, pos, duration, ended) }
    }

    private fun report() = OfflineWork.report(this)

    private fun fullScreen() {
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            window.insetsController?.let {
                it.hide(WindowInsets.Type.systemBars())
                it.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) fullScreen()
    }

    override fun onStop() {
        // Out of sight: paused, and the place kept and reported.
        player?.let {
            save()
            it.pause()
        }
        report()
        super.onStop()
    }

    override fun onDestroy() {
        OfflineStore.unlisten(subtitles)
        main.removeCallbacksAndMessages(null)
        save()
        controls?.release()
        controls = null
        view.player = null
        player?.release()
        player = null
        super.onDestroy()
    }

    companion object {
        const val EXTRA_ID = "id"
        private const val KEEP_MS = 10_000L
    }
}
