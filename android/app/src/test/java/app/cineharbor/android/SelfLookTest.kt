package app.cineharbor.android

import app.cineharbor.android.Rules.Probe
import app.cineharbor.android.Rules.Recheck
import app.cineharbor.android.Rules.Screen
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The app's own looks while home refuses (or is slow for) the page on it. The minute of "home is not answering the
 * page" was counted only from looks somebody else started: a return, a change of network, the page's ask every 30 s.
 * A restart that ended was seen by nobody (the page recovers by itself and stops asking), so a second restart soon
 * after inherited the first one's minute, and the page was thrown away although CineHarbor was back within a minute.
 */
class SelfLookTest {
    private val t0 = 5_000_000L

    // ---------- the rule ----------

    @Test
    fun `a look that notes home refusing or slow for the page is followed by the app's own look ten seconds after it ended`() {
        assertEquals(10_000L, Rules.SELF_LOOK_MS)
        // The first refusing look notes the time; the page stays, and the app looks again by itself.
        val noted = Rules.recheck(Probe.REFUSED, true, 502, null, 0L, 0L, t0)
        assertEquals(Recheck.STAY, noted.move)
        assertEquals(Rules.SELF_LOOK_MS, Rules.selfLookAfter(noted, Screen.WEB, visible = true))
        // So does a later one, and a slow one (they count toward the same minute).
        assertEquals(Rules.SELF_LOOK_MS, Rules.selfLookAfter(Rules.recheck(Probe.REFUSED, true, 302, null, t0, t0, t0 + 20_000), Screen.WEB, visible = true))
        assertEquals(Rules.SELF_LOOK_MS, Rules.selfLookAfter(Rules.recheck(Probe.SLOW, true, null, null, t0, t0, t0 + 20_000), Screen.WEB, visible = true))
        // When it is due it runs: the time is still noted, the page is the screen and the app is on the screen.
        assertTrue(Rules.selfLookNow(t0, Screen.WEB, visible = true))
    }

    @Test
    fun `the app's own looks stop after an answer, after the waiting screen came, after a move, and while the app or the page is not on the screen`() {
        val noted = Rules.recheck(Probe.REFUSED, true, 502, null, 0L, 0L, t0)
        // A look that found anything else: home up, home silent (the page moves outside), CineHarbor answering outside.
        for ((lan, status) in listOf(Probe.UP to null, Probe.SILENT to null, Probe.REFUSED to 200, Probe.SLOW to 200)) {
            assertNull("$lan $status", Rules.selfLookAfter(Rules.recheck(lan, true, status, null, t0, t0, t0 + 20_000), Screen.WEB, visible = true))
        }
        // The look that brings the waiting screen.
        val wait = Rules.recheck(Probe.REFUSED, true, 502, null, t0, t0 + 50_000, t0 + Rules.REFUSING_WAIT_MS)
        assertEquals(Recheck.WAIT, wait.move)
        assertNull(Rules.selfLookAfter(wait, Screen.WEB, visible = true))
        // A page outside notes nothing, so nothing follows.
        assertNull(Rules.selfLookAfter(Rules.recheck(Probe.REFUSED, false, null, null, 0L, 0L, t0), Screen.WEB, visible = true))
        // A move, or a page opened anew, forgets the note: a look still due then does not run.
        assertFalse(Rules.selfLookNow(0L, Screen.WEB, visible = true))
        // Any other screen in the page's place (the waiting screen, "not answering", the sign-in, the form, a look's message).
        for (s in Screen.values().filter { it != Screen.WEB }) {
            assertNull("screen $s", Rules.selfLookAfter(noted, s, visible = true))
            assertFalse("screen $s", Rules.selfLookNow(t0, s, visible = true))
        }
        // The app left the screen (onStop): its return looks anyway.
        assertNull(Rules.selfLookAfter(noted, Screen.WEB, visible = false))
        assertFalse(Rules.selfLookNow(t0, Screen.WEB, visible = false))
    }

    @Test
    fun `the app's own looks go on after a quick return, also when the return's own look is held back`() {
        // onStop removed the look that was due. The return looks (onResume), but not within 3 s of the last look
        // (`lastRecheck`): then nothing looked again until the page asked, and the minute could be inherited again. So
        // the return posts the app's own look again while the note is there; a look the return does run replaces it at
        // its end, as every look's end does.
        assertEquals(Rules.SELF_LOOK_MS, Rules.selfLookAtReturn(t0, Screen.WEB, visible = true))
        // Nothing noted (a look found anything else, a move, a page opened anew, or a page reopened at this return), or
        // another screen in the page's place: nothing.
        assertNull(Rules.selfLookAtReturn(0L, Screen.WEB, visible = true))
        for (s in Screen.values().filter { it != Screen.WEB }) assertNull("screen $s", Rules.selfLookAtReturn(t0, s, visible = true))
    }

    // ---------- the page and the app over time ----------

    /**
     * What happened to the page in one run: when the waiting screen took its place (null: never) and from when it
     * counted, when the waiting screen opened the page again or gave up, and when each of the app's looks started.
     */
    data class Run(val waitAt: Long?, val since: Long?, val reopenedAt: Long?, val gaveUpAt: Long?, val looks: List<Long>)

    /** A look at home: a refusal comes at once. */
    private val lanLookMs = 50L

    /**
     * A page open on home, in front, as MiniPlayer and the app pace it (the checker's simulation, with the app's own
     * looks added). CineHarbor is down during [downs]: home refuses, and the outside address answers 502 after
     * [remoteMs] of the look's index. The page fetches [fetchMs] long, every [loop] ms after its last fetch ended; two
     * misses in a row ask the app (lookAgainDue: then every 30 s by the page's clock). The app takes an ask at most
     * every PAGE_RECHECK_MS (the ask is used up also when a look is running, as `lookAgain` does). A look is one at a
     * time (`rechecking`): one asked while another runs is dropped. At its end, Rules.recheck, and the app's own look
     * Rules.selfLookAfter says, which replaces any one pending; when it is due, Rules.selfLookNow. WAIT replaces the
     * page; the waiting screen's retries every 5 s open it again once home answers, or give up at two minutes.
     */
    private fun simulate(downs: List<LongRange>, phase: Long, loop: Long, remoteMs: (Int) -> Long, horizon: Long = 900_000, fetchMs: Long = 20): Run {
        fun down(t: Long) = downs.any { t in it }
        val looks = ArrayList<Long>()
        var nextFetch = phase
        var missed = 0
        var asked: Long? = null
        var lastPage = 0L
        var since = 0L
        var last = 0L
        var asks = 0
        var lookEnd: Long? = null
        var lookLan = Probe.UP
        var selfAt: Long? = null
        fun startLook(t: Long) {
            if (lookEnd != null) return
            looks += t
            lookLan = if (down(t)) Probe.REFUSED else Probe.UP
            lookEnd = t + lanLookMs + (if (Rules.recheckAsksRemote(lookLan, true)) remoteMs(asks++) else 0L)
        }
        while (true) {
            val fetchEnd = nextFetch + fetchMs
            val end = lookEnd
            val self = selfAt
            val now = listOfNotNull(fetchEnd, end, self).minOrNull()!!
            if (now >= horizon) return Run(null, null, null, null, looks)
            if (end != null && now == end) {
                lookEnd = null
                val r = Rules.recheck(lookLan, true, if (Rules.recheckAsksRemote(lookLan, true)) 502 else null, null, since, last, now)
                since = r.refusingSince
                last = r.refusingLast
                if (r.move == Recheck.WAIT) {
                    var t = now
                    val ws = Rules.waitingSince(0L, r.refusingSince)
                    while (true) {
                        if (Rules.waitingOver(ws, t)) return Run(now, r.refusingSince, null, t, looks)
                        if (!down(t)) return Run(now, r.refusingSince, t, null, looks)
                        t += Rules.WAITING_RETRY_MS
                    }
                }
                selfAt = Rules.selfLookAfter(r, Screen.WEB, visible = true)?.let { now + it }
            } else if (self != null && now == self) {
                selfAt = null
                if (Rules.selfLookNow(since, Screen.WEB, visible = true)) startLook(now)
            } else {
                if (down(nextFetch)) {
                    missed++
                    if (missed >= 2 && (asked == null || now - asked!! >= 30_000)) {
                        asked = now
                        if (Rules.pageRecheckDue(lastPage, now)) {
                            lastPage = now
                            startLook(now)
                        }
                    }
                } else {
                    missed = 0
                    asked = null
                }
                nextFetch = now + loop
            }
        }
    }

    private val loops = listOf(15_000L, 3_000L)
    private val jitters: List<Pair<String, (Int) -> Long>> = listOf(
        "outside answers at once" to { _ -> 200L },
        "outside takes 4 s, then 0.2 s" to { i -> if (i % 2 == 0) 4_000L else 200L },
        "outside takes 0.2 s, then 4 s" to { i -> if (i % 2 == 0) 200L else 4_000L },
    )

    /** Every pace of the page, outside answer time and phase: (what, run). */
    private fun runs(downs: List<LongRange>, step: Long = 500L): List<Pair<String, Run>> {
        val out = ArrayList<Pair<String, Run>>()
        for (loop in loops) for ((jn, j) in jitters) for (phase in 0L until loop step step) {
            out += "loop ${loop / 1000} s, phase ${phase / 1000.0} s, $jn" to simulate(downs, phase, loop, j)
        }
        return out
    }

    /** Two restarts, [gap] from the end of the first to the start of the second: the runs where the page was thrown away. */
    private fun twoRestarts(d1: Long, gap: Long, d2: Long): List<String> {
        val s1 = 100_000L
        val s2 = s1 + d1 + gap
        return runs(listOf(s1 until s1 + d1, s2 until s2 + d2)).mapNotNull { (what, r) ->
            r.waitAt?.let { "restarts ${d1 / 1000} s + gap ${gap / 1000} s + ${d2 / 1000} s, $what: waiting at ${(it - s2) / 1000.0} s into the second, counted from ${(r.since!! - s1) / 1000.0} s after the first began" }
        }
    }

    @Test
    fun `a second restart under a minute, 20 s after a first one, never replaces the page`() {
        // The checker's case: a first restart of 30 s, home back, a second one 20 s later lasting 55 s.
        val r = twoRestarts(30_000L, 20_000L, 55_000L)
        assertEquals(r.joinToString("\n"), 0, r.size)
    }

    @Test
    fun `two restarts under a minute each, 20, 50 or 100 s apart, each get a minute of their own`() {
        val thrown = ArrayList<String>()
        for (gap in listOf(20_000L, 50_000L, 100_000L)) for (d1 in listOf(20_000L, 30_000L, 45_000L, 55_000L)) for (d2 in listOf(20_000L, 30_000L, 45_000L, 55_000L)) {
            thrown += twoRestarts(d1, gap, d2)
        }
        assertEquals(thrown.take(20).joinToString("\n"), 0, thrown.size)
    }

    @Test
    fun `a restart of 10 to 59 s never replaces the page`() {
        for (d in listOf(10_000L, 20_000L, 30_000L, 45_000L, 59_000L)) {
            for ((what, r) in runs(listOf(100_000L until 100_000L + d))) assertNull("restart of ${d / 1000} s, $what", r.waitAt)
        }
    }

    @Test
    fun `a restart of 90 s reaches the waiting screen a minute or more after its own first refusing look, and never says not answering before CineHarbor is back`() {
        val s = 100_000L
        // The same after a first restart 20, 50 or 100 s before it: the second gets its own minute.
        for (before in listOf(null, 20_000L, 50_000L, 100_000L)) {
            val s2 = if (before == null) s else s + 30_000L + before
            val downs = listOfNotNull(if (before == null) null else s until s + 30_000L, s2 until s2 + 90_000L)
            var reached = 0
            for ((what, r) in runs(downs)) {
                assertNull("$what, before $before: not answering at ${r.gaveUpAt}", r.gaveUpAt)
                val at = r.waitAt ?: continue
                reached++
                assertTrue("$what, before $before: counted from ${r.since}, before the restart began at $s2", r.since!! >= s2)
                assertTrue("$what, before $before: waiting ${(at - r.since) / 1000.0} s after the first refusing look", at - r.since >= Rules.REFUSING_WAIT_MS)
                assertTrue("$what, before $before: the page comes back when CineHarbor is", r.reopenedAt != null && r.reopenedAt >= s2 + 90_000L)
            }
            assertTrue("before $before: the waiting screen came in some runs", reached > 0)
        }
    }

    @Test
    fun `the app's own looks stop once home answers again`() {
        // A restart of 30 s: once a look finds CineHarbor up, the app looks no more by itself (only the page's asks of
        // the next outage would start it again).
        val s = 100_000L
        for ((what, r) in runs(listOf(s until s + 30_000L))) {
            val late = r.looks.filter { it >= s + 30_000L + Rules.SELF_LOOK_MS + 4_100L + Rules.SELF_LOOK_MS + 4_100L }
            assertTrue("$what: looks after home answered ${r.looks}", late.isEmpty())
            // And while it was down, at least one look of the app's own followed the page's ask.
            assertTrue("$what: ${r.looks}", r.looks.size >= 2)
        }
    }

    @Test
    fun `a home that refuses for ever costs a bounded number of looks before the waiting screen`() {
        val s = 100_000L
        for ((what, r) in runs(listOf(s until 10_000_000L))) {
            val at = r.waitAt
            assertTrue("$what: the waiting screen came", at != null)
            val first = r.looks.first()
            // About one look every ten seconds over the minute (and the page's asks among them), then the waiting screen.
            val bound = (Rules.REFUSING_WAIT_MS / Rules.SELF_LOOK_MS + 3).toInt()
            assertTrue("$what: ${r.looks.size} looks", r.looks.size <= bound)
            assertTrue("$what: waiting ${(at!! - first) / 1000.0} s after the first look", at - first <= Rules.REFUSING_WAIT_MS + Rules.SELF_LOOK_MS + 2 * 4_100L)
        }
    }
}
