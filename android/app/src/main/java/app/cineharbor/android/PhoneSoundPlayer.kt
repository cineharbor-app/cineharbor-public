package app.cineharbor.android

import android.content.Context
import android.os.Handler
import android.os.SystemClock
import android.webkit.CookieManager
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.LoadEventInfo
import androidx.media3.exoplayer.source.MediaLoadData
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import kotlin.concurrent.thread

/**
 * Sound on the phone (core/src/tv/phonesound.ts): the sound of what plays on the TV, on this phone (its headphones when
 * connected, otherwise its speaker: wherever Android sends it), kept in step with the picture. Runs inside PlaybackService (a foreground media service). The player (Media3) lives on the main
 * thread; a look thread asks Core once a second where the TV is (with the sign-in the app has), and each answer becomes
 * one step of SoundSync on the main thread: a speed a little off 1, a jump, a pause, or nothing.
 *
 * It ends: on the owner's "off" (the page), when Core says the play ended or the record is gone, after a minute with no
 * answer from home, when another app takes the sound (Android's loss of the audio focus), after five player errors in a row
 * (about half a minute: never a retry for ever, rule 7), or with the card. Each end that is the phone's own tells Core,
 * with why (SoundHttp.stopBody), so the TV's sound comes back at once (Core also ends it a minute after the phone's last
 * look), and then sends the app's log to Core, so the next report carries the phone's own lines.
 *
 * Headphones are never required (the owner, Nov 23): with none the sound plays from the phone's speaker. A pause from
 * the phone (the headphones' own button, the notification, the lock screen) or the headphones taken off pauses the whole
 * play: the sound here at once, and the picture through Core's pause of the TV ([pauseTv], the service's control). It is
 * not an end: the TV stays muted, and play (from the phone, the page or the TV) brings both back, the sound afresh where
 * the TV is (SoundSync.whilePausedAll), from wherever Android sends it now (the speaker once the headphones are off).
 * The speaker never starts by itself: after the headphones are taken off (or a pause with the sound in the speaker) it
 * stays silent until play, even when the TV did not pause (SoundSync.pauseWaitsForPlay).
 */
@OptIn(UnstableApi::class)
class PhoneSoundPlayer(
    private val ctx: Context,
    private val main: Handler,
    private val ended: (String) -> Unit,
    /** Main thread: asks Core to pause the picture on the TV, for [why] (the headphones taken off). */
    private val pauseTv: (String) -> Unit,
) {
    /** The record played now (main thread writes; the bridge reads). */
    @Volatile var id: String? = null
        private set
    private var base: String? = null
    private var player: ExoPlayer? = null
    /** Which run is the current one: a look or a post of an older run does nothing. */
    @Volatile private var gen = 0
    private var hls = false
    private var url: String? = null
    /** ADTS: the media time the stream started at (its own clock starts at 0). */
    private var fromMs = 0L
    private var target = 0L
    private var leadMs = 1_500L
    private var starting = false
    private var settleUntil = 0L
    @Volatile private var seeks = 0
    @Volatile private var lastGap: Long? = null
    private var last: Triple<SoundSync.Reading, Long, Long>? = null
    private var pendingPlay: Runnable? = null
    /** Bluetooth's delay beyond what the phone reports (the "Sync again" button measures nothing; 0 unless learned). */
    private val extraLatencyMs = 0L
    /** The player's errors since it was last ready: five in a row end it (SoundSync.givesUp). */
    private var errorsInRow = 0
    private var pendingRetry: Runnable? = null
    /** Said once per player: ready, and the first piece of sound in (the log tells how far a start got). */
    private var saidReady = false
    private var saidFirstPiece = false
    /** Said once per player: where the sound goes at its first play (headphones or the phone's speaker, for the log). */
    private var saidOutputs = false
    /** Where the sound went last (headphones or the speaker), so a change during the sound is said once. */
    private var outputsWas: String? = null
    private var outputsWatch: android.media.AudioDeviceCallback? = null
    /** The whole play paused from the phone (main thread): the sound holds until the TV plays again after it. */
    private var pausedAll: SoundSync.PausedAll? = null
    /** The player's word for Core, on each look: loading, playing, paused, or error:<code> (main thread writes). */
    @Volatile private var playerWord = "loading"

    /** Main thread. Starts the sound of record [soundId] from Core at [b]; the same record again does nothing. */
    fun start(b: String, soundId: String) {
        if (id == soundId && player != null) return
        stop(null)
        id = soundId
        base = b
        val g = ++gen
        AppLog.add("sound", "on — asking home for the sound")
        thread {
            val src = fetchJson("$b/api/phone-sound/$soundId/source")
            main.post {
                if (g != gen) return@post
                if (src == null) return@post endHere("home did not give the sound", tellCore = true, code = "no_source")
                hls = src.optString("kind") == "hls"
                url = b + src.optString("url")
                makePlayer()
                startLooks(g, b, soundId)
            }
        }
    }

    /** Main thread. Ends the sound ([why] null: quietly, for a new start). */
    fun stop(why: String?) {
        gen++
        pendingPlay?.let { main.removeCallbacks(it) }
        pendingPlay = null
        pendingRetry?.let { main.removeCallbacks(it) }
        pendingRetry = null
        player?.release()
        player = null
        outputsWatch?.let { w -> try { ctx.getSystemService(android.media.AudioManager::class.java).unregisterAudioDeviceCallback(w) } catch (_: Exception) {} }
        outputsWatch = null
        if (why != null && id != null) AppLog.add("sound", "off: $why")
        id = null
        last = null
        starting = false
        lastGap = null
        seeks = 0
        errorsInRow = 0
        saidReady = false
        saidFirstPiece = false
        saidOutputs = false
        outputsWas = null
        pausedAll = null
        playerWord = "loading"
    }

    /**
     * Main thread. The whole play pauses from the phone ([why], for the log): the sound here at once; the caller pauses
     * the TV through Core. Again while paused: nothing (one pause, one log line). [headphonesOff]: the headphones were
     * taken off; then, or when the sound would come back from the speaker, it waits for play (SoundSync.pauseWaitsForPlay).
     */
    fun pauseAll(why: String, headphonesOff: Boolean = false) {
        val p = player ?: return
        if (id == null || pausedAll != null) return
        val untilPlay = SoundSync.pauseWaitsForPlay(headphonesOff, whereNow()?.substringBefore(" ("))
        pausedAll = SoundSync.PausedAll(SystemClock.elapsedRealtime(), untilPlay = untilPlay)
        AppLog.add("sound", "paused with the picture: $why" + if (untilPlay) " — the sound waits for play" else "")
        pendingPlay?.let { main.removeCallbacks(it) }
        pendingPlay = null
        p.playWhenReady = false
        // No gap is told while it is paused on purpose: Core would read the TV running on as the sound drifting.
        lastGap = null
    }

    /** Main thread. Play pressed on the phone after its pause: the sound comes back afresh with the TV's next "playing". */
    fun playAll(why: String) {
        val p = pausedAll ?: return
        if (p.tvSeenPaused) return
        pausedAll = p.copy(tvSeenPaused = true)
        AppLog.add("sound", "play: $why — the sound comes back with the picture")
    }

    /**
     * The headphones went (Android's "becoming noisy", or the outputs): the whole play pauses, once. Already paused from
     * the phone (a button's pause): it now waits for play too, so the speaker never starts by itself.
     */
    private fun headphonesGone(how: String) {
        pausedAll?.let { pa ->
            if (!pa.untilPlay) AppLog.add("sound", "the headphones were taken off ($how) while paused — the sound waits for play")
            pausedAll = SoundSync.headphonesOffWhilePaused(pa)
            return
        }
        val why = "the headphones were taken off ($how)"
        pauseAll(why, headphonesOff = true)
        pauseTv(why)
    }

    /** Main thread. The page's "Sync again": a fresh start where the TV is now. */
    fun resync() {
        val l = last ?: return
        if (player == null) return
        openAt(SoundSync.tvNow(l.first, l.second, l.third, SystemClock.elapsedRealtime()) + leadMs)
    }

    /** Main thread. Ends it here; [code] is Core's word for why (null: the owner's own off). */
    private fun endHere(why: String, tellCore: Boolean, code: String? = null) {
        val sid = id
        val b = base
        stop(why)
        if (sid != null && b != null) thread {
            if (tellCore) post("$b/api/phone-sound/$sid/stop", code)
            // The app's log to Core now (it went only with the page, every 10 minutes): the report carries this end.
            sendLog(b)
        }
        ended(why)
    }

    private fun makePlayer() {
        val headers = mutableMapOf<String, String>()
        base?.let { b -> CookieManager.getInstance().getCookie(b)?.let { headers["Cookie"] = it } }
        val http = DefaultHttpDataSource.Factory()
            .setConnectTimeoutMs(8_000)
            .setReadTimeoutMs(15_000)
            .setAllowCrossProtocolRedirects(false)
            .setDefaultRequestProperties(headers)
        val p = ExoPlayer.Builder(ctx)
            .setMediaSourceFactory(DefaultMediaSourceFactory(http))
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
            // Headphones taken off: Media3 pauses the sound (never out of the speaker by surprise), and the picture is
            // paused too (onPlayWhenReadyChanged, SoundSync.pausesAllWhenPaused).
            .setHandleAudioBecomingNoisy(SoundSync.HANDLE_BECOMING_NOISY)
            .build()
        // Plex's conversion (no ffmpeg on the Mac) carries a very small picture: never decoded.
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, true).build()
        p.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_READY) {
                    errorsInRow = 0
                    if (!saidReady) {
                        saidReady = true
                        AppLog.add("sound", "ready")
                    }
                    if (!p.isPlaying) playerWord = "paused"
                }
                if (state == Player.STATE_READY && starting) ready()
            }
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) playerWord = "playing" else if (!playerWord.startsWith("error:")) playerWord = if (p.playbackState == Player.STATE_READY) "paused" else "loading"
            }
            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                // Another app's sound: the sound goes back to the TV (never taken back from the other app at the next
                // look). The headphones taken off is not an end: the whole play pauses, the TV stays muted.
                if (playWhenReady) return
                val why = SoundSync.endsWhenPaused(reason)
                if (why != null) return endHere(why, tellCore = true, code = SoundSync.whyWhenPaused(reason))
                if (SoundSync.pausesAllWhenPaused(reason)) headphonesGone("Android said so")
            }
            override fun onPlayerError(error: PlaybackException) {
                // Nov 23: every error started again 2 s later, for ever (Plex refused for three minutes, the card said
                // "Starting"). Now a longer wait each time, and the fifth error in a row ends it, told to Core.
                val status = httpStatusOf(error)
                playerWord = SoundSync.errorWord(status, error.errorCodeName)
                errorsInRow++
                val what = (if (status != null) "home answered $status, " else "") + error.errorCodeName
                if (SoundSync.givesUp(errorsInRow)) {
                    AppLog.add("sound", "the player stopped ($what) — $errorsInRow times in a row: giving up")
                    return endHere("the player failed $errorsInRow times in a row", tellCore = true, code = "phone_failed")
                }
                val wait = SoundSync.retryAfterMs(errorsInRow)
                AppLog.add("sound", "the player stopped ($what) — starting again where the TV is in ${wait / 1000} s ($errorsInRow of ${SoundSync.MAX_ERRORS_IN_ROW})")
                // The first error of a run: the app's log to Core now, so a report taken meanwhile has it.
                if (errorsInRow == 1) base?.let { b -> thread { sendLog(b) } }
                pendingRetry?.let { main.removeCallbacks(it) }
                val g = gen
                val r = Runnable { if (g == gen) resync() }
                pendingRetry = r
                main.postDelayed(r, wait)
            }
        })
        p.addAnalyticsListener(object : AnalyticsListener {
            override fun onLoadCompleted(eventTime: AnalyticsListener.EventTime, loadEventInfo: LoadEventInfo, mediaLoadData: MediaLoadData) {
                if (mediaLoadData.dataType == C.DATA_TYPE_MEDIA && !saidFirstPiece) {
                    saidFirstPiece = true
                    AppLog.add("sound", "the first piece of sound came in")
                }
            }
            override fun onLoadError(eventTime: AnalyticsListener.EventTime, loadEventInfo: LoadEventInfo, mediaLoadData: MediaLoadData, error: IOException, wasCanceled: Boolean) {
                // Each failed load with home's answer (Media3 tries a load again by itself before it says an error).
                val st = (error as? HttpDataSource.InvalidResponseCodeException)?.responseCode
                AppLog.add("sound", "a load failed (${if (st != null) "home answered $st" else error.javaClass.simpleName})")
            }
        })
        player = p
        watchOutputs()
    }

    /**
     * Where the sound goes, said in the log when it changes (headphones on or off during the sound): never an end. The
     * headphones gone while the picture plays and the sound did not (loading, waiting): the whole play pauses, as
     * Android's "becoming noisy" does for a sound that plays.
     */
    private fun watchOutputs() {
        try {
            val am = ctx.getSystemService(android.media.AudioManager::class.java)
            outputsWas = whereNow()?.substringBefore(" (")
            val w = object : android.media.AudioDeviceCallback() {
                override fun onAudioDevicesAdded(added: Array<out android.media.AudioDeviceInfo>?) = changed()
                override fun onAudioDevicesRemoved(removed: Array<out android.media.AudioDeviceInfo>?) = changed()
                private fun changed() {
                    val p = player ?: return
                    val now = whereNow() ?: return
                    val word = now.substringBefore(" (")
                    val was = outputsWas
                    if (word == was) return
                    outputsWas = word
                    if (saidOutputs) AppLog.add("sound", "the sound now goes to $now")
                    // A sound that plays is paused by Media3 ("becoming noisy", above): only the one that does not.
                    if (!p.playWhenReady && SoundSync.pausesAllWhenOutputs(was, word, last?.first?.state == "playing", pausedAll != null)) headphonesGone("seen in the outputs")
                    // Already paused from the phone (Android tells nothing to a paused sound): it now waits for play.
                    else if (pausedAll != null && was == SoundSync.TO_HEADPHONES && word == SoundSync.TO_SPEAKER) headphonesGone("seen in the outputs")
                }
            }
            am.registerAudioDeviceCallback(w, main)
            outputsWatch = w
        } catch (e: Exception) {
            AppLog.add("sound", "could not watch the outputs (${e.javaClass.simpleName})")
        }
    }

    /** Where Android sends the sound now (SoundSync.outputsSaid), or null when it could not be read. */
    private fun whereNow(): String? = try {
        val am = ctx.getSystemService(android.media.AudioManager::class.java)
        SoundSync.outputsSaid(am.getDevices(android.media.AudioManager.GET_DEVICES_OUTPUTS).map { it.type })
    } catch (e: Exception) {
        null
    }

    /** Main thread. The sound from media time [at]: a new stream (ADTS) or a jump in Plex's conversion (HLS); played when ready. */
    private fun openAt(at: Long) {
        val p = player ?: return
        val u = url ?: return
        pendingPlay?.let { main.removeCallbacks(it) }
        pendingPlay = null
        target = at.coerceAtLeast(0)
        starting = true
        if (!playerWord.startsWith("error:")) playerWord = "loading"
        p.playWhenReady = false
        p.setPlaybackParameters(PlaybackParameters(1f))
        if (hls) {
            when (SoundSync.openHow(true, p.mediaItemCount > 0, p.playbackState == Player.STATE_IDLE)) {
                SoundSync.Open.NEW_ITEM -> {
                    p.setMediaItem(MediaItem.Builder().setUri(u).setMimeType(MimeTypes.APPLICATION_M3U8).build())
                    p.prepare()
                }
                SoundSync.Open.PREPARE_AND_SEEK -> p.prepare()
                SoundSync.Open.SEEK -> {}
            }
            fromMs = 0
            p.seekTo(target)
        } else {
            fromMs = target
            p.setMediaItem(MediaItem.Builder().setUri("$u?from=${target / 1000}.${(target % 1000).toString().padStart(3, '0')}").setMimeType(MimeTypes.AUDIO_AAC).build())
            p.prepare()
        }
    }

    /** Main thread. Ready at its start: wait for the picture, play now, or start again further ahead (SoundSync.startPlan). */
    private fun ready() {
        // The whole play is paused from the phone: ready, and waiting for the looks to see the TV play again.
        if (pausedAll != null) {
            starting = false
            return
        }
        val l = last ?: return
        // The TV is paused (or loading): the sound waits, ready, and the looks start it once the TV plays (a jump then,
        // since the TV is no longer where the sound was opened).
        if (l.first.state != "playing") {
            starting = false
            return
        }
        val tv = SoundSync.tvNow(l.first, l.second, l.third, SystemClock.elapsedRealtime())
        when (val plan = SoundSync.startPlan(SoundSync.heard(target, extraLatencyMs), tv, leadMs)) {
            is SoundSync.Start.WaitThenPlay -> {
                val g = gen
                val r = Runnable { if (g == gen) go() }
                pendingPlay = r
                main.postDelayed(r, plan.ms)
            }
            SoundSync.Start.PlayNow -> go()
            is SoundSync.Start.Again -> {
                leadMs = plan.leadMs
                AppLog.add("sound", "ready too late — starting again ${leadMs} ms ahead")
                openAt(tv + leadMs)
            }
        }
    }

    private fun go() {
        // Where the sound goes at its first play, for the log only: headphones or the phone's speaker, both fine (the
        // owner, Nov 23; app 1.8.1 ended it here when no headphones were listed).
        if (!saidOutputs) {
            saidOutputs = true
            val where = whereNow()
            outputsWas = where?.substringBefore(" (")
            AppLog.add("sound", if (where != null) "playing on $where" else "playing (the outputs could not be read)")
        }
        starting = false
        pendingPlay = null
        settleUntil = SystemClock.elapsedRealtime() + 1_500
        player?.playWhenReady = true
    }

    /** The HTTP status in a player error, when a load got one (Plex's refusal through Core, a missing sign-in). */
    private fun httpStatusOf(error: PlaybackException): Int? {
        var c: Throwable? = error
        while (c != null) {
            if (c is HttpDataSource.InvalidResponseCodeException) return c.responseCode
            c = c.cause
        }
        return null
    }

    private fun mediaPos(p: ExoPlayer) = if (hls) p.currentPosition else fromMs + p.currentPosition

    /** Main thread: one answer of Core, one step. */
    private fun step(r: SoundSync.Reading, ageMs: Long?, askedAt: Long, answeredAt: Long) {
        val p = player ?: return
        last = Triple(r, askedAt, answeredAt)
        val now = SystemClock.elapsedRealtime()
        val tv = SoundSync.tvNow(r, askedAt, answeredAt, now)
        // The first reading: the sound starts where the TV will be once it is ready.
        if (p.mediaItemCount == 0 && !starting) {
            if (r.state == "playing" || r.state == "paused") openAt(tv + leadMs)
            return
        }
        // Paused from the phone: held until the TV plays again after the pause, then afresh where the TV is.
        pausedAll?.let { pa ->
            val (hold, next) = SoundSync.whilePausedAll(pa, r.state, now)
            pausedAll = next
            when (hold) {
                SoundSync.Hold.HOLD -> {
                    if (next?.pastLimit == true && !pa.pastLimit) AppLog.add("sound", "the TV did not pause within ${SoundSync.PAUSE_ALL_HOLD_MS / 1000} s — the sound stays silent until play is pressed")
                    if (p.playWhenReady) p.playWhenReady = false
                    return
                }
                SoundSync.Hold.RESYNC -> {
                    AppLog.add("sound", if (pa.tvSeenPaused) "the picture plays again — the sound starts again where the TV is" else "the TV did not pause within ${SoundSync.PAUSE_ALL_HOLD_MS / 1000} s — the sound follows it again")
                    openAt(tv + leadMs)
                    return
                }
                SoundSync.Hold.FOLLOW -> {}
            }
        }
        if (starting) return
        val gap = SoundSync.gap(SoundSync.heard(mediaPos(p), extraLatencyMs), tv)
        lastGap = gap
        val settling = now < settleUntil || p.playbackState == Player.STATE_BUFFERING
        val mayPlay = p.playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE
        when (val s = SoundSync.decide(r.state, ageMs, gap, tv, p.playWhenReady, mayPlay, settling)) {
            SoundSync.Step.Hold -> {}
            SoundSync.Step.Pause -> p.playWhenReady = false
            SoundSync.Step.Play -> go()
            is SoundSync.Step.Rate -> if (kotlin.math.abs(p.playbackParameters.speed - s.speed) > 0.001) p.setPlaybackParameters(PlaybackParameters(s.speed.toFloat()))
            is SoundSync.Step.Seek -> {
                seeks++
                AppLog.add("sound", "out of step by ${gap} ms — jumping to where the TV is")
                openAt(s.toMs + leadMs)
            }
        }
    }

    /** The look thread of run [g]: once a second, until a newer run or the end. */
    private fun startLooks(g: Int, b: String, sid: String) = thread {
        var failingSince: Long? = null
        while (g == gen) {
            val askedAt = SystemClock.elapsedRealtime()
            val gap = lastGap
            val q = "?seeks=$seeks" + (gap?.let { "&gap=${it.coerceIn(-9_999_999, 9_999_999)}" } ?: "") + "&player=" + URLEncoder.encode(playerWord, "UTF-8")
            val (code, body) = get("$b/api/phone-sound/$sid/position$q")
            val answeredAt = SystemClock.elapsedRealtime()
            if (g != gen) return@thread
            if (code == 404) {
                main.post { if (g == gen) endHere("home ended it", tellCore = false) }
                return@thread
            }
            if (code == 200 && body != null) {
                failingSince = null
                val state = body.optString("state")
                if (state == "ended") {
                    main.post { if (g == gen) endHere("the play ended", tellCore = false) }
                    return@thread
                }
                val reading = if (body.isNull("positionMs")) null else SoundSync.Reading(state, body.optLong("positionMs"), body.optLong("at"), body.optLong("now"))
                val age = if (body.isNull("ageMs")) null else body.optLong("ageMs")
                main.post { if (g == gen) step(reading ?: SoundSync.Reading("not_known", 0, 0, 0), if (reading == null) null else age, askedAt, answeredAt) }
            } else {
                if (failingSince == null) {
                    failingSince = answeredAt
                    AppLog.add("sound", "no answer from home ($code) — holding")
                }
                if (SoundSync.giveUp(failingSince, answeredAt)) {
                    main.post { if (g == gen) endHere("no answer from home for a minute", tellCore = true, code = "phone_lost_home") }
                    return@thread
                }
            }
            try {
                Thread.sleep((1_000 - (SystemClock.elapsedRealtime() - askedAt)).coerceIn(200, 1_000))
            } catch (e: InterruptedException) {
                return@thread
            }
        }
    }

    private fun get(u: String): Pair<Int, JSONObject?> {
        var c: HttpURLConnection? = null
        return try {
            val conn = URL(u).openConnection() as HttpURLConnection
            c = conn
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 5_000
            conn.readTimeout = 5_000
            base?.let { b -> CookieManager.getInstance().getCookie(b)?.let { conn.setRequestProperty("Cookie", it) } }
            val code = conn.responseCode
            code to (if (code == 200) JSONObject(conn.inputStream.bufferedReader().readText()) else null)
        } catch (e: Exception) {
            0 to null
        } finally {
            c?.disconnect()
        }
    }

    private fun fetchJson(u: String): JSONObject? = get(u).let { if (it.first == 200) it.second else null }

    /**
     * The phone's stop, with why ([code], Core's word; null for the owner's off). JSON with a body ("{}" at least): an
     * empty POST is labelled by Android as a form, and Core answered it 415 (Nov 23).
     */
    private fun post(u: String, code: String?) {
        val b = base
        val cookie = try { b?.let { CookieManager.getInstance().getCookie(it) } } catch (e: Exception) { null }
        val st = SoundHttp.postJson(u, SoundHttp.stopBody(code), cookie)
        if (st in 200..299) AppLog.add("sound", "told home it is off ($st)")
        else AppLog.add("sound", "could not tell home it is off (${if (st == 0) "no answer" else "home answered $st"}) — home ends it within a minute")
    }

    /** The app's log to Core now, as the page sends it (the same phone's name and version), on a background thread. */
    private fun sendLog(b: String) {
        try {
            val device = "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL} · Android ${android.os.Build.VERSION.RELEASE}"
            val version = ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "?"
            val cookie = CookieManager.getInstance().getCookie(b)
            SoundHttp.postJson("$b/api/app/log", SoundHttp.logBody(device, version, AppLog.json()), cookie)
        } catch (e: Exception) {
            // The log goes with the page anyway (at its load and every 10 minutes).
        }
    }
}
