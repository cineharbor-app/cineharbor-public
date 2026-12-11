package app.cineharbor.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * While something plays on a TV: a media notification (also on the lock screen) with the title, the
 * TV, the position and play/pause/back/forward — the mini player without opening the app. It asks
 * CineHarbor every 5 s what is playing, and goes away by itself when nothing is, or when home has not
 * answered for 5 minutes. When home does not answer it says so on the card, and tries the other saved address.
 */
class PlaybackService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private var session: MediaSession? = null
    /** The address polled; also changed by the poll thread when the other address answers (under [lock]). */
    @Volatile private var base: String? = null
    @Volatile private var running = false
    /**
     * Which poll is the current one (written under [lock]). A start that reaches the service after the poll
     * decided to end, but before its posted end ran, begins a newer one, and the older one's end then does
     * nothing. One that reaches it after that end runs on the same service ([finish]).
     */
    @Volatile private var pollGen = 0
    /** The current poll decided to end, and its end is posted to the main thread (under [lock]). */
    @Volatile private var pollEnded = false
    /** The current poll's thread (main thread only): woken when the address changes. */
    private var pollThread: Thread? = null
    /** The id of the newest start this instance has seen (main thread only): finish stops only with it. */
    private var lastStartId = 0
    @Volatile private var current: JSONObject? = null
    private var art: Pair<String, Bitmap?>? = null
    @Volatile private var lastEpisodeJump = 0L
    /** Sound on the phone (PhoneSoundPlayer): made on its first start, ended with the card. */
    private var sound: PhoneSoundPlayer? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Main thread, like finish: the newest start this instance has seen, which finish stops with.
        lastStartId = startId
        val kind = when (intent?.action) {
            ACTION_CONTROL, ACTION_SOUND_STOP, ACTION_SOUND_RESYNC -> Rules.StartKind.BUTTON
            ACTION_BASE -> Rules.StartKind.ADDRESS
            else -> Rules.StartKind.SHOW
        }
        // No poll runs (no card, or it just ended): a button or an address has nothing to act on, and ends with
        // its own start id, so a newer start Android already holds still runs here (Rules.startEndsWithoutPoll).
        if ((!running || session == null) && Rules.startEndsWithoutPoll(kind)) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        // Sound on the phone: the page's "off" and "Sync again".
        if (intent?.action == ACTION_SOUND_STOP) {
            sound?.stop("turned off on the page")
            soundChanged()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_SOUND_RESYNC) {
            sound?.resync()
            return START_NOT_STICKY
        }
        // A button in the notification.
        if (kind == Rules.StartKind.BUTTON) {
            val cmd = intent?.getStringExtra("cmd")
            if (intent != null && cmd != null) control(cmd, if (intent.hasExtra("value")) intent.getLongExtra("value", 0) else null, from = "the notification")
            return START_NOT_STICKY
        }
        // The app moved between home and outside: poll the new address now. Nothing else changes (the
        // card, the foreground).
        if (kind == Rules.StartKind.ADDRESS) {
            val b = intent?.getStringExtra(EXTRA_BASE)?.trimEnd('/')
            if (!b.isNullOrEmpty() && b != base) {
                setBase(b)
                AppLog.add("notification", "the app moved to the other address — the card follows")
                pollThread?.interrupt()
            }
            return START_NOT_STICKY
        }
        val asked = intent?.getStringExtra(EXTRA_BASE)?.trimEnd('/')?.takeIf { it.isNotEmpty() }
        val moved = asked != null && asked != base
        if (asked != null) setBase(asked)
        if (base == null) {
            // With its own start id, like every other end.
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (session == null) setUp()
        // Must be in the foreground at once (Android's rule): the notification, updated when known. Android 12+ may
        // refuse it to a start that arrives while the app is away.
        val inForeground = startInForeground(build(current))
        val step = synchronized(lock) {
            // No poll, or one that has just decided to end: a new one (the older one's end then does nothing).
            val s = Rules.cardStart(inForeground, running, pollEnded)
            if (s == Rules.CardStart.NEW_POLL) startPolling()
            if (s != Rules.CardStart.END) {
                owner = this
                alive = true
                aliveBase = base
            }
            s
        }
        // Refused: the card ends quietly, poll and all, with the newest start (finish). The page tells the app again
        // every 30 s while something plays, so the card comes back when Android allows it.
        if (step == Rules.CardStart.END) {
            finish()
            return START_NOT_STICKY
        }
        if (moved) pollThread?.interrupt()
        // Sound on the phone: the page's "on" starts the card (above) and the sound of that record.
        val sid = intent?.getStringExtra(EXTRA_SOUND)
        val b = base
        if (intent?.action == ACTION_SOUND_START && sid != null && Regex("^[0-9a-f]{32}$").matches(sid) && b != null) {
            // One session at a time: the offline player (a copy on the phone) gives way to the sound on the phone.
            OfflineControls.current?.giveWay()
            // The headphones taken off pause the whole play: the TV's picture through Core, like the card's pause.
            val p = sound ?: PhoneSoundPlayer(this, main, { soundChanged() }, { why -> control("pause", from = why) }).also { sound = it }
            p.start(b, sid)
            soundId = sid
            soundChanged()
        }
        return START_NOT_STICKY
    }

    /** Main thread. The sound on the phone started or ended: the volume keys follow it (the phone, or the TV). */
    private fun soundChanged() {
        soundId = sound?.id
        val s = session ?: return
        if (soundId != null) s.setPlaybackToLocal(android.media.AudioAttributes.Builder().setUsage(android.media.AudioAttributes.USAGE_MEDIA).build())
        else volume?.let { s.setPlaybackToRemote(it) }
        current?.let { getSystemService(NotificationManager::class.java).notify(ID, build(it)) }
    }

    /** Under [lock], on the main thread. */
    private fun startPolling() {
        running = true
        pollEnded = false
        val g = ++pollGen
        pollThread = thread { loop(g) }
    }

    private fun setBase(b: String) {
        synchronized(lock) {
            base = b
            if (owner === this) aliveBase = b
        }
    }

    /** The other address answered: it becomes the one polled, unless the app moved the card meanwhile. */
    private fun adopt(asked: String, answered: String): Boolean = synchronized(lock) {
        if (base != asked) return@synchronized false
        base = answered
        if (owner === this) aliveBase = answered
        true
    }

    private fun setUp() {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            val ch = NotificationChannel(CHANNEL, "מה מתנגן בטלוויזיה · Playing on TV", NotificationManager.IMPORTANCE_LOW)
            ch.setShowBadge(false)
            nm.createNotificationChannel(ch)
        }
        val s = MediaSession(this, "CineHarbor")
        s.setCallback(object : MediaSession.Callback() {
            // Also the headphones' own button (Android sends it to this session): the whole play, the phone's sound too.
            override fun onPlay() = control("play", from = FROM_BUTTONS)
            override fun onPause() = control("pause", from = FROM_BUTTONS)
            override fun onRewind() = control("skip", -10)
            override fun onFastForward() = control("skip", 30)
            // ⏮ ⏭ mean previous / next episode (only offered for an episode that has one).
            override fun onSkipToNext() {
                lastEpisodeJump = System.currentTimeMillis()
                control("next")
            }
            override fun onSkipToPrevious() {
                lastEpisodeJump = System.currentTimeMillis()
                control("prev")
            }
            override fun onCustomAction(action: String, extras: android.os.Bundle?) {
                when (action) {
                    REW -> control("skip", -10)
                    FF -> control("skip", 30)
                }
            }
            override fun onSeekTo(pos: Long) = control("seek", pos)
            override fun onStop() = control("stop")
        })
        s.isActive = true
        session = s
    }

    /**
     * Main thread. The service's only call of startForeground, inside a try: true when Android put the card in the
     * foreground. A refusal (on Android 12+ a start that arrives while the app is away may get one) used to be thrown
     * out of onStartCommand and stopped the app; now it is one log line, and the caller ends the card.
     */
    private fun startInForeground(n: Notification): Boolean = try {
        if (Build.VERSION.SDK_INT >= 29) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        else startForeground(ID, n)
        true
    } catch (e: Exception) {
        AppLog.add("notification", "Android did not allow the card now (${e.javaClass.simpleName}) — it comes back when the page says again that something plays")
        false
    }

    /**
     * Asks CineHarbor at [b] what plays (with the sign-in the app has, for outside home). Null for anything
     * that is not a readable answer. Redirects are not followed: an ended Cloudflare sign-in is then a clean
     * failure (a redirect to the sign-in), not a sign-in page that fails to read. [logIt]: the first failure
     * of a streak says why in the phone log.
     */
    private fun fetchNow(b: String, logIt: Boolean): JSONArray? {
        var c: HttpURLConnection? = null
        return try {
            val who = current?.optString("player")?.takeIf { it.isNotEmpty() }
            val conn = URL("$b/api/tvs/now" + (who?.let { "?volume=" + java.net.URLEncoder.encode(it, "UTF-8") } ?: "")).openConnection() as HttpURLConnection
            c = conn
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 8000
            conn.readTimeout = 8000
            CookieManager.getInstance().getCookie(b)?.let { conn.setRequestProperty("Cookie", it) }
            val code = conn.responseCode
            if (code == 200) {
                JSONArray(conn.inputStream.bufferedReader().readText())
            } else {
                if (logIt) AppLog.add("notification", if (code in 300..399 || code == 401) "no answer from home: signed out ($code)" else "no answer from home: status $code")
                null
            }
        } catch (e: Exception) {
            if (logIt) AppLog.add("notification", "no answer from home: ${e.javaClass.simpleName}")
            null
        } finally {
            c?.disconnect()
        }
    }

    /**
     * The poll [g]: every 5 s, one answer for Rules.PollTracker (an item, nothing, or no readable answer),
     * which says what the card does. It ends when a newer poll starts, or the service ends.
     */
    private fun loop(g: Int) {
        val tracker = Rules.PollTracker()
        val prefs = getSharedPreferences("cineharbor", MODE_PRIVATE)
        while (running && g == pollGen) {
            val b = base ?: break
            // After two failures in a row: the other saved address and this one in turn.
            val addr = Rules.pollAddress(b, prefs.getString("lan", null), prefs.getString("remote", null), tracker.failedInRow)
            val list = fetchNow(addr, logIt = tracker.failedInRow == 0)
            if (!running || g != pollGen) return
            // The app moved the card while this poll ran: a failure says nothing about the new address.
            if (list == null && base != b) continue
            if (list != null && addr != b && adopt(b, addr)) AppLog.add("notification", "home answered on the other address — the card uses it now")
            val pick = list?.let { l ->
                (0 until l.length()).map { l.getJSONObject(it) }.let { all ->
                    all.firstOrNull { it.optString("player") == current?.optString("player") } ?: all.firstOrNull()
                }
            }
            val answer = when {
                list == null -> Rules.Poll.FAILED
                pick == null -> Rules.Poll.EMPTY
                else -> Rules.Poll.ITEM
            }
            // Nothing plays. Between two episodes (the next one is on its way: picked here, or at the end of
            // an episode) the end waits up to 3 minutes; otherwise 1 minute.
            val c = current
            val betweenEpisodes = System.currentTimeMillis() - lastEpisodeJump < 180_000 ||
                (c != null && c.optString("kind") == "episode" && c.optLong("duration") - c.optLong("time") < 4 * 60_000)
            val wasStale = tracker.stale
            when (tracker.answer(answer, SystemClock.elapsedRealtime(), betweenEpisodes)) {
                Rules.PollStep.SHOW -> if (pick != null) {
                    current = pick
                    loadArt(pick)
                    main.post { show(pick) }
                }
                Rules.PollStep.WAITING_CARD -> if (c != null) main.post { waiting(c) }
                Rules.PollStep.STALE -> {
                    if (!wasStale) AppLog.add("notification", "no answer from home for a while — the card says so")
                    if (c != null) main.post { stale(c) }
                }
                Rules.PollStep.KEEP -> {}
                Rules.PollStep.END -> {
                    val why = if (answer == Rules.Poll.FAILED) "no answer from home for 5 minutes" else "nothing plays"
                    synchronized(lock) {
                        if (g != pollGen) return
                        pollEnded = true
                        // From now on the page's call starts the card again (a start from now on begins a new poll).
                        if (owner === this) alive = false
                    }
                    main.post { endPolling(g, why) }
                    return
                }
            }
            try {
                Thread.sleep(5000)
            } catch (e: InterruptedException) {
                // Woken: the address changed. Poll it now.
            }
        }
    }

    /** Main thread: the poll [g] decided to end. Unless a start meanwhile began a newer poll, the card goes. */
    private fun endPolling(g: Int, why: String) {
        synchronized(lock) {
            if (g != pollGen || !pollEnded) return
        }
        AppLog.add("notification", "the card ends: $why")
        finish()
    }

    private fun loadArt(n: JSONObject) {
        val thumb = n.optString("thumb", "")
        if (thumb.isEmpty() || art?.first == thumb) return
        val bmp = try {
            val c = URL(base + thumb).openConnection() as HttpURLConnection
            c.connectTimeout = 8000
            c.readTimeout = 8000
            CookieManager.getInstance().getCookie(base)?.let { c.setRequestProperty("Cookie", it) }
            BitmapFactory.decodeStream(c.inputStream)
        } catch (e: Exception) {
            null
        }
        art = thumb to bmp
    }

    private fun show(n: JSONObject) {
        val s = session ?: return
        val playing = n.optString("state") != "paused"
        val duration = n.optLong("duration")
        // Where it is now: the reported position, moved on by the time since (while playing).
        val since = (System.currentTimeMillis() - n.optLong("at", System.currentTimeMillis())).coerceIn(0, 60_000)
        val pos = (n.optLong("time") + if (playing) since else 0).coerceAtMost(if (duration > 0) duration else Long.MAX_VALUE)
        val title = n.optString("title")
        val ep = n.optString("episode", "").takeIf { it.isNotEmpty() && it != "null" }
        val meta = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, listOfNotNull(ep, "📺 " + n.optString("name")).joinToString(" · "))
            .putLong(MediaMetadata.METADATA_KEY_DURATION, duration)
        art?.second?.let { meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it) }
        s.setMetadata(meta.build())
        // Lock screen / media controls: back 10 s and forward 30 s with their own icons (not ⏮ ⏭, which
        // mean "previous / next item"); ⏭ only for an episode, and then it means the next episode.
        val hasNext = n.optString("kind") == "episode" && n.optBoolean("hasNext")
        var actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SEEK_TO or PlaybackState.ACTION_STOP
        if (hasNext) actions = actions or PlaybackState.ACTION_SKIP_TO_NEXT
        if (n.optString("kind") == "episode" && n.optBoolean("hasPrev")) actions = actions or PlaybackState.ACTION_SKIP_TO_PREVIOUS
        s.setPlaybackState(
            PlaybackState.Builder()
                .setActions(actions)
                .addCustomAction(PlaybackState.CustomAction.Builder(REW, "−10", R.drawable.ic_rew10).build())
                .addCustomAction(PlaybackState.CustomAction.Builder(FF, "+30", R.drawable.ic_ff30).build())
                .setState(if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, pos, if (playing) 1f else 0f, android.os.SystemClock.elapsedRealtime())
                .build(),
        )
        remoteVolume(n)
        getSystemService(NotificationManager::class.java).notify(ID, build(n))
    }

    private var volume: android.media.VolumeProvider? = null

    /**
     * It plays on the TV, not the phone: Android is told so, and then the phone's volume buttons (lock
     * screen too) turn the TV's volume up and down.
     */
    private fun remoteVolume(n: JSONObject) {
        val s = session ?: return
        if (!n.optBoolean("canVolume")) return
        // The sound is on the phone (its headphones or its speaker): the volume keys are the phone's (soundChanged gives them back after).
        if (sound?.id != null) return
        val level = n.optJSONObject("volume")?.optInt("level", -1) ?: -1
        val v = volume
        if (v == null) {
            val p = object : android.media.VolumeProvider(VOLUME_CONTROL_RELATIVE, 100, if (level >= 0) level else 0) {
                override fun onAdjustVolume(direction: Int) {
                    if (direction == 0) return
                    currentVolume = (currentVolume + direction).coerceIn(0, 100)
                    control("volume", if (direction > 0) "up" else "down")
                }
            }
            volume = p
            s.setPlaybackToRemote(p)
        } else if (level >= 0 && v.currentVolume != level) v.currentVolume = level
    }

    /** Between two titles: the last one shown as "loading" until the next one plays. */
    private fun waiting(n: JSONObject) {
        val copy = JSONObject(n.toString()).put("state", "paused").put("episode", "⏳ …")
        show(copy)
    }

    /**
     * Home does not answer: the last item, paused where Core last saw it (the lock screen stops moving it),
     * with a line that says so. The buttons stay (a press still tries); the next answer shows the real state.
     */
    private fun stale(n: JSONObject) {
        val copy = JSONObject(n.toString()).put("state", "paused").put("episode", STALE_LINE)
        show(copy)
    }

    private fun action(icon: Int, label: String, cmd: String, value: Long? = null): Notification.Action {
        val i = Intent(this, PlaybackService::class.java).setAction(ACTION_CONTROL).putExtra("cmd", cmd)
        if (value != null) i.putExtra("value", value)
        val pi = PendingIntent.getService(this, (cmd + value).hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        @Suppress("DEPRECATION")
        return Notification.Action.Builder(icon, label, pi).build()
    }

    private fun build(n: JSONObject?): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else @Suppress("DEPRECATION") Notification.Builder(this)
        b.setSmallIcon(R.drawable.ic_stat_play)
            .setContentIntent(open)
            .setOngoing(true)
            .setShowWhen(false)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
        if (n == null) {
            b.setContentTitle("CineHarbor").setContentText("…")
            return b.build()
        }
        val playing = n.optString("state") != "paused"
        val ep = n.optString("episode", "").takeIf { it.isNotEmpty() && it != "null" }
        b.setContentTitle(n.optString("title"))
            .setContentText(listOfNotNull(ep, "📺 " + n.optString("name"), if (sound?.id != null) "📱🔊" else null).joinToString(" · "))
            .addAction(action(R.drawable.ic_rew10, "−10", "skip", -10))
            .addAction(if (playing) action(android.R.drawable.ic_media_pause, "השהה · Pause", "pause") else action(android.R.drawable.ic_media_play, "נגן · Play", "play"))
            .addAction(action(R.drawable.ic_ff30, "+30", "skip", 30))
            .setStyle(Notification.MediaStyle().setMediaSession(session?.sessionToken).setShowActionsInCompactView(0, 1, 2))
        art?.second?.let { b.setLargeIcon(it) }
        return b.build()
    }

    /**
     * A button in the notification / lock screen / headphones: to CineHarbor, like the mini player does. With the sound on
     * the phone, pause and play are the whole play's (the owner, Nov 23): the phone's sound pauses here at once (the TV
     * follows Core), and comes back afresh with the picture (SoundSync.whilePausedAll). [from]: who asked, for the log.
     */
    private fun control(cmd: String, value: Any? = null, from: String? = null) {
        when (SoundSync.button(cmd)) {
            SoundSync.Button.PAUSE_ALL -> sound?.pauseAll(from ?: cmd)
            SoundSync.Button.PLAY_ALL -> sound?.playAll(from ?: cmd)
            SoundSync.Button.NONE -> {}
        }
        val n = current ?: return
        val b = base ?: return
        // Shown at once (the TV confirms on the next look).
        if (cmd == "pause" || cmd == "play") {
            n.put("state", if (cmd == "pause") "paused" else "playing")
            show(n)
        }
        thread {
            try {
                val c = URL("$b/api/tvs/control").openConnection() as HttpURLConnection
                c.requestMethod = "POST"
                c.doOutput = true
                c.connectTimeout = 8000
                c.readTimeout = 15000
                c.setRequestProperty("content-type", "application/json")
                CookieManager.getInstance().getCookie(b)?.let { c.setRequestProperty("Cookie", it) }
                val body = JSONObject().put("player", n.optString("player")).put("action", cmd)
                if (value != null) body.put("value", value)
                c.outputStream.use { it.write(body.toString().toByteArray()) }
                AppLog.add("notification", "$cmd → ${c.responseCode}")
            } catch (e: Exception) {
                AppLog.add("notification", "$cmd failed: ${e.message}")
            }
        }
        if (cmd == "stop") main.postDelayed({ finish() }, 1500)
    }

    /**
     * Main thread. The card goes. The service stops only with the newest start it has seen: Android counts a
     * start when it is sent, and a start the page sends as the card ends reaches the main thread only after
     * this end, which was already posted. Android then refuses the stop, and that start runs on this same
     * service: a new session, the foreground again and a new poll (Rules.startEndsWithoutPoll), so the card goes
     * on. It used to be stopped with everything else, while the TV played.
     */
    private fun finish() {
        // The card goes: the sound on the phone with it (Core puts the TV's sound back when the play ended).
        sound?.stop("the card ended")
        soundId = null
        // An end its poll had already posted (a refused start can come between the two) then does nothing: the card
        // is ended once, and a start that goes on begins a newer poll anyway.
        synchronized(lock) { pollGen++ }
        running = false
        gone()
        session?.isActive = false
        session?.release()
        session = null
        // It belonged to that session: a start that goes on makes a new one for its new session (remoteVolume).
        volume = null
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE) else @Suppress("DEPRECATION") stopForeground(true)
        if (!stopSelfResult(lastStartId)) AppLog.add("notification", "a new start came as the card ended — the card goes on")
    }

    override fun onDestroy() {
        // A stop's delayed finish, or an end, posted before the service ended: nothing of it may run now.
        main.removeCallbacksAndMessages(null)
        // And an end the poll posts after this (it checked `running` just before): its poll is no longer the
        // current one, so endPolling does nothing, and the poll stops at its next check. Without this, a finish could
        // run on the ended service and log a start that never came.
        synchronized(lock) { pollGen++ }
        running = false
        gone()
        sound?.stop("the app's service ended")
        soundId = null
        session?.release()
        session = null
        super.onDestroy()
    }

    /** This instance no longer shows the card: the page's next call starts it again. */
    private fun gone() {
        synchronized(lock) {
            if (owner === this) {
                owner = null
                alive = false
                aliveBase = null
            }
        }
    }

    companion object {
        /**
         * A card is up and its poll runs, and the address it polls: read by the activity (Rules.startNeeded,
         * Rules.tellNeeded). In the process, like the service: when the process dies, both are gone, which is
         * the truth. Written under [lock], only by the instance that set them ([owner]).
         */
        @Volatile var alive = false
            private set
        @Volatile var aliveBase: String? = null
            private set
        @Volatile private var owner: PlaybackService? = null
        private val lock = Any()

        const val CHANNEL = "playing_on_tv"
        const val ID = 42
        const val EXTRA_BASE = "base"
        const val ACTION_CONTROL = "app.cineharbor.android.CONTROL"
        /** Only a new address for a running card ([EXTRA_BASE]); never starts or redraws one. */
        const val ACTION_BASE = "app.cineharbor.android.BASE"
        /** The stale card's line: a Hebrew word first, so the line is laid out right to left. */
        const val STALE_LINE = "⚠ אין תשובה מהבית · No answer from home"
        /** Sound on the phone: start the sound of record [EXTRA_SOUND] (and the card), stop it, jump it to the TV. */
        const val ACTION_SOUND_START = "app.cineharbor.android.SOUND_START"
        const val ACTION_SOUND_STOP = "app.cineharbor.android.SOUND_STOP"
        const val ACTION_SOUND_RESYNC = "app.cineharbor.android.SOUND_RESYNC"
        const val EXTRA_SOUND = "sound"
        /** The record whose sound plays now, for the page (the bridge's phoneSoundId); null: none. */
        @Volatile var soundId: String? = null
            private set
        /** Who asked, for the sound's log: the media session's play and pause (headphones, lock screen, a watch). */
        const val FROM_BUTTONS = "the headphones' button or the lock screen"
        const val REW = "rew10"
        const val FF = "ff30"
    }
}
