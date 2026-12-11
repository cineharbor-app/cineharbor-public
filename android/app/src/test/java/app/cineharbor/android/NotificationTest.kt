package app.cineharbor.android

import app.cineharbor.android.Rules.CardStart
import app.cineharbor.android.Rules.Poll
import app.cineharbor.android.Rules.PollStep
import app.cineharbor.android.Rules.PollTracker
import app.cineharbor.android.Rules.StartKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The "playing on TV" notification: its polls, the stale card, its end, and who starts it again. */
class NotificationTest {
    private val lan = "http://192.168.1.20:8080"
    private val remote = "https://home.example.org"
    private val t0 = 1_000_000L
    private val s = 1000L

    /** Feeds [answers] to a tracker, one poll every [every] ms from t0; gives the step of each. */
    private fun run(tracker: PollTracker, answers: List<Poll>, every: Long = 5 * s, start: Long = t0, betweenEpisodes: Boolean = false): List<PollStep> =
        answers.mapIndexed { i, a -> tracker.answer(a, start + i * every, betweenEpisodes) }

    @Test
    fun `failed polls turn the card stale once two in a row have failed for twenty seconds`() {
        val t = PollTracker()
        t.answer(Poll.ITEM, t0, false)
        // Polls that time out: 8 s each, then 5 s of sleep, so one answer every 13 s.
        val steps = run(t, List(3) { Poll.FAILED }, every = 13 * s, start = t0 + 13 * s)
        assertEquals(listOf(PollStep.KEEP, PollStep.KEEP, PollStep.STALE), steps)
        assertTrue(t.stale)
        // It stays stale (and is drawn again) while the polls keep failing.
        assertEquals(PollStep.STALE, t.answer(Poll.FAILED, t0 + 52 * s, false))
    }

    @Test
    fun `a Core restart of a few seconds does not turn the card stale`() {
        val t = PollTracker()
        t.answer(Poll.ITEM, t0, false)
        // Refused at once, every 5 s, for 15 s: two and more in a row, but not 20 s of failing.
        val steps = run(t, listOf(Poll.FAILED, Poll.FAILED, Poll.FAILED, Poll.FAILED, Poll.ITEM), start = t0 + 5 * s)
        assertEquals(listOf(PollStep.KEEP, PollStep.KEEP, PollStep.KEEP, PollStep.KEEP, PollStep.SHOW), steps)
        assertFalse(t.stale)
    }

    @Test
    fun `five minutes of failed polls end the notification`() {
        val t = PollTracker()
        t.answer(Poll.ITEM, t0, false)
        val steps = run(t, List(61) { Poll.FAILED }, start = t0 + 5 * s)
        // The first failure was at t0 + 5 s; five minutes after it the card ends, not before.
        assertEquals(PollStep.STALE, steps[59])
        assertEquals(PollStep.END, steps[60])
    }

    @Test
    fun `a Core restart of a few seconds does not end the notification`() {
        val t = PollTracker()
        // Many restarts in a row, each a few failures, with good answers between: never an end.
        repeat(30) { round ->
            val start = t0 + round * 60 * s
            val steps = run(t, listOf(Poll.FAILED, Poll.FAILED, Poll.FAILED, Poll.ITEM), start = start)
            assertFalse(steps.contains(PollStep.END))
        }
    }

    @Test
    fun `an empty answer after failures counts as empty, not as failed`() {
        val t = PollTracker()
        t.answer(Poll.ITEM, t0, false)
        run(t, List(4) { Poll.FAILED }, start = t0 + 5 * s)
        assertEquals(4, t.failedInRow)
        t.answer(Poll.EMPTY, t0 + 25 * s, false)
        assertEquals(0, t.failedInRow)
        assertNull(t.failingSince)
        assertEquals(1, t.emptyInRow)
        // Four minutes and a half of failures later: still not an end, the earlier streak was ended by the answer.
        val steps = run(t, List(54) { Poll.FAILED }, start = t0 + 30 * s)
        assertFalse(steps.contains(PollStep.END))
    }

    @Test
    fun `one good answer clears the stale card`() {
        val t = PollTracker()
        t.answer(Poll.ITEM, t0, false)
        run(t, List(5) { Poll.FAILED }, start = t0 + 5 * s)
        assertTrue(t.stale)
        assertEquals(PollStep.SHOW, t.answer(Poll.ITEM, t0 + 30 * s, false))
        assertFalse(t.stale)
        assertEquals(0, t.failedInRow)
    }

    @Test
    fun `an empty answer right after the stale card shows the waiting card`() {
        val t = PollTracker()
        t.answer(Poll.ITEM, t0, false)
        run(t, List(5) { Poll.FAILED }, start = t0 + 5 * s)
        assertTrue(t.stale)
        assertEquals(PollStep.WAITING_CARD, t.answer(Poll.EMPTY, t0 + 30 * s, false))
        assertFalse(t.stale)
    }

    @Test
    fun `empty answers still end the notification after a minute, or three minutes between episodes`() {
        val steps = run(PollTracker(), List(12) { Poll.EMPTY })
        assertEquals(PollStep.WAITING_CARD, steps[1])
        assertEquals(PollStep.KEEP, steps[10])
        assertEquals(PollStep.END, steps[11])
        val between = run(PollTracker(), List(36) { Poll.EMPTY }, betweenEpisodes = true)
        assertEquals(PollStep.KEEP, between[34])
        assertEquals(PollStep.END, between[35])
    }

    @Test
    fun `after two failures the next poll tries the other saved address`() {
        assertEquals(lan, Rules.pollAddress(lan, lan, remote, failedInRow = 0))
        assertEquals(lan, Rules.pollAddress(lan, lan, remote, failedInRow = 1))
        assertEquals(remote, Rules.pollAddress(lan, lan, remote, failedInRow = 2))
        // Then the two in turn, so a Core restart (the same address) and a move (the other) both come back.
        assertEquals(lan, Rules.pollAddress(lan, lan, remote, failedInRow = 3))
        assertEquals(remote, Rules.pollAddress(lan, lan, remote, failedInRow = 4))
        assertEquals(lan, Rules.pollAddress(remote, lan, remote, failedInRow = 2))
        // A slash at the end makes no difference.
        assertEquals(lan, Rules.otherBase("$remote/", "$lan/", remote))
    }

    @Test
    fun `with only one saved address there is no other address to try`() {
        assertNull(Rules.otherBase(remote, null, remote))
        assertNull(Rules.otherBase(lan, lan, null))
        assertNull(Rules.otherBase(lan, lan, lan))
        assertEquals(remote, Rules.pollAddress(remote, null, remote, failedInRow = 2))
    }

    @Test
    fun `the page's repeated call does nothing while the notification runs on the same address`() {
        assertFalse(Rules.startNeeded(alive = true, aliveBase = remote, base = remote))
        assertFalse(Rules.startNeeded(alive = true, aliveBase = remote, base = "$remote/"))
    }

    @Test
    fun `the page's call starts the notification again when it has ended`() {
        assertTrue(Rules.startNeeded(alive = false, aliveBase = null, base = remote))
        assertTrue(Rules.startNeeded(alive = false, aliveBase = remote, base = remote))
    }

    @Test
    fun `the page's call restarts the notification when the address changed`() {
        assertTrue(Rules.startNeeded(alive = true, aliveBase = lan, base = remote))
    }

    @Test
    fun `a yes to the notification question starts the notification`() {
        assertTrue(Rules.startAfterAnswer(Rules.NOTIFICATION_REQUEST, listOf(true)))
    }

    @Test
    fun `a no, a dismissed question or another question starts nothing`() {
        assertFalse(Rules.startAfterAnswer(Rules.NOTIFICATION_REQUEST, listOf(false)))
        // Android gives no answer at all when the question was dismissed (the screen was recreated).
        assertFalse(Rules.startAfterAnswer(Rules.NOTIFICATION_REQUEST, emptyList()))
        assertFalse(Rules.startAfterAnswer(Rules.NOTIFICATION_REQUEST + 1, listOf(true)))
    }

    @Test
    fun `a running notification is told the page's address only when it polls another one`() {
        assertTrue(Rules.tellNeeded(alive = true, aliveBase = lan, base = remote))
        assertFalse(Rules.tellNeeded(alive = true, aliveBase = remote, base = remote))
        assertFalse(Rules.tellNeeded(alive = true, aliveBase = "$remote/", base = remote))
        // No notification: nothing to tell (and nothing is started by telling).
        assertFalse(Rules.tellNeeded(alive = false, aliveBase = null, base = remote))
        assertFalse(Rules.tellNeeded(alive = true, aliveBase = lan, base = null))
    }

    @Test
    fun `a button of the card pressed when no poll runs ends that start`() {
        // A press that reaches an instance with no card (the card ended, or the process came back for it): it used
        // to leave a service running with no card and no poll. It ends with its own start, so it never stops a
        // newer start that Android already holds.
        assertTrue(Rules.startEndsWithoutPoll(StartKind.BUTTON))
    }

    @Test
    fun `an address for a card with no poll ends that start`() {
        assertTrue(Rules.startEndsWithoutPoll(StartKind.ADDRESS))
    }

    @Test
    fun `a start that shows the card begins a poll also on a service whose card just ended`() {
        // The end stops the service only with the newest start it has seen; a start the page sent as the card
        // ended is then still to come, and begins a new poll on the same service: the card goes on.
        assertFalse(Rules.startEndsWithoutPoll(StartKind.SHOW))
    }

    // ---------- a card Android will not show (E10) ----------

    @Test
    fun `a card Android will not put in the foreground ends instead of polling`() {
        // Android 12 and later may refuse the foreground to a start that arrives while the app is away. The refusal
        // used to stop the app; now the service ends quietly, with or without a poll running, and the page's next
        // call (every 30 s while something plays) starts the card again when Android allows it.
        assertEquals(CardStart.END, Rules.cardStart(foreground = false, running = false, pollEnded = false))
        assertEquals(CardStart.END, Rules.cardStart(foreground = false, running = true, pollEnded = false))
        assertEquals(CardStart.END, Rules.cardStart(foreground = false, running = true, pollEnded = true))
    }

    @Test
    fun `a card in the foreground with no poll running begins one`() {
        assertEquals(CardStart.NEW_POLL, Rules.cardStart(foreground = true, running = false, pollEnded = false))
    }

    @Test
    fun `a card in the foreground keeps the poll that runs, and replaces one that decided to end`() {
        // The page says again that something plays: the running poll goes on, no second one starts.
        assertEquals(CardStart.SAME_POLL, Rules.cardStart(foreground = true, running = true, pollEnded = false))
        // A start that came after the poll decided to end, before its end ran: a newer poll, and the old end does nothing.
        assertEquals(CardStart.NEW_POLL, Rules.cardStart(foreground = true, running = true, pollEnded = true))
    }

    @Test
    fun `a card whose address is no longer saved tries the outside address`() {
        // The owner changed the home address since the card started: the old one is neither saved address, and the
        // outside one works from anywhere.
        val old = "http://192.168.1.99:8080"
        assertEquals(remote, Rules.otherBase(old, lan, remote))
        assertEquals(remote, Rules.pollAddress(old, lan, remote, failedInRow = 2))
        // With only a home address saved, that one.
        assertEquals(lan, Rules.otherBase(old, lan, null))
    }

    @Test
    fun `a blank outside address is never polled`() {
        // An old setup link could save an empty value: it counts as not saved, as everywhere else in the app.
        assertNull(Rules.otherBase(lan, lan, ""))
        assertNull(Rules.otherBase(lan, lan, "  "))
        assertEquals(lan, Rules.pollAddress(lan, lan, "", failedInRow = 2))
        assertEquals(lan, Rules.pollAddress(lan, lan, " ", failedInRow = 2))
    }

    @Test
    fun `empty answers count from zero again after the TV plays`() {
        // Short gaps spread over a film (Plex leaves the TV out of a look now and then) must not add up to an end.
        val steps = run(PollTracker(), List(11) { Poll.EMPTY } + Poll.ITEM + List(11) { Poll.EMPTY })
        assertEquals(PollStep.SHOW, steps[11])
        assertFalse(steps.contains(PollStep.END))
    }

    @Test
    fun `a failed poll between empty answers neither starts the empty count again nor adds to it`() {
        // A poll with no answer says nothing about whether something plays: the minute of empty answers goes on
        // where it was, and the failure is not counted as one more empty answer.
        val steps = run(PollTracker(), List(10) { Poll.EMPTY } + Poll.FAILED + Poll.EMPTY + Poll.EMPTY)
        assertEquals(PollStep.KEEP, steps[10])
        assertEquals(PollStep.KEEP, steps[11])
        assertEquals(PollStep.END, steps[12])
    }

    @Test
    fun `only a yes to every permission asked starts the notification`() {
        assertFalse(Rules.startAfterAnswer(Rules.NOTIFICATION_REQUEST, listOf(true, false)))
        assertFalse(Rules.startAfterAnswer(Rules.NOTIFICATION_REQUEST, listOf(false, true)))
        assertTrue(Rules.startAfterAnswer(Rules.NOTIFICATION_REQUEST, listOf(true, true)))
    }
}
