package app.cineharbor.android

import app.cineharbor.android.SoundSync.Reading
import app.cineharbor.android.SoundSync.Start
import app.cineharbor.android.SoundSync.Step
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Sound on the phone: how the phone keeps its sound in step with the TV's picture (SoundSync). */
class SoundSyncTest {
    @Test
    fun `the TV's place is Core's reading moved on by its age and by the time since the middle of the look`() {
        // Core read 600 s at its 10 000 and answered at its 10 400; the look went out at the phone's 50 000 and came
        // back at 50 200 (its middle: 50 100). At the phone's 51 100: 600 000 + 400 + 1000.
        val r = Reading("playing", 600_000, 10_000, 10_400)
        assertEquals(601_400, SoundSync.tvNow(r, 50_000, 50_200, 51_100))
        // Paused: it stays where it is, however old.
        assertEquals(600_000, SoundSync.tvNow(r.copy(state = "paused"), 50_000, 50_200, 99_000))
        // Core's clock and the phone's are never compared: a Core clock far from the phone's changes nothing.
        val far = Reading("playing", 600_000, 9_000_010_000, 9_000_010_400)
        assertEquals(601_400, SoundSync.tvNow(far, 50_000, 50_200, 51_100))
    }

    @Test
    fun `the headphones' delay the phone does not know of is taken off the heard place`() {
        assertEquals(599_800, SoundSync.heard(600_000, 200))
        assertEquals(200, SoundSync.gap(SoundSync.heard(600_400, 200), 600_000))
        assertEquals(0, SoundSync.gap(SoundSync.heard(600_000, 0), 600_000))
    }

    @Test
    fun `a small gap is closed by a speed under 3 percent off, and inside the dead band the speed is 1`() {
        assertEquals(Step.Rate(1.0), decide(gap = 30))
        assertEquals(Step.Rate(1.0), decide(gap = -40))
        // 200 ms ahead: play 2% slower (closed in about ten seconds).
        assertEquals(0.98, (decide(gap = 200) as Step.Rate).speed, 1e-9)
        assertEquals(1.02, (decide(gap = -200) as Step.Rate).speed, 1e-9)
        // Never more than 3%, however large the gap below a jump.
        assertEquals(0.97, (decide(gap = 900) as Step.Rate).speed, 1e-9)
        assertEquals(1.03, (decide(gap = -1000) as Step.Rate).speed, 1e-9)
    }

    @Test
    fun `a gap of more than a second is a jump to where the TV is`() {
        assertEquals(Step.Seek(600_000), decide(gap = 1001))
        assertEquals(Step.Seek(600_000), decide(gap = -5_000))
    }

    @Test
    fun `a pause on the TV pauses the phone, and the TV playing again plays it on or jumps`() {
        assertEquals(Step.Pause, decide(state = "paused", gap = 0))
        assertEquals(Step.Pause, decide(state = "buffering", gap = 0))
        assertEquals(Step.Hold, decide(state = "paused", gap = 0, phonePlaying = false))
        assertEquals(Step.Play, decide(gap = 300, phonePlaying = false))
        // The TV jumped while paused: the phone jumps with it.
        assertEquals(Step.Seek(600_000), decide(gap = -90_000, phonePlaying = false))
    }

    @Test
    fun `an answer that tells nothing changes nothing`() {
        assertEquals(Step.Hold, decide(state = "not_known", gap = 5_000))
        assertEquals(Step.Hold, decide(age = null, gap = 5_000))
        assertEquals(Step.Hold, decide(age = 10_001, gap = 5_000))
        // Settling after a start, or held by Android (a call): no correction.
        assertEquals(Step.Hold, decide(gap = 5_000, settling = true))
        assertEquals(Step.Hold, decide(gap = 5_000, mayPlay = false))
    }

    @Test
    fun `a sound ready early waits for the picture, a little late plays now, too late starts again further ahead`() {
        assertEquals(Start.WaitThenPlay(400), SoundSync.startPlan(601_500, 601_100, 1_500))
        assertEquals(Start.PlayNow, SoundSync.startPlan(601_500, 602_300, 1_500))
        // 2.5 s late with a 1.5 s head start: again with 1.5 * 2 + 2.5 = 5.5 s.
        assertEquals(Start.Again(5_500), SoundSync.startPlan(601_500, 604_000, 1_500))
        assertEquals(Start.Again(SoundSync.MAX_LEAD_MS), SoundSync.startPlan(601_500, 620_000, 4_000))
        // The TV jumped back while the sound loaded: again, at the usual head start.
        assertEquals(Start.Again(1_500), SoundSync.startPlan(700_000, 601_000, 1_500))
    }

    @Test
    fun `a minute with no answer from home stops the phone, and the TV's sound comes back at Core`() {
        assertFalse(SoundSync.giveUp(null, 1_000_000))
        assertFalse(SoundSync.giveUp(1_000_000, 1_059_999))
        assertTrue(SoundSync.giveUp(1_000_000, 1_060_000))
    }

    @Test
    fun `with no headphones the sound plays from the phone's speaker, and the outputs seen are only told`() {
        // The owner, Nov 23: "no headphones: play from the phone's speaker; do not insist on headphones". Nothing in the
        // outputs ends it: they are said in the log, as headphones or the phone's speaker.
        val speaker = listOf(android.media.AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, 18 /* TELEPHONY */, 24 /* BUILTIN_SPEAKER_SAFE */)
        assertEquals("the phone's speaker (types 1, 2, 18, 24)", SoundSync.outputsSaid(speaker))
        for (t in listOf(android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET, android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES, android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, android.media.AudioDeviceInfo.TYPE_USB_HEADSET, 26 /* BLE_HEADSET */, 23 /* HEARING_AID */))
            assertTrue("type $t", SoundSync.outputsSaid(speaker + t).startsWith("headphones (types "))
        assertEquals("the phone's speaker (types none)", SoundSync.outputsSaid(emptyList()))
    }

    @Test
    fun `headphones taken off pause the whole play — the picture too — and never end it or unmute the TV`() {
        // The owner, Nov 23: "removing the headphones will also pause the playback". Media3 pauses the phone's sound when
        // Android says "becoming noisy" (never a burst out of the speaker), and that pause pauses the TV through Core.
        assertTrue(SoundSync.HANDLE_BECOMING_NOISY)
        val noisy = androidx.media3.common.Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY
        assertTrue(SoundSync.pausesAllWhenPaused(noisy))
        // Not an end: nothing is told to Core as a stop, so the TV stays muted.
        assertEquals(null, SoundSync.endsWhenPaused(noisy))
        assertEquals(null, SoundSync.whyWhenPaused(noisy))
    }

    @Test
    fun `headphones gone while the sound loads or waits for the picture pause the whole play too, once`() {
        // Android says "becoming noisy" only to a sound that plays: the outputs tell the rest.
        val h = SoundSync.TO_HEADPHONES
        val sp = SoundSync.TO_SPEAKER
        assertEquals(h, SoundSync.outputKind(listOf(2, 8)))
        assertEquals(sp, SoundSync.outputKind(listOf(1, 2, 18, 24)))
        assertTrue(SoundSync.pausesAllWhenOutputs(h, sp, tvPlaying = true, pausedAll = false))
        // The picture already paused: the play is paused, nothing to do (play goes on from the speaker).
        assertFalse(SoundSync.pausesAllWhenOutputs(h, sp, tvPlaying = false, pausedAll = false))
        // Already paused from the phone (Android's own "becoming noisy" came first): not twice.
        assertFalse(SoundSync.pausesAllWhenOutputs(h, sp, tvPlaying = true, pausedAll = true))
        // Headphones put on, or no change: no pause.
        assertFalse(SoundSync.pausesAllWhenOutputs(sp, h, tvPlaying = true, pausedAll = false))
        assertFalse(SoundSync.pausesAllWhenOutputs(sp, sp, tvPlaying = true, pausedAll = false))
        assertFalse(SoundSync.pausesAllWhenOutputs(null, sp, tvPlaying = true, pausedAll = false))
    }

    @Test
    fun `after a pause from the phone the sound holds until the TV is seen paused, and comes back afresh where the TV is`() {
        // The headphones' button at 100 000: the sound paused at once, Core pausing the TV.
        var p: SoundSync.PausedAll? = SoundSync.PausedAll(100_000)
        // The look before Core's pause took still sees the TV play: the sound is NOT played again.
        var (hold, next) = SoundSync.whilePausedAll(p!!, "playing", 101_000)
        assertEquals(SoundSync.Hold.HOLD, hold)
        p = next
        // Not known (rule 6): held.
        SoundSync.whilePausedAll(p!!, "not_known", 102_000).let { (h, n) -> assertEquals(SoundSync.Hold.HOLD, h); p = n }
        // The TV paused: held, and that is remembered.
        SoundSync.whilePausedAll(p!!, "paused", 103_000).let { (h, n) -> assertEquals(SoundSync.Hold.HOLD, h); p = n }
        assertTrue(p!!.tvSeenPaused)
        // Paused a long time (minutes): still held, never ended.
        SoundSync.whilePausedAll(p!!, "paused", 900_000).let { (h, n) -> assertEquals(SoundSync.Hold.HOLD, h); p = n }
        // Play (on the page, the phone or the TV's own remote): the TV plays, the sound starts afresh where it is.
        val (h2, n2) = SoundSync.whilePausedAll(p!!, "playing", 901_000)
        assertEquals(SoundSync.Hold.RESYNC, h2)
        assertEquals(null, n2)
    }

    @Test
    fun `the headphones' pause and play are the whole play's — the phone's sound with the picture — and the rest stay the TV's`() {
        assertEquals(SoundSync.Button.PAUSE_ALL, SoundSync.button("pause"))
        assertEquals(SoundSync.Button.PLAY_ALL, SoundSync.button("play"))
        for (c in listOf("skip", "seek", "next", "prev", "stop", "volume")) assertEquals(c, SoundSync.Button.NONE, SoundSync.button(c))
    }

    @Test
    fun `play pressed on the phone before the TV was seen paused brings the sound back with the picture at once`() {
        val p = SoundSync.PausedAll(100_000).copy(tvSeenPaused = true)
        assertEquals(SoundSync.Hold.RESYNC, SoundSync.whilePausedAll(p, "playing", 100_500).first)
    }

    @Test
    fun `a pause Core could not make is not waited on for ever — the sound follows the TV again after the limit`() {
        val p = SoundSync.PausedAll(100_000)
        assertEquals(SoundSync.Hold.HOLD, SoundSync.whilePausedAll(p, "playing", 100_000 + SoundSync.PAUSE_ALL_HOLD_MS - 1).first)
        val (h, n) = SoundSync.whilePausedAll(p, "playing", 100_000 + SoundSync.PAUSE_ALL_HOLD_MS)
        assertEquals(SoundSync.Hold.RESYNC, h)
        assertEquals(null, n)
        // Not known after the limit: the usual step, which holds on what tells nothing.
        assertEquals(SoundSync.Hold.FOLLOW, SoundSync.whilePausedAll(p, "not_known", 100_000 + SoundSync.PAUSE_ALL_HOLD_MS).first)
        assertEquals(Step.Hold, SoundSync.decide("not_known", null, 0, 0, phonePlaying = false, mayPlay = true, settling = false))
    }

    @Test
    fun `after the headphones are taken off the phone stays silent past the hold limit until play is pressed`() {
        // The owner, Nov 23: "Removing the headphones will also pause the playback. Pressing play will continue through
        // the phone speaker." Core's pause did not take (the TV plays on): the sound must not start from the speaker by
        // itself after the 15 s limit, nor ever after, until play is pressed.
        val off = SoundSync.PausedAll(100_000, untilPlay = true)
        var p: SoundSync.PausedAll? = off
        for (t in listOf(101_000L, 100_000 + SoundSync.PAUSE_ALL_HOLD_MS, 100_000 + SoundSync.PAUSE_ALL_HOLD_MS + 1, 3_700_000L)) {
            val (h, n) = SoundSync.whilePausedAll(p!!, "playing", t)
            assertEquals("at $t", SoundSync.Hold.HOLD, h)
            assertTrue("at $t", n != null)
            p = n
        }
        // Said once, when the limit went by (the log line), and still waiting for play.
        assertTrue(p!!.pastLimit)
        assertTrue(p!!.untilPlay)
        // What tells nothing, or a TV loading, after the limit: still silent (the usual step would play it later).
        for (s in listOf("not_known", "buffering")) assertEquals(s, SoundSync.Hold.HOLD, SoundSync.whilePausedAll(p!!, s, 4_000_000).first)
        // Play pressed (the card, the notification, the headphones' button): the sound comes back where the TV is.
        val pressed = p!!.copy(tvSeenPaused = true)
        assertEquals(SoundSync.Hold.RESYNC, SoundSync.whilePausedAll(pressed, "playing", 4_000_000).first)
        // Or the TV seen paused and then playing (play from the page or the TV's own remote): back too.
        val (h1, n1) = SoundSync.whilePausedAll(p!!, "paused", 4_000_000)
        assertEquals(SoundSync.Hold.HOLD, h1)
        assertEquals(SoundSync.Hold.RESYNC, SoundSync.whilePausedAll(n1!!, "playing", 4_001_000).first)
    }

    @Test
    fun `a pause from the headphones' button waits for play only when the sound would come back from the speaker`() {
        // Headphones taken off: always waits for play.
        assertTrue(SoundSync.pauseWaitsForPlay(headphonesOff = true, output = SoundSync.TO_HEADPHONES))
        assertTrue(SoundSync.pauseWaitsForPlay(headphonesOff = true, output = SoundSync.TO_SPEAKER))
        // The button with the headphones still on: the 15 s limit as before (a pause Core could not make is followed).
        assertFalse(SoundSync.pauseWaitsForPlay(headphonesOff = false, output = SoundSync.TO_HEADPHONES))
        // The button (or the lock screen) with the sound in the speaker, or outputs that could not be read: waits.
        assertTrue(SoundSync.pauseWaitsForPlay(headphonesOff = false, output = SoundSync.TO_SPEAKER))
        assertTrue(SoundSync.pauseWaitsForPlay(headphonesOff = false, output = null))
        // The headphones taken off during a button's pause: from then on it waits for play.
        val button = SoundSync.PausedAll(100_000)
        assertTrue(SoundSync.headphonesOffWhilePaused(button).untilPlay)
        assertEquals(SoundSync.Hold.HOLD, SoundSync.whilePausedAll(SoundSync.headphonesOffWhilePaused(button), "playing", 100_000 + SoundSync.PAUSE_ALL_HOLD_MS).first)
    }

    @Test
    fun `a pause and play from the phone keep the sound and the picture in step`() {
        // The picture plays at 600 s, the sound in step. The headphones' button: both pause (the TV a second later, at
        // 601 s; the sound at 600 s). Play: the TV goes on from 601 s and the sound starts afresh there, never 1 s behind.
        val paused = SoundSync.PausedAll(0).copy(tvSeenPaused = true)
        assertEquals(SoundSync.Hold.RESYNC, SoundSync.whilePausedAll(paused, "playing", 30_000).first)
        // Without the re-sync, the usual step would have closed that second by a jump too (above SEEK_ABOVE_MS), and a
        // smaller one by speed: the phone is never left out of step after a pause.
        assertEquals(Step.Seek(601_000), SoundSync.decide("playing", 100, SoundSync.gap(599_999, 601_000), 601_000, phonePlaying = false, mayPlay = true, settling = false))
        assertEquals(Step.Play, SoundSync.decide("playing", 100, -300, 601_000, phonePlaying = false, mayPlay = true, settling = false))
    }

    @Test
    fun `another app's sound ends it with its reason, and is never fought`() {
        // Ended (the TV's sound comes back at Core) rather than played again at the next look, which would take the
        // sound back from the other app every second.
        val focus = androidx.media3.common.Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS
        assertEquals("another app is playing sound", SoundSync.endsWhenPaused(focus))
        assertEquals("other_sound", SoundSync.whyWhenPaused(focus))
        assertFalse(SoundSync.pausesAllWhenPaused(focus))
        // The phone's own pause (the TV paused) is neither an end nor a pause of the whole play.
        val own = androidx.media3.common.Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST
        assertEquals(null, SoundSync.endsWhenPaused(own))
        assertEquals(null, SoundSync.whyWhenPaused(own))
        assertFalse(SoundSync.pausesAllWhenPaused(own))
    }

    @Test
    fun `after a player error, Plex's conversion is prepared again before the jump (a stopped player never becomes ready)`() {
        assertEquals(SoundSync.Open.NEW_ITEM, SoundSync.openHow(hls = true, hasItem = false, stopped = true))
        assertEquals(SoundSync.Open.PREPARE_AND_SEEK, SoundSync.openHow(hls = true, hasItem = true, stopped = true))
        assertEquals(SoundSync.Open.SEEK, SoundSync.openHow(hls = true, hasItem = true, stopped = false))
        // ffmpeg's stream: a new one from the place, always.
        assertEquals(SoundSync.Open.NEW_ITEM, SoundSync.openHow(hls = false, hasItem = true, stopped = false))
    }

    @Test
    fun `a player that keeps failing stops after five errors in a row, waiting longer each time (never for ever)`() {
        // Nov 23: every error started again 2 s later, for ever: three minutes of refusals, the TV muted, "Starting".
        assertFalse(SoundSync.givesUp(4))
        assertTrue(SoundSync.givesUp(5))
        assertEquals(listOf(2_000L, 4_000L, 6_000L, 8_000L), (1..4).map { SoundSync.retryAfterMs(it) })
        // About half a minute in all, with Media3's own tries of each load.
        assertTrue((1..4).sumOf { SoundSync.retryAfterMs(it) } in 15_000L..30_000L)
    }

    @Test
    fun `the phone's word on its player is short and in Core's letters`() {
        assertEquals("error:http400", SoundSync.errorWord(400, "ERROR_CODE_IO_BAD_HTTP_STATUS"))
        assertEquals("error:io_network_connection_failed", SoundSync.errorWord(null, "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED"))
        assertEquals("error:unknown", SoundSync.errorWord(null, "?!"))
        assertTrue(Regex("^error:[a-z0-9_]{1,40}$").matches(SoundSync.errorWord(null, "ERROR_CODE_" + "X".repeat(80))))
    }

    @Test
    fun `an end the phone makes itself is told to Core in Core's words`() {
        assertEquals("other_sound", SoundSync.whyWhenPaused(2))
        assertEquals(null, SoundSync.whyWhenPaused(1))
        // "no_headphones" is never sent any more (only the app 1.8.1 and older did).
        assertTrue((0..10).none { SoundSync.whyWhenPaused(it) == "no_headphones" })
        // The output types for the log, sorted and once each.
        assertEquals("2, 7, 27", SoundSync.outputsWord(listOf(27, 2, 7, 2)))
        assertEquals("none", SoundSync.outputsWord(emptyList()))
    }

    private fun decide(state: String = "playing", age: Long? = 500, gap: Long, phonePlaying: Boolean = true, mayPlay: Boolean = true, settling: Boolean = false) =
        SoundSync.decide(state, age, gap, 600_000, phonePlaying, mayPlay, settling)
}
