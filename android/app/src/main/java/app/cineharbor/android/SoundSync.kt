package app.cineharbor.android

/**
 * Sound on the phone: the decisions that keep the phone's sound in step with the picture on the TV, as small functions
 * with no Android classes (plain JVM tests in SoundSyncTest). The player and the looks are in PhoneSoundPlayer.
 *
 * Words: "media time" is the place in the film (ms). The phone's "heard" place is where its sound is as it leaves the
 * phone's output (headphones or its speaker): the player's place, which Media3 already takes from the audio output's own timestamps (Bluetooth's delay
 * included when the phone reports it), less what the owner's headphones add beyond that ([extraLatencyMs]). The gap
 * is the heard place less the TV's place now: above 0 the sound is ahead of the picture.
 */
object SoundSync {
    /** A gap larger than this is closed by a jump (a new start of the sound), not by speed. */
    const val SEEK_ABOVE_MS = 1000L
    /** Within this the speed is plain 1 (no nudging for what nobody hears). */
    const val DEAD_BAND_MS = 40L
    /** The speed never moves more than this from 1: under 3%, which nobody hears in speech. */
    const val MAX_NUDGE = 0.03
    /** A gap is closed by speed over about this long. */
    const val NUDGE_OVER_MS = 10_000.0
    /** A reading of the TV older than this tells nothing about where it is now: hold. */
    const val STALE_AFTER_MS = 10_000L
    /** The longest the sound waits, ready, for the picture to reach its start. */
    const val MAX_WAIT_MS = 6_000L
    /** The longest head start the sound is given when it starts late again and again. */
    const val MAX_LEAD_MS = 8_000L

    /** Core's answer to a look: the TV's place at [atMs] (Core's clock), Core's clock when it answered ([nowMs]). */
    data class Reading(val state: String, val positionMs: Long, val atMs: Long, val nowMs: Long)

    /**
     * The TV's place at the phone's time [t] (the phone's own clock, elapsedRealtime): Core's reading moved on by its
     * age when Core answered, and by the time since, taken from the middle of the look (half of the look's time each
     * way). The two clocks are never compared directly: only lengths of time on each.
     */
    fun tvNow(r: Reading, askedAt: Long, answeredAt: Long, t: Long): Long {
        if (r.state != "playing") return r.positionMs
        val ageAtCore = (r.nowMs - r.atMs).coerceAtLeast(0)
        val sinceAnswer = (t - (askedAt + answeredAt) / 2).coerceAtLeast(0)
        return r.positionMs + ageAtCore + sinceAnswer
    }

    /** Where the phone's sound is heard: the player's place less the headphones' delay it does not know of. */
    fun heard(playerMs: Long, extraLatencyMs: Long): Long = playerMs - extraLatencyMs

    /** Above 0: the sound is ahead of the picture. */
    fun gap(heardMs: Long, tvMs: Long): Long = heardMs - tvMs

    sealed class Step {
        /** Do nothing now: no reading worth acting on, or the sound is still settling after a start. */
        object Hold : Step()
        /** The TV paused (or is loading): the phone pauses too. */
        object Pause : Step()
        /** The TV plays again, close to where the phone stopped: the phone plays on. */
        object Play : Step()
        /** A small gap: play a little slower (sound ahead) or faster (sound behind). */
        data class Rate(val speed: Double) : Step()
        /** A large gap (a jump on the TV, a start, a long hold): the sound starts again at [toMs]. */
        data class Seek(val toMs: Long) : Step()
    }

    /**
     * One look's step. [tvState]: "playing", "paused", "buffering", or "not_known" (Core could not tell: rule 6, an
     * answer that tells nothing changes nothing). [readingAgeMs]: how old Core's reading was when it answered.
     * [phonePlaying]: the phone's sound runs. [mayPlay]: Android lets it play (no call).
     */
    fun decide(tvState: String, readingAgeMs: Long?, gapMs: Long, tvMs: Long, phonePlaying: Boolean, mayPlay: Boolean, settling: Boolean): Step {
        if (settling || !mayPlay) return Step.Hold
        if (tvState == "not_known" || readingAgeMs == null || readingAgeMs > STALE_AFTER_MS) return Step.Hold
        if (tvState == "paused" || tvState == "buffering") return if (phonePlaying) Step.Pause else Step.Hold
        if (tvState != "playing") return Step.Hold
        if (kotlin.math.abs(gapMs) > SEEK_ABOVE_MS) return Step.Seek(tvMs)
        if (!phonePlaying) return Step.Play
        return Step.Rate(speedFor(gapMs))
    }

    /** The speed for a small gap: 1 inside the dead band, else what closes it over about ten seconds, within 3%. */
    fun speedFor(gapMs: Long): Double {
        if (kotlin.math.abs(gapMs) <= DEAD_BAND_MS) return 1.0
        val s = 1.0 - gapMs / NUDGE_OVER_MS
        return s.coerceIn(1.0 - MAX_NUDGE, 1.0 + MAX_NUDGE)
    }

    sealed class Start {
        /** Ready with time to spare: start the sound after [ms], when the picture reaches its place. */
        data class WaitThenPlay(val ms: Long) : Start()
        /** Ready a little late: start now, the speed closes the rest. */
        object PlayNow : Start()
        /** Ready too late (or far too early): start again further ahead, with this head start. */
        data class Again(val leadMs: Long) : Start()
    }

    /**
     * The sound is ready at [startMs] (media time) while the TV is at [tvMs] (heard places, the headphones' delay taken
     * off already). [leadMs]: the head start it was given.
     */
    fun startPlan(startMs: Long, tvMs: Long, leadMs: Long): Start {
        val wait = startMs - tvMs
        return when {
            wait in 0..MAX_WAIT_MS -> Start.WaitThenPlay(wait)
            wait < 0 && -wait <= SEEK_ABOVE_MS -> Start.PlayNow
            wait < 0 -> Start.Again((leadMs * 2 - wait).coerceAtMost(MAX_LEAD_MS))
            // Far ahead (the TV jumped back while the sound loaded): again, at the usual head start.
            else -> Start.Again(leadMs.coerceAtMost(MAX_LEAD_MS))
        }
    }

    /** The way the sound is opened at a place. */
    enum class Open { NEW_ITEM, PREPARE_AND_SEEK, SEEK }

    /**
     * How the sound is opened at a place: ffmpeg's stream is a new one from that place; Plex's conversion is one item the
     * player jumps in, prepared again first when the player stopped (after an error it is idle, and a jump alone never
     * makes it ready: the sound stayed silent, the TV muted, until the owner turned it off).
     */
    fun openHow(hls: Boolean, hasItem: Boolean, stopped: Boolean): Open = when {
        !hls || !hasItem -> Open.NEW_ITEM
        stopped -> Open.PREPARE_AND_SEEK
        else -> Open.SEEK
    }

    /** Outputs that are headphones (Android's AudioDeviceInfo types): wired, USB, Bluetooth classic and LE, hearing aids. */
    private val HEADPHONES = setOf(3 /* WIRED_HEADSET */, 4 /* WIRED_HEADPHONES */, 8 /* BLUETOOTH_A2DP */, 22 /* USB_HEADSET */, 23 /* HEARING_AID */, 26 /* BLE_HEADSET */)

    /** What a play button pressed on the phone does to the phone's sound (the TV's picture is Core's, as always). */
    enum class Button { PAUSE_ALL, PLAY_ALL, NONE }

    /**
     * A button on the phone (the headphones' own, the lock screen, the notification) while the sound is on the phone:
     * pause and play are the whole play's (the owner, Nov 23: "pause via the headphones will pause the playback
     * altogether"). The phone's sound pauses at once, not a second later at the next look; play brings it back afresh
     * with the picture. The rest (jumps, next episode, stop) are the TV's, and the looks follow them.
     */
    fun button(cmd: String): Button = when (cmd) {
        "pause" -> Button.PAUSE_ALL
        "play" -> Button.PLAY_ALL
        else -> Button.NONE
    }

    /** The two places the sound can go, as the log says them. */
    const val TO_HEADPHONES = "headphones"
    const val TO_SPEAKER = "the phone's speaker"

    /**
     * Where Android sends the sound: headphones when any are connected, else the phone's speaker. The owner (Nov 23):
     * "no headphones: play from the phone's speaker; do not insist on headphones". App 1.8.1 ended the sound when none
     * were listed (types 1, 2, 18, 24 on his phone); now it plays from the speaker.
     */
    fun outputKind(outputTypes: Collection<Int>): String = if (outputTypes.any { it in HEADPHONES }) TO_HEADPHONES else TO_SPEAKER

    /** Where the sound goes, for the log: [outputKind] with the output types Android listed. */
    fun outputsSaid(outputTypes: Collection<Int>): String = outputKind(outputTypes) + " (types ${outputsWord(outputTypes)})"

    /**
     * Media3 pauses the phone's sound when the headphones go (Android's "becoming noisy", said only while it plays), so it
     * never bursts out of the speaker; [pausesAllWhenPaused] then pauses the picture too.
     */
    const val HANDLE_BECOMING_NOISY = true

    /**
     * Android paused the sound: why that ends it (the TV's sound comes back), or null for a pause that is not an end.
     * Another app's sound (a video, a voice message): played again at the next look, it would take the sound back from
     * that app every second. The headphones taken off is not an end: it pauses the whole play ([pausesAllWhenPaused]).
     */
    fun endsWhenPaused(reason: Int): String? = when (reason) {
        2 /* Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS */ -> "another app is playing sound"
        else -> null
    }

    /**
     * Why an end that Android made is told to Core (core/src/tv/phonesound.ts PhoneEnd), or null (the same reasons as
     * endsWhenPaused). "no_headphones" is never sent any more: only the app 1.8.1 and older did.
     */
    fun whyWhenPaused(reason: Int): String? = when (reason) {
        2 -> "other_sound"
        else -> null
    }

    /**
     * Android paused the sound because the headphones went: the whole play pauses, the picture on the TV too (the owner,
     * Nov 23: "removing the headphones will also pause the playback"). The sound stays on, the TV stays muted; play goes
     * on from the phone's speaker.
     */
    fun pausesAllWhenPaused(reason: Int): Boolean = reason == 3 /* Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY */

    /**
     * The headphones went while the picture plays and the phone's sound did not (it was loading or waiting for the
     * picture): Android says "becoming noisy" only to a sound that plays, so the outputs tell it. The whole play pauses
     * then too, unless it is paused from the phone already.
     */
    fun pausesAllWhenOutputs(was: String?, now: String, tvPlaying: Boolean, pausedAll: Boolean): Boolean =
        was == TO_HEADPHONES && now == TO_SPEAKER && tvPlaying && !pausedAll

    /**
     * After the phone paused the whole play (the headphones' button, the phone's notification or lock screen, the
     * headphones taken off), its sound waits this long at most for the TV to be seen paused: a pause that Core could not
     * make (the TV still plays) is not waited on for ever (rule 7); the sound then follows the TV again, unless it would
     * come back from the speaker ([pauseWaitsForPlay]): then it waits, silent, for play.
     */
    const val PAUSE_ALL_HOLD_MS = 15_000L

    /**
     * The whole play paused from the phone, since [sinceMs] (elapsedRealtime); [tvSeenPaused]: a look saw the TV paused
     * since, or play was pressed on the phone. [untilPlay]: the sound would come back from the phone's speaker, so it
     * waits for play, past the limit too ([pauseWaitsForPlay]). [pastLimit]: the limit went by with the TV still playing.
     */
    data class PausedAll(val sinceMs: Long, val tvSeenPaused: Boolean = false, val untilPlay: Boolean = false, val pastLimit: Boolean = false)

    /**
     * Whether a pause from the phone waits for play past [PAUSE_ALL_HOLD_MS] ([PausedAll.untilPlay]). The owner (Nov 23):
     * "Removing the headphones will also pause the playback. Pressing play will continue through the phone speaker": the
     * speaker never starts by itself. So the headphones taken off always wait for play, and so does a button's pause when
     * the sound would come back from the speaker (or the outputs could not be read: "could not find out" means silent).
     * A button's pause with the headphones still on keeps the limit: a pause Core could not make is followed again.
     */
    fun pauseWaitsForPlay(headphonesOff: Boolean, output: String?): Boolean = headphonesOff || output != TO_HEADPHONES

    /** The headphones taken off while the play is already paused from the phone (a button's pause): it now waits for play. */
    fun headphonesOffWhilePaused(p: PausedAll): PausedAll = p.copy(untilPlay = true)

    enum class Hold {
        /** The phone's sound stays paused (the TV is paused, or Core's pause is on its way). */
        HOLD,
        /** The TV plays again: the sound starts afresh where the TV is (the re-sync), wherever it goes now. */
        RESYNC,
        /** Nothing to hold any more: the usual step ([decide]). */
        FOLLOW,
    }

    /**
     * One look while the whole play is paused from the phone: what the phone's sound does, and the pause kept (null:
     * over). The sound never plays on while the TV has not been seen paused (the look before Core's pause took would
     * otherwise play it again at once), and comes back afresh where the TV is, so the two are in step after each pause
     * (the headphones' delay is not the speaker's). A pause that waits for play ([PausedAll.untilPlay]) holds past the
     * limit too, silent, until play is pressed or the TV is seen paused and then playing: it waits on the owner, not on
     * Core, and still ends as the sound always does (the owner's off, a minute with no answer, the card's end).
     */
    fun whilePausedAll(p: PausedAll, tvState: String, nowMs: Long): Pair<Hold, PausedAll?> = when {
        tvState == "paused" -> Hold.HOLD to p.copy(tvSeenPaused = true)
        tvState == "playing" && p.tvSeenPaused -> Hold.RESYNC to null
        nowMs - p.sinceMs < PAUSE_ALL_HOLD_MS -> Hold.HOLD to p
        // Never from the speaker by itself: silent until play (the re-sync then starts it where the TV is).
        p.untilPlay -> Hold.HOLD to p.copy(pastLimit = tvState == "playing" || p.pastLimit)
        // Core's pause did not take (the TV plays on after the limit): the sound follows the TV again, afresh.
        tvState == "playing" -> Hold.RESYNC to null
        // Not known, or buffering, after the limit: the usual step (which holds on what tells nothing).
        else -> Hold.FOLLOW to null
    }

    /** The player failed this many times in a row (none ready between): the phone stops, and says why (rule 7). */
    const val MAX_ERRORS_IN_ROW = 5
    fun givesUp(errorsInRow: Int): Boolean = errorsInRow >= MAX_ERRORS_IN_ROW

    /** The wait before the next try after the [errorsInRow]th error: 2, 4, 6, 8 s (about half a minute in all). */
    fun retryAfterMs(errorsInRow: Int): Long = 2_000L * errorsInRow.coerceIn(1, MAX_ERRORS_IN_ROW)

    /** The phone's word for its failed player, told to Core on each look: the HTTP status when a load got one. */
    fun errorWord(httpStatus: Int?, codeName: String): String {
        if (httpStatus != null && httpStatus in 100..599) return "error:http$httpStatus"
        val w = codeName.removePrefix("ERROR_CODE_").lowercase().filter { it in 'a'..'z' || it in '0'..'9' || it == '_' }.take(40)
        return "error:" + w.ifEmpty { "unknown" }
    }

    /** The output types Android listed (AudioDeviceInfo), for the log. */
    fun outputsWord(types: Collection<Int>): String = types.distinct().sorted().joinToString(", ").ifEmpty { "none" }

    /** A look of the TV that failed: after this long with none, the phone stops (the TV's sound comes back at Core). */
    const val GIVE_UP_AFTER_MS = 60_000L
    fun giveUp(failingSinceMs: Long?, nowMs: Long): Boolean = failingSinceMs != null && nowMs - failingSinceMs >= GIVE_UP_AFTER_MS
}
