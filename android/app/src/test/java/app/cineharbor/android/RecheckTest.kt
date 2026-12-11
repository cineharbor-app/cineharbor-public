package app.cineharbor.android

import app.cineharbor.android.Rules.Auth
import app.cineharbor.android.Rules.Probe
import app.cineharbor.android.Rules.Recheck
import app.cineharbor.android.Rules.Screen
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A re-check of the address over time: a page on home that home goes on refusing (another network with some
 * device at the home address, the outside sign-in ended) against CineHarbor restarting at home for a few
 * seconds, which looks the same to one look. Time tells them apart, and the owner can.
 */
class RecheckTest {
    private val t0 = 5_000_000L
    private val minute = Rules.REFUSING_WAIT_MS

    /**
     * One re-check as `recheckRoute` runs it: the outside address only when Rules.recheckAsksRemote asks, and home a
     * second time ([homeAgain]) only when Rules.recheckLooksHomeAgain asks.
     */
    private fun look(lan: Probe, onLan: Boolean, remoteStatus: Int?, since: Long, last: Long, now: Long, homeAgain: Probe? = null): Rules.Rechecked {
        val remote = if (Rules.recheckAsksRemote(lan, onLan)) remoteStatus else null
        return Rules.recheck(lan, onLan, remote, if (Rules.recheckLooksHomeAgain(lan, onLan, remote)) homeAgain else null, since, last, now)
    }

    @Test
    fun `a home refusing a page on it for less than a minute leaves the page where it is`() {
        // The first look notes the time.
        val first = look(Probe.REFUSED, onLan = true, remoteStatus = 302, since = 0L, last = 0L, now = t0)
        assertEquals(Rules.Rechecked(Recheck.STAY, t0, t0), first)
        // Later looks keep the first time; the page stays (CineHarbor restarting at home recovers by itself).
        assertEquals(Rules.Rechecked(Recheck.STAY, t0, t0 + 30_000), look(Probe.REFUSED, true, 302, t0, t0, t0 + 30_000))
        assertEquals(Rules.Rechecked(Recheck.STAY, t0, t0 + minute - 1), look(Probe.REFUSED, true, 302, t0, t0 + 30_000, t0 + minute - 1))
    }

    @Test
    fun `a home refusing a page on it for a minute, with no answer from CineHarbor outside, shows the waiting screen`() {
        // The outside sign-in ended (302), Cloudflare cannot reach the Mac (502, 530), or no answer.
        for (status in listOf(302, 401, 502, 530, null)) {
            assertEquals("status $status", Rules.Rechecked(Recheck.WAIT, t0, t0 + minute), look(Probe.REFUSED, true, status, t0, t0 + 30_000, t0 + minute))
        }
        // A device that answers at the home address with something else is refusing too.
        val device = Rules.probeResult(404, true, null)
        assertEquals(Recheck.WAIT, look(device, true, 302, t0, t0 + 60_000, t0 + 90_000).move)
    }

    @Test
    fun `the time home began refusing is forgotten when a re-check finds anything else`() {
        // Home answers, is silent, or CineHarbor answers outside (the page moves there), also after a slow look.
        for ((lan, status) in listOf(Probe.UP to null, Probe.SILENT to null, Probe.REFUSED to 200, Probe.SLOW to 200)) {
            val r = look(lan, true, status, t0, t0 + 30_000, t0 + 45_000)
            assertEquals("$lan $status", 0L, r.refusingSince)
            assertEquals("$lan $status", 0L, r.refusingLast)
        }
        // The next refusing look starts the minute anew.
        assertEquals(Rules.Rechecked(Recheck.STAY, t0 + 50_000, t0 + 50_000), look(Probe.REFUSED, true, 302, 0L, 0L, t0 + 50_000))
    }

    @Test
    fun `a home slow to answer a page on it for less than a minute leaves the page where it is`() {
        // Core busy for a while: the first slow look notes the time, the page stays.
        assertEquals(Rules.Rechecked(Recheck.STAY, t0, t0), look(Probe.SLOW, onLan = true, remoteStatus = 302, since = 0L, last = 0L, now = t0))
        assertEquals(Rules.Rechecked(Recheck.STAY, t0, t0 + 30_000), look(Probe.SLOW, true, 530, t0, t0, t0 + 30_000))
        assertEquals(Recheck.STAY, look(Probe.SLOW, true, null, t0, t0 + 30_000, t0 + minute - 1).move)
    }

    @Test
    fun `a home slow to answer a page on it for a minute, with no answer from CineHarbor outside, shows the waiting screen with the slow words`() {
        for (status in listOf(302, 401, 502, 530, null)) {
            assertEquals("status $status", Rules.Rechecked(Recheck.WAIT, t0, t0 + minute), look(Probe.SLOW, true, status, t0, t0 + 30_000, t0 + minute))
        }
        // The waiting screen says why it waits by the last look: home slow.
        assertEquals(Rules.WaitReason.SLOW, Rules.waitReason(Probe.SLOW, hasRemote = true))
    }

    @Test
    fun `a page left on home where a device hangs and the sign-in ended gets the waiting screen and its Sign in after a minute`() {
        // Another network: a device at the home address takes the connection and hangs; outside redirects to the
        // sign-in. It used to stay for good, every re-check finding home slow and the page staying.
        var since = 0L
        var last = 0L
        val moves = (0..4).map { i ->
            look(Probe.SLOW, true, 302, since, last, t0 + i * 30_000L).also {
                since = it.refusingSince
                last = it.refusingLast
            }.move
        }
        assertEquals(listOf(Recheck.STAY, Recheck.STAY, Recheck.WAIT, Recheck.WAIT, Recheck.WAIT), moves)
        // Its "Sign in" and its give-up are the ones the waiting screen has.
        val auth = Rules.authCheck(302, "https://team.cloudflareaccess.com/cdn-cgi/access/login/home.example.org")
        assertTrue(Rules.signInButton(auth))
        assertEquals(Rules.GiveUp.SIGN_IN, Rules.waitingGivesUp(auth))
    }

    @Test
    fun `a home that refuses and then is slow, or the other way round, counts as one minute of not answering`() {
        // CineHarbor restarting, then busy as it comes back: the page waits one minute in all, not one for each.
        val a = look(Probe.REFUSED, true, 302, 0L, 0L, t0)
        val b = look(Probe.SLOW, true, 302, a.refusingSince, a.refusingLast, t0 + 30_000)
        assertEquals(Rules.Rechecked(Recheck.STAY, t0, t0 + 30_000), b)
        assertEquals(Recheck.WAIT, look(Probe.REFUSED, true, 302, b.refusingSince, b.refusingLast, t0 + minute).move)
        val c = look(Probe.SLOW, true, 302, 0L, 0L, t0)
        assertEquals(Recheck.WAIT, look(Probe.REFUSED, true, 302, c.refusingSince, t0 + 30_000, t0 + minute).move)
    }

    @Test
    fun `a page that is not on the home address notes no refusing and never waits for it`() {
        for (status in listOf(302, 530, null)) for (lan in listOf(Probe.REFUSED, Probe.SLOW)) {
            assertEquals("$lan status $status", Rules.Rechecked(Recheck.STAY, 0L, 0L), look(lan, onLan = false, remoteStatus = status, since = t0, last = t0, now = t0 + 10 * minute))
        }
    }

    @Test
    fun `a refusing noted long ago and not seen since starts the minute anew`() {
        // CineHarbor restarted at home with the page open; the page recovered by itself, and no re-check ran to
        // see home answer. Hours later another restart must not find a "minute" that began back then.
        assertEquals(Rules.Rechecked(Recheck.STAY, t0 + 3 * 3_600_000, t0 + 3 * 3_600_000), look(Probe.REFUSED, true, 302, t0, t0 + 6_000, t0 + 3 * 3_600_000))
        // A look just over the lapse after the last one also starts anew; one within it does not.
        val last = t0 + 30_000
        assertEquals(Recheck.STAY, look(Probe.REFUSED, true, 302, t0, last, last + Rules.REFUSING_LAPSE_MS + 1).move)
        assertEquals(last + Rules.REFUSING_LAPSE_MS + 1, look(Probe.REFUSED, true, 302, t0, last, last + Rules.REFUSING_LAPSE_MS + 1).refusingSince)
        assertEquals(Recheck.WAIT, look(Probe.REFUSED, true, 302, t0, last, last + Rules.REFUSING_LAPSE_MS).move)
    }

    @Test
    fun `a second restart soon after the first gets a minute of its own`() {
        // The first restart: the page asks at t0 and t0 + 30 s (refusing, noted); home is back at t0 + 40 s and the page
        // recovers by itself, so no re-check sees it answer. A second restart begins at t0 + 60 s; its first ask:
        val first = look(Probe.REFUSED, true, 502, t0, t0, t0 + 30_000)
        val second = look(Probe.REFUSED, true, 502, first.refusingSince, first.refusingLast, t0 + 80_000)
        assertEquals(Rules.Rechecked(Recheck.STAY, t0 + 80_000, t0 + 80_000), second)
        // It stays for under a minute of its own, then waits, and its two minutes count from its own first look.
        assertEquals(Recheck.STAY, look(Probe.REFUSED, true, 502, second.refusingSince, t0 + 110_000, t0 + 130_000).move)
        assertEquals(Recheck.WAIT, look(Probe.REFUSED, true, 502, second.refusingSince, t0 + 110_000, t0 + 140_000).move)
    }

    @Test
    fun `a refusing look more than forty-five seconds after the one before starts the minute anew`() {
        // The page asks every 30 s while its looks fail: a longer gap means its looks answered in between, or an ask
        // was lost, and starting anew leaves the page in place a little longer rather than replacing it.
        assertEquals(45_000L, Rules.REFUSING_LAPSE_MS)
        val last = t0 + 30_000
        assertEquals(t0, look(Probe.REFUSED, true, 302, t0, last, last + 45_000).refusingSince)
        assertEquals(last + 45_001, look(Probe.REFUSED, true, 302, t0, last, last + 45_001).refusingSince)
        assertEquals(t0, look(Probe.SLOW, true, 302, t0, last, last + 45_000).refusingSince)
        // Asks every 30 s still reach the waiting screen after a minute.
        assertEquals(Recheck.WAIT, look(Probe.REFUSED, true, 302, t0, last, t0 + minute).move)
    }

    @Test
    fun `a home refusing for a minute reaches the waiting screen when the page's asks come a moment early on the app's clock`() {
        // The page asks every 30 s by its own clock while its looks fail; the app takes the ask on its main thread, a
        // few milliseconds later or sooner each time. An ask that came 10 ms short of 30 s was dropped (Rules.pageRecheckDue),
        // the next one taken came a minute after the last, more than the 45 s after which the minute starts anew, and
        // so on: the waiting screen never came while only the page asked.
        var lastAsk = 0L
        var since = 0L
        var last = 0L
        var waitedAt: Long? = null
        for (n in 0 until 8) {
            val now = t0 + n * 29_990L
            if (!Rules.pageRecheckDue(lastAsk, now)) continue
            lastAsk = now
            val r = look(Probe.REFUSED, true, 302, since, last, now)
            since = r.refusingSince
            last = r.refusingLast
            if (r.move == Recheck.WAIT) {
                waitedAt = now
                break
            }
        }
        assertEquals("the first ask a minute or more after the first one", t0 + 3 * 29_990L, waitedAt)
    }

    @Test
    fun `CineHarbor restarting at home for a few seconds leaves an open page in place`() {
        // The page's looks fail, it asks the app to look (refusing, noted); seconds later home answers again.
        val a = look(Probe.REFUSED, true, 530, 0L, 0L, t0)
        assertEquals(Recheck.STAY, a.move)
        val b = look(Probe.UP, true, null, a.refusingSince, a.refusingLast, t0 + 12_000)
        assertEquals(Rules.Rechecked(Recheck.STAY, 0L, 0L), b)
        // A restart of 50 s, looked at every 30 s by the page: still the page.
        val c = look(Probe.REFUSED, true, 302, t0, t0, t0 + 30_000)
        assertEquals(Recheck.STAY, c.move)
        assertEquals(Recheck.STAY, look(Probe.UP, true, null, c.refusingSince, c.refusingLast, t0 + 50_000).move)
    }

    @Test
    fun `the waiting screen that comes after a minute of refusing counts its two minutes from the noted time`() {
        val r = look(Probe.REFUSED, true, 302, t0, t0 + 30_000, t0 + 60_000)
        assertEquals(Recheck.WAIT, r.move)
        val since = Rules.waitingSince(0L, r.refusingSince)
        assertEquals(t0, since)
        assertFalse(Rules.waitingOver(since, t0 + Rules.WAITING_LIMIT_MS - 1))
        assertTrue(Rules.waitingOver(since, t0 + Rules.WAITING_LIMIT_MS))
    }

    @Test
    fun `the re-check's waiting screen takes the place of the page only, and not while a start is choosing`() {
        assertTrue(Rules.recheckWaitNow(Screen.WEB, connecting = false))
        assertFalse(Rules.recheckWaitNow(Screen.WEB, connecting = true))
        for (s in Screen.values().filter { it != Screen.WEB }) assertFalse("screen $s", Rules.recheckWaitNow(s, connecting = false))
    }

    @Test
    fun `the waiting screen offers the sign-in only while the outside address said the sign-in has ended`() {
        assertTrue(Rules.signInButton(Auth.SIGNED_OUT))
        for (a in listOf(Auth.OK, Auth.UNKNOWN, null)) assertFalse("$a", Rules.signInButton(a))
        // The button does at once what the give-up would do, so it shows exactly when the give-up opens the sign-in.
        for (a in listOf(Auth.SIGNED_OUT, Auth.OK, Auth.UNKNOWN, null)) {
            assertEquals("$a", Rules.waitingGivesUp(a) == Rules.GiveUp.SIGN_IN, Rules.signInButton(a))
        }
        // What the outside address answers: a redirect to Cloudflare's sign-in shows it; its error page does not.
        assertTrue(Rules.signInButton(Rules.authCheck(302, "https://team.cloudflareaccess.com/cdn-cgi/access/login/home.example.org")))
        assertFalse(Rules.signInButton(Rules.authCheck(530, null)))
        assertFalse(Rules.signInButton(Rules.authCheck(null, null)))
    }

    @Test
    fun `the waiting screen's Sign in does nothing while a look runs, as Retry does`() {
        // A tap during a retry's look used to open the outside address, and the look's end then put the waiting screen
        // back over it, also over the sign-in screen while the owner was in the browser.
        assertFalse(Rules.waitingSignInNow(Screen.WAITING, connecting = true))
        assertEquals(Rules.WaitStep.LATER, Rules.waitingStep(inFront = true, connecting = true, over = false))
        assertTrue(Rules.waitingSignInNow(Screen.WAITING, connecting = false))
        // Only from the waiting screen itself.
        for (s in Screen.values().filter { it != Screen.WAITING }) assertFalse("screen $s", Rules.waitingSignInNow(s, connecting = false))
    }

    @Test
    fun `a retry's look that ends puts the waiting screen up only while the waiting screen is still shown`() {
        assertTrue(Rules.lookEndWaits(Screen.WAITING))
        // Something took its place while the look ran (a sign-in that came back, "not answering", the sign-in screen).
        // MESSAGE is not among them: only a look puts that up, and no look runs beside another (`connecting`).
        for (s in Screen.values().filter { it != Screen.WAITING && it != Screen.MESSAGE }) assertFalse("screen $s", Rules.lookEndWaits(s))
        // A plain start put up its own "CineHarbor…" message: its end shows the waiting screen in its place, as before.
        assertTrue(Rules.lookEndWaits(Screen.MESSAGE))
    }

    @Test
    fun `a look that put up its own message ends on the waiting screen, also while an earlier waiting's two minutes run`() {
        // A retry opened the page, which is still loading (the waiting's two minutes go on until it is up), and a yes to
        // the setup question starts a look: it is no retry of the waiting screen, so it puts up its own "CineHarbor…"
        // message. When it finds nothing to open, that message used to stay, with no button and nothing more to come.
        assertTrue(Rules.lookEndWaits(Screen.MESSAGE))
    }

    @Test
    fun `a look that finds nothing to open leaves a page another way opened while it ran`() {
        // A plain start's look runs, and a sign-in comes back from the browser meanwhile (its page opens on the outside
        // address): the look's end used to put the waiting screen over that page.
        assertFalse(Rules.lookEndWaits(Screen.WEB))
        assertFalse(Rules.lookEndWaits(Screen.OFFLINE))
    }

    @Test
    fun `the waiting screen's sign-in button reads Hebrew first`() {
        assertEquals("התחבר מבחוץ · Sign in", Rules.SIGN_IN_OUTSIDE)
        assertTrue(Rules.SIGN_IN_OUTSIDE.first() in 'א'..'ת')
    }

    @Test
    fun `every re-check of a page, by what home and the outside address answer and for how long`() {
        // (home, page on home, outside status, since, last, now) -> move
        data class Row(val lan: Probe, val onLan: Boolean, val remote: Int?, val since: Long, val last: Long, val now: Long, val move: Recheck)
        val rows = listOf(
            // Both, at home: a page outside comes home; a page at home stays.
            Row(Probe.UP, false, null, 0L, 0L, t0, Recheck.TO_LAN),
            Row(Probe.UP, true, null, t0, t0, t0 + 2 * minute, Recheck.STAY),
            // Both, outside (home silent): a page at home moves outside; a page outside stays.
            Row(Probe.SILENT, true, null, 0L, 0L, t0, Recheck.TO_REMOTE),
            Row(Probe.SILENT, false, null, 0L, 0L, t0, Recheck.STAY),
            // Home refusing a few seconds (CineHarbor restarting): stays, whatever the outside says but a 200.
            Row(Probe.REFUSED, true, 302, 0L, 0L, t0, Recheck.STAY),
            Row(Probe.REFUSED, true, 530, t0, t0, t0 + 20_000, Recheck.STAY),
            Row(Probe.REFUSED, true, null, t0, t0, t0 + 20_000, Recheck.STAY),
            // Home refusing for minutes: the waiting screen, its sign-in redirect, Cloudflare's error or no answer.
            Row(Probe.REFUSED, true, 302, t0, t0 + 30_000, t0 + minute, Recheck.WAIT),
            Row(Probe.REFUSED, true, 530, t0, t0 + 90_000, t0 + 2 * minute, Recheck.WAIT),
            Row(Probe.REFUSED, true, null, t0, t0 + 30_000, t0 + minute, Recheck.WAIT),
            // Home refusing and CineHarbor answering outside: another network; the page moves out at once.
            Row(Probe.REFUSED, true, 200, 0L, 0L, t0, Recheck.TO_REMOTE),
            Row(Probe.REFUSED, true, 200, t0, t0 + 30_000, t0 + minute, Recheck.TO_REMOTE),
            // A page outside: home refusing moves nothing, however long.
            Row(Probe.REFUSED, false, null, t0, t0, t0 + 5 * minute, Recheck.STAY),
            // Home slow: a page on home asks outside and moves only for a 200 there; otherwise as a home that
            // refuses: it stays for under a minute, then the waiting screen. A page outside stays.
            Row(Probe.SLOW, true, 302, 0L, 0L, t0, Recheck.STAY),
            Row(Probe.SLOW, true, 530, t0, t0, t0 + 20_000, Recheck.STAY),
            Row(Probe.SLOW, true, 302, t0, t0 + 30_000, t0 + minute, Recheck.WAIT),
            Row(Probe.SLOW, true, 530, t0, t0 + 30_000, t0 + minute, Recheck.WAIT),
            Row(Probe.SLOW, true, null, t0, t0 + 30_000, t0 + minute, Recheck.WAIT),
            Row(Probe.SLOW, true, 200, 0L, 0L, t0, Recheck.TO_REMOTE),
            Row(Probe.SLOW, true, 200, t0, t0 + 30_000, t0 + minute, Recheck.TO_REMOTE),
            Row(Probe.SLOW, false, null, t0, t0, t0 + 5 * minute, Recheck.STAY),
        )
        for (r in rows) assertEquals("$r", r.move, look(r.lan, r.onLan, r.remote, r.since, r.last, r.now).move)
    }

    // ---------- home looked at once more before the page moves outside ----------

    @Test
    fun `a restart that ends during the outside look leaves the page at home`() {
        // Home refused (or was slow), and while the outside look was on its way CineHarbor at home came back: the 200 is
        // home's own answer through the outside address. Home is looked at once more, answers, and the page stays where
        // it is, with the note of "not answering" forgotten (so no look of the app's own follows).
        for (first in listOf(Probe.REFUSED, Probe.SLOW)) {
            assertTrue("$first", Rules.recheckLooksHomeAgain(first, onLan = true, remoteStatus = 200))
            for ((since, last) in listOf(0L to 0L, t0 to t0 + 30_000)) {
                val r = look(first, onLan = true, remoteStatus = 200, since = since, last = last, now = t0 + 40_000, homeAgain = Probe.UP)
                assertEquals("$first $since", Rules.Rechecked(Recheck.STAY, 0L, 0L), r)
                assertEquals("$first $since", null, Rules.selfLookAfter(r, Screen.WEB, visible = true))
            }
        }
    }

    @Test
    fun `another network, where home still refuses or is silent at the second look, moves the page outside as before`() {
        // Some other device holds the home address on this network: it refuses again, or is gone (silent). The page
        // moves to the outside address, and the note is forgotten, as before.
        for (again in listOf(Probe.REFUSED, Probe.SILENT)) {
            assertEquals("$again", Rules.Rechecked(Recheck.TO_REMOTE, 0L, 0L), look(Probe.REFUSED, onLan = true, remoteStatus = 200, since = 0L, last = 0L, now = t0, homeAgain = again))
            assertEquals("$again", Rules.Rechecked(Recheck.TO_REMOTE, 0L, 0L), look(Probe.REFUSED, onLan = true, remoteStatus = 200, since = t0, last = t0 + 30_000, now = t0 + 40_000, homeAgain = again))
        }
    }

    @Test
    fun `a home slow at both looks moves the page outside as before`() {
        assertEquals(Rules.Rechecked(Recheck.TO_REMOTE, 0L, 0L), look(Probe.SLOW, onLan = true, remoteStatus = 200, since = 0L, last = 0L, now = t0, homeAgain = Probe.SLOW))
        assertEquals(Rules.Rechecked(Recheck.TO_REMOTE, 0L, 0L), look(Probe.SLOW, onLan = true, remoteStatus = 200, since = t0, last = t0 + 30_000, now = t0 + 40_000, homeAgain = Probe.SLOW))
    }

    @Test
    fun `home is looked at a second time only before a move outside for home refusing or slow`() {
        // Not when the outside address gave no 200 (the page stays, or the waiting screen comes), not for a page already
        // outside, and not when home answered or was silent at the first look (that answer decides by itself).
        for (status in listOf(302, 401, 502, 530, null)) {
            assertFalse("$status", Rules.recheckLooksHomeAgain(Probe.REFUSED, onLan = true, remoteStatus = status))
            assertFalse("$status", Rules.recheckLooksHomeAgain(Probe.SLOW, onLan = true, remoteStatus = status))
        }
        assertFalse(Rules.recheckLooksHomeAgain(Probe.REFUSED, onLan = false, remoteStatus = 200))
        assertFalse(Rules.recheckLooksHomeAgain(Probe.UP, onLan = true, remoteStatus = null))
        assertFalse(Rules.recheckLooksHomeAgain(Probe.SILENT, onLan = true, remoteStatus = null))
        // A second look's answer changes nothing where none was owed: home silent at the first look moves outside.
        assertEquals(Recheck.TO_REMOTE, Rules.recheck(Probe.SILENT, true, null, Probe.UP, 0L, 0L, t0).move)
    }
}
