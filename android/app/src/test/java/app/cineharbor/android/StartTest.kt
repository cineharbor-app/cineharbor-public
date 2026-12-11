package app.cineharbor.android

import app.cineharbor.android.Rules.LoadError
import app.cineharbor.android.Rules.Probe
import app.cineharbor.android.Rules.Recheck
import app.cineharbor.android.Rules.Screen
import app.cineharbor.android.Rules.Start
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * Which address the app opens, at every kind of start, at a re-check and after a failed load; and the
 * waiting screen while CineHarbor restarts on the Mac. The error texts are the ones Android and Java give.
 */
class StartTest {
    // What Android's HttpURLConnection says when the Mac refuses the port (CineHarbor down at home).
    private val refusedOnPhone = "ConnectException: failed to connect to /192.168.1.20 (port 3000) from /192.168.1.5 (port 41234) after 1500ms: isConnected failed: ECONNREFUSED (Connection refused)"
    // ... and when nothing answers at that address (outside home).
    // What CineHarbor's health answer says (core/src/routes/api.ts).
    private val okBody = "{\"ok\":true}"
    private val timeoutOnPhone = "SocketTimeoutException: failed to connect to /192.168.1.20 (port 3000) from /10.20.30.40 (port 41234) after 1500ms"

    // ---------- one look at an address ----------

    @Test
    fun `a refused home probe while CineHarbor restarts is not read as outside`() {
        assertEquals(Probe.REFUSED, Rules.probeResult(null, false, refusedOnPhone))
        assertEquals(Probe.REFUSED, Rules.probeResult(null, false, "ConnectException: Connection refused"))
    }

    @Test
    fun `a home probe that times out is read as outside`() {
        assertEquals(Probe.SILENT, Rules.probeResult(null, false, timeoutOnPhone))
        assertEquals(Probe.SILENT, Rules.probeResult(null, false, "SocketTimeoutException: connect timed out"))
        assertEquals(Probe.SILENT, Rules.probeResult(null, false, "NoRouteToHostException: No route to host"))
        assertEquals(Probe.SILENT, Rules.probeResult(null, false, "ConnectException: failed to connect to /192.168.1.20 (port 3000) after 1500ms: connect failed: ENETUNREACH (Network is unreachable)"))
        assertEquals(Probe.SILENT, Rules.probeResult(null, false, "UnknownHostException: Unable to resolve host \"mac.example.org\""))
        assertEquals(Probe.SILENT, Rules.probeResult(null, false, null))
    }

    @Test
    fun `a status other than 200 at the home address counts as refused, not as outside`() {
        for (status in listOf(302, 401, 404, 500, 502, 503)) assertEquals("status $status", Probe.REFUSED, Rules.probeResult(status, true, null))
    }

    @Test
    fun `a home address that took the connection and then failed counts as refused`() {
        // CineHarbor shutting down: the Mac took the connection and closed it, or cut it.
        assertEquals(Probe.REFUSED, Rules.probeResult(null, true, "IOException: unexpected end of stream on http://192.168.1.20:3000/..."))
        assertEquals(Probe.REFUSED, Rules.probeResult(null, true, "SocketException: recvfrom failed: ECONNRESET (Connection reset by peer)"))
        assertEquals(Probe.REFUSED, Rules.probeResult(null, true, null))
    }

    @Test
    fun `a home address that takes the connection but answers slowly is not read as restarting`() {
        // Core busy at home: the Mac took the connection, and no answer came within the look's 1.5 s. Android
        // says "timeout" (its own HTTP code) or "Read timed out" (Java's socket).
        assertEquals(Probe.SLOW, Rules.probeResult(null, true, "SocketTimeoutException: timeout"))
        assertEquals(Probe.SLOW, Rules.probeResult(null, true, "SocketTimeoutException: Read timed out"))
        assertEquals(Probe.SLOW, Rules.probeResult(null, true, "InterruptedIOException: timeout | SocketTimeoutException: timeout"))
        // A timeout before the connection was made is still silent (not on this network).
        assertEquals(Probe.SILENT, Rules.probeResult(null, false, "SocketTimeoutException: connect timed out"))
    }

    @Test
    fun `at start a slow home address is opened unless CineHarbor answers outside`() {
        // The outside address is asked, as for a refusing home: another network's device may hang too.
        assertTrue(Rules.askRemote(Probe.SLOW, hasRemote = true, waiting = false))
        assertFalse(Rules.askRemote(Probe.SLOW, hasRemote = false, waiting = false))
        assertEquals(Start.REMOTE, Rules.startChoice(Probe.SLOW, 200, hasRemote = true, waiting = false))
        // The Mac is on this network, busy: at a plain start the page is opened at home (with a limit of its own,
        // Rules.slowLoadLimited), not the screen that says CineHarbor is restarting.
        for (status in listOf(null, 302, 401, 502, 524, 530)) {
            assertEquals("status $status", Start.LAN, Rules.startChoice(Probe.SLOW, status, hasRemote = true, waiting = false))
        }
        assertEquals(Start.LAN, Rules.startChoice(Probe.SLOW, null, hasRemote = false, waiting = false))
    }

    // ---------- a slow home: the page's limit, and the waiting screen's retries (E1) ----------

    @Test
    fun `a retry of the waiting screen that finds home slow and no answer outside keeps waiting, so its two minutes still end`() {
        // Core at home holds connections and does not answer (its event loop blocked), or a device on another
        // network takes the connection and hangs. Opening home here used to remove the retry, and nothing then
        // bounded the load: an empty page for good.
        val slow = Rules.probeResult(null, true, "SocketTimeoutException: timeout")
        for (status in listOf(null, 302, 401, 502, 524, 530)) {
            assertEquals("status $status", Start.WAIT, Rules.startChoice(slow, remoteStatus = status, hasRemote = true, waiting = true))
        }
        // Only home saved: nothing outside can answer, so the retry keeps waiting too.
        assertEquals(Start.WAIT, Rules.startChoice(slow, remoteStatus = null, hasRemote = false, waiting = true))
    }

    @Test
    fun `a retry of the waiting screen that finds home slow opens the outside address when CineHarbor answers there`() {
        assertTrue(Rules.askRemote(Probe.SLOW, hasRemote = true, waiting = true))
        assertEquals(Start.REMOTE, Rules.startChoice(Probe.SLOW, remoteStatus = 200, hasRemote = true, waiting = true))
    }

    private val home = "http://192.168.1.20:8480"
    private val outside = "https://home.example.org"

    /**
     * Every call of `openWeb` in MainActivity, with the address it opens and whether a look had just found
     * CineHarbor up there (`homeAnswered`), and whether the page then gets the twenty-second limit.
     */
    @Test
    fun `every page opened on the home address without a look that just found CineHarbor there has the twenty-second limit`() {
        data class Opening(val what: String, val address: String, val homeAnswered: Boolean, val limited: Boolean)
        val openings = listOf(
            // connect: a start, a retry of the waiting screen or of "not answering", a setup link accepted, the address
            // form, a recreation whose page cannot come back. Only a look that found CineHarbor at home spares the limit.
            Opening("a start whose look found home up", home, Rules.startFoundHome(Start.LAN, Probe.UP), false),
            Opening("a start whose look found home slow", home, Rules.startFoundHome(Start.LAN, Probe.SLOW), true),
            Opening("a start with only home saved, home silent", home, Rules.startFoundHome(Start.LAN, Probe.SILENT), true),
            Opening("a start that chose outside", outside, Rules.startFoundHome(Start.REMOTE, Probe.REFUSED), false),
            Opening("a start that chose outside with no home saved", outside, Rules.startFoundHome(Start.REMOTE, null), false),
            // restore: Android ended the process, or recreated the screen (font, display size, language): no look.
            Opening("a page restored on home", home, false, true),
            Opening("a page restored outside", outside, false, false),
            // onRenderProcessGone (at once) and reopenDropped (at the return, from onStart or an intent): no look.
            Opening("a page reopened on home after its renderer was lost", home, false, true),
            Opening("a page reopened outside after its renderer was lost", outside, false, false),
            // switchTo behind "not answering", the waiting screen or the sign-in screen: a move home only follows a look
            // that found CineHarbor at home; a move outside (a re-check, a load error at home) is not home.
            Opening("a move home found by a re-check", home, true, false),
            Opening("a move outside", outside, false, false),
            // receiveLogin, "Sign in here", the waiting screen's "Sign in" and its give-up: the outside address.
            Opening("a sign-in that came back", outside, false, false),
            Opening("the outside sign-in from the waiting screen", outside, false, false),
        )
        for (o in openings) assertEquals(o.what, o.limited, Rules.slowLoadLimited(o.address, home, o.homeAnswered))
    }

    @Test
    fun `the home address is known whatever its slash at the end or its capitals, and nothing is home when none is saved`() {
        assertTrue(Rules.slowLoadLimited("http://192.168.1.20:8480/", home, homeAnswered = false))
        assertTrue(Rules.slowLoadLimited("HTTP://192.168.1.20:8480", "$home/", homeAnswered = false))
        assertFalse(Rules.slowLoadLimited(home, null, homeAnswered = false))
        assertFalse(Rules.slowLoadLimited(home, "  ", homeAnswered = false))
        // An outside address saved equal to the home one (an old form saved the Mac's address there) is home.
        assertTrue(Rules.slowLoadLimited(home, home, homeAnswered = false))
    }

    @Test
    fun `every page opened on a home that never answers reaches a screen with a button within a bounded time`() {
        // Home takes the connection and never answers: no load error and no page finished. Every opening on home that no
        // look just found up has the limit; at twenty seconds the waiting screen (Retry), and at most two minutes later
        // "not answering" (Retry, Change address) or the sign-in.
        val armedAt = 7_000_000L
        assertTrue(Rules.slowLoadLimited(home, home, homeAnswered = false))
        assertTrue(Rules.slowLoadWaits(armedAt, armedAt + Rules.SLOW_LOAD_MS, Screen.WEB, samePage = true))
        // The waiting screen's retries find home slow and keep waiting; its two minutes end it.
        assertEquals(Start.WAIT, Rules.startChoice(Probe.SLOW, null, hasRemote = true, waiting = true))
        assertEquals(Start.WAIT, Rules.startChoice(Probe.SLOW, null, hasRemote = false, waiting = true))
        val since = Rules.waitingSince(0L, armedAt + Rules.SLOW_LOAD_MS)
        assertTrue(Rules.waitingOver(since, armedAt + Rules.SLOW_LOAD_MS + Rules.WAITING_LIMIT_MS))
        // Only home saved, home silent: a retry waits on too (it used to open home again, an empty page for 20 s).
        assertEquals(Start.WAIT, Rules.startChoice(Probe.SILENT, null, hasRemote = false, waiting = true))
    }

    /**
     * A home that takes the connection and never answers (no load error, no page finished), walked through the rules
     * in the order the activity runs them, from a page opened on it at [t0]: `openWeb` (Rules.slowLoadLimited), its
     * limit (`slowLoadCheck`, Rules.slowLoadWaits), the waiting screen (`showWaiting` and `takeWaitingStep`,
     * Rules.waitingStep, Rules.waitingSince, Rules.waitingOver), and each retry's look (`connect`, Rules.askRemote,
     * Rules.startChoice), which finds home as [retryFinds] and gets no 200 outside ([hasRemote]: an outside address is
     * saved). No step may show the page again before a look found CineHarbor: a retry that opened home again on a home
     * that never answers showed an empty page for 20 s, in turns with the waiting screen. The app is in front. Returns
     * when the first screen with a button came (the waiting screen, with Retry) and when the waiting gave up ("not
     * answering", with Retry and Change address), or null when the page opened has no limit.
     */
    private fun neverAnswering(t0: Long, homeAnswered: Boolean, retryFinds: Probe, hasRemote: Boolean): Pair<Long, Long>? {
        if (!Rules.slowLoadLimited(home, home, homeAnswered)) return null
        var now = t0 + Rules.SLOW_LOAD_MS
        assertTrue("the limit is due", Rules.slowLoadWaits(t0, now, Screen.WEB, samePage = true))
        val firstButton = now
        var since = Rules.waitingSince(0L, now)
        repeat(1_000) {
            // showWaiting's own step (a page that failed after the two minutes gives up there), then the retry 5 s on.
            if (Rules.waitingStep(inFront = true, connecting = false, over = Rules.waitingOver(since, now)) == Rules.WaitStep.GIVE_UP) return firstButton to now
            now += Rules.WAITING_RETRY_MS
            if (Rules.waitingStep(inFront = true, connecting = false, over = Rules.waitingOver(since, now)) == Rules.WaitStep.GIVE_UP) return firstButton to now
            // The retry's look: 1.5 s at home, and 4 s outside when it is asked.
            now += 1_500 + (if (Rules.askRemote(retryFinds, hasRemote, waiting = true)) 4_000 else 0)
            when (Rules.startChoice(retryFinds, remoteStatus = null, hasRemote = hasRemote, waiting = true)) {
                Start.WAIT -> since = Rules.waitingSince(since, now)
                Start.LAN -> fail("a retry that found home ${retryFinds.name.lowercase()} showed the page again before a look found CineHarbor there")
                Start.REMOTE -> fail("no 200 outside, so nothing moves outside")
            }
        }
        fail("the waiting never ended")
        return null
    }

    @Test
    fun `every way a page is opened on a home that never answers ends on a screen with a button within twenty seconds, and its waiting ends within two minutes more`() {
        data class Opening(val what: String, val homeAnswered: Boolean, val retryFinds: Probe, val hasRemote: Boolean)
        val t0 = 9_000_000L
        val openings = listOf(
            // connect: a start (or a retry of "not answering", the form's Continue, a yes to the setup question).
            Opening("a start that found home slow, both saved", Rules.startFoundHome(Start.LAN, Probe.SLOW), Probe.SLOW, true),
            Opening("a start that found home slow, only home saved", Rules.startFoundHome(Start.LAN, Probe.SLOW), Probe.SLOW, false),
            Opening("a start that found home silent, only home saved", Rules.startFoundHome(Start.LAN, Probe.SILENT), Probe.SILENT, false),
            // restore (Android ended the process, or recreated the screen), onRenderProcessGone and reopenDropped (the
            // renderer was lost): no look before them. Their retries then find home slow or, with only home saved, silent.
            Opening("a page restored on home, both saved", false, Probe.SLOW, true),
            Opening("a page restored on home, only home saved", false, Probe.SILENT, false),
            Opening("a page reopened on home after its renderer was lost, both saved", false, Probe.SLOW, true),
            Opening("a page reopened on home after its renderer was lost, only home saved", false, Probe.SLOW, false),
        )
        // The page's limit, the two minutes, and at most one retry and its look after them: no page opened again between.
        val bound = Rules.SLOW_LOAD_MS + Rules.WAITING_LIMIT_MS + Rules.WAITING_RETRY_MS + 5_500
        for (o in openings) {
            val walked = neverAnswering(t0, o.homeAnswered, o.retryFinds, o.hasRemote)
            if (walked == null) {
                fail("${o.what}: no limit")
                return
            }
            val (button, end) = walked
            assertEquals(o.what, t0 + Rules.SLOW_LOAD_MS, button)
            assertTrue("${o.what}: the waiting ended ${(end - t0) / 1000} s in", end - t0 <= bound)
            assertTrue("${o.what}: the waiting lasted its two minutes", end - button >= Rules.WAITING_LIMIT_MS)
        }
        // Its give-up shows "not answering" (Retry, Change address), or the sign-in when the outside address asked for one.
        assertEquals(Rules.GiveUp.OFFLINE, Rules.waitingGivesUp(null))
        // A page opened just after a look found CineHarbor up at home has no limit, by the decision: only a look that
        // found it there spares a page the limit (a start that found home up, a move home a re-check found).
        assertEquals(null, neverAnswering(t0, Rules.startFoundHome(Start.LAN, Probe.UP), Probe.SLOW, true))
        assertEquals(null, neverAnswering(t0, homeAnswered = true, retryFinds = Probe.SLOW, hasRemote = true))
    }

    @Test
    fun `a page opened on a slow home that has not finished loading within twenty seconds gives way to the waiting screen`() {
        val armed = 1_000_000L
        assertFalse(Rules.slowLoadWaits(armed, armed + 19_999, Screen.WEB, samePage = true))
        assertTrue(Rules.slowLoadWaits(armed, armed + 20_000, Screen.WEB, samePage = true))
        assertEquals(20_000L, Rules.SLOW_LOAD_MS)
    }

    @Test
    fun `a page opened on a slow home that finished loading, or was replaced, keeps its place`() {
        val armed = 1_000_000L
        // Finished: the limit was cleared (0).
        assertFalse(Rules.slowLoadWaits(0L, armed + 60_000, Screen.WEB, samePage = true))
        // Another page since (a move, a renderer's reload, a sign-in): not the page the limit was for.
        assertFalse(Rules.slowLoadWaits(armed, armed + 60_000, Screen.WEB, samePage = false))
        // Another screen took over already (its load failed, the sign-in, the address form).
        for (s in Screen.values().filter { it != Screen.WEB }) {
            assertFalse("screen $s", Rules.slowLoadWaits(armed, armed + 60_000, s, samePage = true))
        }
    }

    @Test
    fun `the waiting screen for a home that is slow or has not answered at all says home has not answered yet`() {
        // One text for both: "home is slow" was untrue for a home that is silent (only home saved, and the page's limit).
        for (hasRemote in listOf(true, false)) assertEquals(Rules.WaitReason.SLOW, Rules.waitReason(Probe.SLOW, hasRemote))
        assertEquals(Rules.WaitReason.SLOW, Rules.waitReason(Probe.SILENT, hasRemote = false))
        assertEquals("רגע, הבית עדיין לא עונה…", Rules.waitingTitle(Rules.WaitReason.SLOW))
        assertEquals("האפליקציה מנסה שוב כל כמה שניות.\nHome has not answered yet. The app tries again every few seconds.", Rules.waitingText(Rules.WaitReason.SLOW))
        for (line in listOf(Rules.waitingTitle(Rules.WaitReason.SLOW), Rules.waitingText(Rules.WaitReason.SLOW).lines().first())) {
            assertTrue(line, line.first() in 'א'..'ת')
        }
    }

    @Test
    fun `the waiting screen for a home that refuses keeps its words`() {
        // With an outside address saved, a silent home is Cloudflare saying the Mac is down: CineHarbor starting again.
        for (p in listOf(Probe.REFUSED, Probe.SILENT, Probe.UP, null)) assertEquals("$p", Rules.WaitReason.RESTARTING, Rules.waitReason(p, hasRemote = true))
        for (p in listOf(Probe.REFUSED, Probe.UP, null)) assertEquals("$p", Rules.WaitReason.RESTARTING, Rules.waitReason(p, hasRemote = false))
        assertEquals(Rules.WAITING_TITLE, Rules.waitingTitle(Rules.WaitReason.RESTARTING))
        assertEquals(Rules.WAITING_TEXT, Rules.waitingText(Rules.WaitReason.RESTARTING))
    }

    /**
     * One start as `connect` runs it: the home look (null: no home address saved), the outside look when
     * Rules.askRemote asks for it ([remoteStatus] is what it would answer), the choice, and whether the page
     * opened gets the twenty-second limit (the address chosen as `connect` picks it, and whether its look found
     * CineHarbor at home).
     */
    private fun start(lan: Probe?, remoteStatus: Int?, hasRemote: Boolean, waiting: Boolean): Pair<Start, Boolean> {
        val asked = hasRemote && Rules.askRemote(lan, hasRemote, waiting)
        val choice = Rules.startChoice(lan, if (asked) remoteStatus else null, hasRemote, waiting)
        val savedLan = if (lan != null) home else null
        val savedRemote = if (hasRemote) outside else null
        val opened = when (choice) {
            Start.LAN -> savedLan ?: savedRemote
            Start.REMOTE -> savedRemote ?: savedLan
            Start.WAIT -> null
        }
        return choice to (opened != null && Rules.slowLoadLimited(opened, savedLan, Rules.startFoundHome(choice, lan)))
    }

    @Test
    fun `every start and every retry of the waiting screen, by what home and the outside address answer`() {
        val lim = true
        val none = false
        // Only the outside address: opened with no look; a retry (Cloudflare said the Mac is down) waits while it
        // still says so, and opens it otherwise.
        assertEquals(Start.REMOTE to none, start(null, 200, hasRemote = true, waiting = false))
        assertEquals(Start.WAIT to none, start(null, 530, hasRemote = true, waiting = true))
        for (s in listOf(200, 302, null)) assertEquals("$s", Start.REMOTE to none, start(null, s, hasRemote = true, waiting = true))
        // Only home: up opens it, also at a retry; silent opens it with the limit at a plain start (no look found
        // CineHarbor there), and a retry keeps waiting; refusing waits; slow opens it with the limit, and a retry waits.
        for (w in listOf(false, true)) assertEquals("retry $w", Start.LAN to none, start(Probe.UP, null, hasRemote = false, waiting = w))
        assertEquals(Start.LAN to lim, start(Probe.SILENT, null, hasRemote = false, waiting = false))
        assertEquals(Start.WAIT to none, start(Probe.SILENT, null, hasRemote = false, waiting = true))
        assertEquals(Start.WAIT to none, start(Probe.REFUSED, null, hasRemote = false, waiting = false))
        assertEquals(Start.LAN to lim, start(Probe.SLOW, null, hasRemote = false, waiting = false))
        assertEquals(Start.WAIT to none, start(Probe.SLOW, null, hasRemote = false, waiting = true))
        // Both, at home: home, at a start and at a retry.
        for (w in listOf(false, true)) assertEquals("retry $w", Start.LAN to none, start(Probe.UP, 302, hasRemote = true, waiting = w))
        // Both, outside (home silent): the outside address with no look; a retry waits while Cloudflare says down.
        assertEquals(Start.REMOTE to none, start(Probe.SILENT, 530, hasRemote = true, waiting = false))
        assertEquals(Start.WAIT to none, start(Probe.SILENT, 530, hasRemote = true, waiting = true))
        for (s in listOf(200, 302, null)) assertEquals("$s", Start.REMOTE to none, start(Probe.SILENT, s, hasRemote = true, waiting = true))
        // Home refusing (a few seconds or minutes look the same to one start): outside only when CineHarbor
        // answers there; its sign-in, Cloudflare's error or no answer wait.
        for (w in listOf(false, true)) {
            assertEquals("retry $w", Start.REMOTE to none, start(Probe.REFUSED, 200, hasRemote = true, waiting = w))
            for (s in listOf(302, 502, 530, null)) assertEquals("$s retry $w", Start.WAIT to none, start(Probe.REFUSED, s, hasRemote = true, waiting = w))
        }
        // Home slow (a moment or for ever look the same to one start): outside when CineHarbor answers there;
        // otherwise a plain start opens home with the limit, and a retry keeps waiting.
        for (w in listOf(false, true)) assertEquals("retry $w", Start.REMOTE to none, start(Probe.SLOW, 200, hasRemote = true, waiting = w))
        for (s in listOf(302, 502, 530, null)) {
            assertEquals("$s", Start.LAN to lim, start(Probe.SLOW, s, hasRemote = true, waiting = false))
            assertEquals("$s retry", Start.WAIT to none, start(Probe.SLOW, s, hasRemote = true, waiting = true))
        }
    }

    @Test
    fun `a home slow for a moment keeps its page, and a home slow for ever ends on the waiting screen and its give-up`() {
        // For a moment: the page finished within the twenty seconds, which cleared the limit.
        assertFalse(Rules.slowLoadWaits(0L, 20_000L + 5, Screen.WEB, samePage = true))
        // For ever: the waiting screen at twenty seconds; its retries keep finding home slow and keep waiting...
        assertTrue(Rules.slowLoadWaits(5L, 20_005L, Screen.WEB, samePage = true))
        assertEquals(Start.WAIT, Rules.startChoice(Probe.SLOW, 302, hasRemote = true, waiting = true))
        // ...until two minutes after the waiting began, then "not answering" (or the sign-in, when asked for).
        val since = Rules.waitingSince(0L, 20_005L)
        assertFalse(Rules.waitingOver(since, since + Rules.WAITING_LIMIT_MS - 1))
        assertTrue(Rules.waitingOver(since, since + Rules.WAITING_LIMIT_MS))
        assertEquals(Rules.WaitStep.GIVE_UP, Rules.waitingStep(inFront = true, connecting = false, over = true))
    }

    @Test
    fun `a recheck that finds home slow leaves the page where it is`() {
        // A page outside: home is not asked about, and nothing moves.
        assertFalse(Rules.recheckAsksRemote(Probe.SLOW, onLan = false))
        assertEquals(Recheck.STAY, Rules.recheckChoice(Probe.SLOW, onLan = false, remoteStatus = null))
        // A page on home: the outside address is asked, and anything but a 200 there leaves the page (busy, not gone).
        for (status in listOf(302, 401, 502, 524, 530, null)) {
            assertEquals("status $status", Recheck.STAY, Rules.recheckChoice(Probe.SLOW, onLan = true, remoteStatus = status))
        }
    }

    @Test
    fun `a recheck that finds home slow while the page is on home moves it outside when CineHarbor answers there`() {
        // A network where some device (or a slow proxy) holds the home address's connection: the page left on home
        // used to stay there for good, its requests failing, because the outside address was never asked.
        assertTrue(Rules.recheckAsksRemote(Probe.SLOW, onLan = true))
        assertEquals(Recheck.TO_REMOTE, Rules.recheckChoice(Probe.SLOW, onLan = true, remoteStatus = 200))
        assertEquals(Recheck.TO_REMOTE, Rules.recheckChoice(Rules.probeResult(null, true, "SocketTimeoutException: timeout"), onLan = true, remoteStatus = 200))
    }

    @Test
    fun `a connection reset by the home address counts as refused, not as outside`() {
        assertEquals(Probe.REFUSED, Rules.probeResult(null, false, "SocketException: Connection reset"))
        assertEquals(Probe.REFUSED, Rules.probeResult(null, false, "SocketException: recvfrom failed: ECONNRESET (Connection reset by peer)"))
    }

    @Test
    fun `a good answer from home is up`() {
        // Core's GET /api/health answers exactly {"ok":true}.
        assertEquals(Probe.UP, Rules.probeResult(200, true, null, okBody))
    }

    // ---------- every way the app starts ----------

    @Test
    fun `a first start with nothing saved asks for the address`() {
        assertTrue(Rules.setupFirst(null, null))
        // An empty value (an old setup link could save one) is nothing saved.
        assertTrue(Rules.setupFirst("", " "))
        assertFalse(Rules.setupFirst("http://192.168.1.20:3000", null))
        assertFalse(Rules.setupFirst(null, "https://home.example.org"))
    }

    @Test
    fun `at start with only a home address saved the app opens it when it answers or is silent`() {
        assertFalse(Rules.askRemote(Probe.UP, hasRemote = false, waiting = false))
        assertEquals(Start.LAN, Rules.startChoice(Probe.UP, null, hasRemote = false, waiting = false))
        // Silent: as before, the page is opened there, and its load error shows "not answering".
        assertEquals(Start.LAN, Rules.startChoice(Probe.SILENT, null, hasRemote = false, waiting = false))
    }

    @Test
    fun `with only home saved, a retry of the waiting screen waits while home is silent, and opens the page once a look finds CineHarbor there`() {
        // A plain start as today: silent home opened with the limit (a quick load error shows "not answering" at once).
        assertEquals(Start.LAN, Rules.startChoice(Probe.SILENT, null, hasRemote = false, waiting = false))
        assertTrue(Rules.slowLoadLimited(home, home, Rules.startFoundHome(Start.LAN, Probe.SILENT)))
        // A retry waits on while home is silent, as it already did while home refuses or is slow, under the words for a
        // home that has not answered yet: an empty page (20 s) and the waiting screen used to take turns for two minutes.
        assertEquals(Start.WAIT, Rules.startChoice(Probe.SILENT, null, hasRemote = false, waiting = true))
        assertEquals(Rules.WaitReason.SLOW, Rules.waitReason(Probe.SILENT, hasRemote = false))
        // A retry whose look finds CineHarbor opens the page, with no limit.
        assertEquals(Start.LAN, Rules.startChoice(Probe.UP, null, hasRemote = false, waiting = true))
        assertFalse(Rules.slowLoadLimited(home, home, Rules.startFoundHome(Start.LAN, Probe.UP)))
        // The two minutes end on "not answering" (no outside address, so no sign-in to open).
        val since = 3_000_000L
        assertEquals(Rules.WaitStep.GIVE_UP, Rules.waitingStep(inFront = true, connecting = false, over = Rules.waitingOver(since, since + Rules.WAITING_LIMIT_MS)))
        assertEquals(Rules.GiveUp.OFFLINE, Rules.waitingGivesUp(null))
    }

    @Test
    fun `at start with only a home address saved and CineHarbor restarting the app waits`() {
        assertFalse(Rules.askRemote(Probe.REFUSED, hasRemote = false, waiting = false))
        assertEquals(Start.WAIT, Rules.startChoice(Probe.REFUSED, null, hasRemote = false, waiting = false))
        assertEquals(Start.WAIT, Rules.startChoice(Probe.REFUSED, null, hasRemote = false, waiting = true))
    }

    @Test
    fun `at start with only an outside address saved the app opens it without a look`() {
        assertFalse(Rules.askRemote(null, hasRemote = true, waiting = false))
        assertEquals(Start.REMOTE, Rules.startChoice(null, null, hasRemote = true, waiting = false))
    }

    @Test
    fun `at start at home the app opens the home address`() {
        assertFalse(Rules.askRemote(Probe.UP, hasRemote = true, waiting = false))
        assertFalse(Rules.askRemote(Probe.UP, hasRemote = true, waiting = true))
        assertEquals(Start.LAN, Rules.startChoice(Probe.UP, null, hasRemote = true, waiting = false))
        assertEquals(Start.LAN, Rules.startChoice(Probe.UP, null, hasRemote = true, waiting = true))
    }

    @Test
    fun `at start outside the app opens the outside address without asking it first`() {
        assertFalse(Rules.askRemote(Probe.SILENT, hasRemote = true, waiting = false))
        assertEquals(Start.REMOTE, Rules.startChoice(Probe.SILENT, null, hasRemote = true, waiting = false))
    }

    @Test
    fun `at start, a refused home address and a working remote address choose the remote one`() {
        // Another network with some device at the same private address: CineHarbor answers outside.
        assertTrue(Rules.askRemote(Probe.REFUSED, hasRemote = true, waiting = false))
        assertEquals(Start.REMOTE, Rules.startChoice(Probe.REFUSED, 200, hasRemote = true, waiting = false))
    }

    @Test
    fun `at start, a refused home address and a remote address that is down wait instead of moving`() {
        // At home while CineHarbor restarts: Cloudflare cannot reach it either, or sends to its sign-in.
        for (status in listOf(502, 530, 302, 401, 403)) {
            assertEquals("status $status", Start.WAIT, Rules.startChoice(Probe.REFUSED, status, hasRemote = true, waiting = false))
        }
        assertEquals(Start.WAIT, Rules.startChoice(Probe.REFUSED, null, hasRemote = true, waiting = false))
    }

    @Test
    fun `with the Mac off the retries of the waiting screen keep waiting while Cloudflare says the Mac is down`() {
        // The first start cannot tell a Mac that is off from outside: it opens the outside address, as before.
        assertEquals(Start.REMOTE, Rules.startChoice(Probe.SILENT, null, hasRemote = true, waiting = false))
        // Its retries ask the outside address first, so the page is not opened every 5 s only to fail again.
        assertTrue(Rules.askRemote(Probe.SILENT, hasRemote = true, waiting = true))
        assertTrue(Rules.askRemote(null, hasRemote = true, waiting = true))
        for (status in listOf(502, 503, 504, 520, 521, 522, 523, 524, 530)) {
            assertEquals("status $status", Start.WAIT, Rules.startChoice(Probe.SILENT, status, hasRemote = true, waiting = true))
        }
        // CineHarbor answers outside, or wants a sign-in, or nothing answers: the page is opened (as at a start).
        for (status in listOf(200, 302, null)) {
            assertEquals("status $status", Start.REMOTE, Rules.startChoice(Probe.SILENT, status, hasRemote = true, waiting = true))
        }
    }

    // ---------- a re-check of the address ----------

    // Every re-check, by what home and the outside address answer. The outside address is asked only when
    // home refused while the page is on home (Rules.recheckAsksRemote); otherwise its status is null.

    @Test
    fun `a recheck after a refused probe stays on the current address`() {
        // At home while CineHarbor restarts: Cloudflare cannot reach it either (502, 530), or sends to its
        // sign-in (302, 401), or does not answer in time.
        for (status in listOf(502, 530, 302, 401, 403, null)) {
            assertEquals("status $status", Recheck.STAY, Rules.recheckChoice(Probe.REFUSED, onLan = true, remoteStatus = status))
        }
        // Already outside: home is not asked about, and nothing moves.
        assertEquals(Recheck.STAY, Rules.recheckChoice(Probe.REFUSED, onLan = false, remoteStatus = null))
        assertEquals(Recheck.STAY, Rules.recheckChoice(Probe.REFUSED, onLan = false, remoteStatus = 200))
    }

    @Test
    fun `a recheck on the home address refused there while CineHarbor answers outside moves outside`() {
        // Another network with some device at the home address (it refuses the port, or answers 404): the
        // page left on the home address used to stay there for good, its requests failing.
        assertEquals(Recheck.TO_REMOTE, Rules.recheckChoice(Rules.probeResult(null, false, refusedOnPhone), onLan = true, remoteStatus = 200))
        assertEquals(Recheck.TO_REMOTE, Rules.recheckChoice(Rules.probeResult(404, true, null), onLan = true, remoteStatus = 200))
    }

    @Test
    fun `a recheck asks the outside address only when home refused or was slow while the page is on home`() {
        assertTrue(Rules.recheckAsksRemote(Probe.REFUSED, onLan = true))
        assertFalse(Rules.recheckAsksRemote(Probe.REFUSED, onLan = false))
        assertTrue(Rules.recheckAsksRemote(Probe.SLOW, onLan = true))
        assertFalse(Rules.recheckAsksRemote(Probe.SLOW, onLan = false))
        for (p in listOf(Probe.UP, Probe.SILENT)) {
            assertFalse("$p", Rules.recheckAsksRemote(p, onLan = true))
            assertFalse("$p", Rules.recheckAsksRemote(p, onLan = false))
        }
    }

    @Test
    fun `a recheck that finds home moves the page home`() {
        assertEquals(Recheck.TO_LAN, Rules.recheckChoice(Probe.UP, onLan = false, remoteStatus = null))
        assertEquals(Recheck.STAY, Rules.recheckChoice(Probe.UP, onLan = true, remoteStatus = null))
    }

    @Test
    fun `a recheck whose home probe gets no answer moves the page outside`() {
        assertEquals(Recheck.TO_REMOTE, Rules.recheckChoice(Probe.SILENT, onLan = true, remoteStatus = null))
        assertEquals(Recheck.STAY, Rules.recheckChoice(Probe.SILENT, onLan = false, remoteStatus = null))
    }

    // ---------- a failed load of the page ----------

    @Test
    fun `a refused load at home shows the waiting screen instead of moving outside`() {
        for (d in listOf("net::ERR_CONNECTION_REFUSED", "net::ERR_CONNECTION_RESET", "net::ERR_EMPTY_RESPONSE")) {
            assertEquals(d, LoadError.WAIT, Rules.loadError(onBase = true, baseIsRemote = false, hasRemote = true, description = d))
            assertEquals(d, LoadError.WAIT, Rules.loadError(onBase = true, baseIsRemote = false, hasRemote = false, description = d))
        }
    }

    @Test
    fun `a load at home that gets no answer still moves to the outside address`() {
        for (d in listOf("net::ERR_CONNECTION_TIMED_OUT", "net::ERR_ADDRESS_UNREACHABLE", "net::ERR_NAME_NOT_RESOLVED", null)) {
            assertEquals("$d", LoadError.TO_REMOTE, Rules.loadError(onBase = true, baseIsRemote = false, hasRemote = true, description = d))
            assertEquals("$d", LoadError.OFFLINE, Rules.loadError(onBase = true, baseIsRemote = false, hasRemote = false, description = d))
        }
    }

    @Test
    fun `a load error outside home or on another site shows the not-answering screen`() {
        for (d in listOf("net::ERR_CONNECTION_REFUSED", "net::ERR_INTERNET_DISCONNECTED")) {
            assertEquals(LoadError.OFFLINE, Rules.loadError(onBase = true, baseIsRemote = true, hasRemote = true, description = d))
            assertEquals(LoadError.OFFLINE, Rules.loadError(onBase = false, baseIsRemote = false, hasRemote = true, description = d))
        }
    }

    @Test
    fun `Cloudflare's origin-down answers to the page show the waiting screen`() {
        for (status in listOf(502, 503, 504) + (520..530)) {
            assertTrue("status $status", Rules.httpErrorWaits(status, mainFrameOfBase = true, screen = Screen.WEB))
        }
    }

    @Test
    fun `other HTTP errors of the page leave it as it is`() {
        for (status in listOf(400, 401, 403, 404, 500, 501, 505, 519, 531)) {
            assertFalse("status $status", Rules.httpErrorWaits(status, mainFrameOfBase = true, screen = Screen.WEB))
        }
    }

    @Test
    fun `an HTTP error of another frame or behind a native screen does not show the waiting screen`() {
        assertFalse(Rules.httpErrorWaits(530, mainFrameOfBase = false, screen = Screen.WEB))
        for (s in Screen.values().filter { it != Screen.WEB }) assertFalse("screen $s", Rules.httpErrorWaits(530, mainFrameOfBase = true, screen = s))
    }

    // ---------- the waiting screen ----------

    @Test
    fun `the waiting screen gives up after two minutes`() {
        val since = 1_000_000L
        assertFalse(Rules.waitingOver(since, since))
        assertFalse(Rules.waitingOver(since, since + 119_999))
        assertTrue(Rules.waitingOver(since, since + 120_000))
        // No waiting runs: nothing to give up.
        assertFalse(Rules.waitingOver(0L, since))
    }

    @Test
    fun `the waiting screen does nothing while the app is in the background, and takes its step when it comes back`() {
        // Away: no retry and no giving up (the give-up can open the outside address, and with it the browser).
        for (over in listOf(true, false)) {
            assertEquals("over $over", Rules.WaitStep.LATER, Rules.waitingStep(inFront = false, connecting = false, over = over))
        }
        // In front (also at the return): two minutes over gives up, otherwise it tries again.
        assertEquals(Rules.WaitStep.GIVE_UP, Rules.waitingStep(inFront = true, connecting = false, over = true))
        assertEquals(Rules.WaitStep.RETRY, Rules.waitingStep(inFront = true, connecting = false, over = false))
        // A look already running (Retry was tapped) ends in its own step.
        for (over in listOf(true, false)) {
            assertEquals("over $over", Rules.WaitStep.LATER, Rules.waitingStep(inFront = true, connecting = true, over = over))
        }
    }

    @Test
    fun `after two minutes of waiting an outside address that asks for a sign-in opens the sign-in`() {
        // Another network with some device at the home address, and the sign-in ended: home refuses, the
        // outside address sends to Cloudflare's sign-in. Waiting longer, or "not answering" and its Retry,
        // would never end; the sign-in does.
        assertEquals(Rules.GiveUp.SIGN_IN, Rules.waitingGivesUp(Rules.Auth.SIGNED_OUT))
    }

    @Test
    fun `after two minutes of waiting anything else shows the not-answering screen`() {
        assertEquals(Rules.GiveUp.OFFLINE, Rules.waitingGivesUp(Rules.Auth.UNKNOWN))
        assertEquals(Rules.GiveUp.OFFLINE, Rules.waitingGivesUp(Rules.Auth.OK))
        assertEquals(Rules.GiveUp.OFFLINE, Rules.waitingGivesUp(null))
    }

    @Test
    fun `a page that fails again while waiting does not start the two minutes again`() {
        val since = 1_000_000L
        assertEquals(since, Rules.waitingSince(since, since + 60_000))
        assertEquals(since + 5, Rules.waitingSince(0L, since + 5))
        // The Mac off: open, fail, wait, open again... still ends two minutes after the first wait.
        var s = 0L
        var now = since
        var tries = 0
        while (!Rules.waitingOver(s, now) && tries++ < 1000) {
            s = Rules.waitingSince(s, now)
            now += Rules.WAITING_RETRY_MS
        }
        assertEquals(since + Rules.WAITING_LIMIT_MS, now)
    }

    @Test
    fun `the waiting screen's Hebrew lines begin with a Hebrew word`() {
        for (line in listOf(Rules.WAITING_TITLE, Rules.WAITING_TEXT.lines().first(), Rules.RETRY)) {
            assertTrue(line, line.first() in 'א'..'ת')
        }
        assertEquals("CineHarbor is starting again. This takes a few seconds.", Rules.WAITING_TEXT.lines()[1])
    }

    @Test
    fun `the not-answering title begins with a right-to-left mark`() {
        assertEquals('‏', Rules.OFFLINE_TITLE.first())
        assertEquals("CineHarbor לא עונה", Rules.OFFLINE_TITLE.drop(1))
    }

    // ---------- what counts as home (C2) ----------

    @Test
    fun `only CineHarbor's own health answer counts as home answering`() {
        assertEquals(Probe.UP, Rules.probeResult(200, true, null, okBody))
        assertEquals(Probe.UP, Rules.probeResult(200, true, null, " { \"ok\" : true }\n"))
        assertEquals(Probe.UP, Rules.probeResult(200, true, null, "{\"ok\":true,\"version\":\"0.9.231\"}"))
        // A 200 with anything else is some other thing living at that address: a captive portal, a router.
        for (other in listOf("<html>Welcome to the hotel Wi-Fi</html>", "{\"ok\":false}", "", "{\"status\":\"ok\"}", "{\"x\":{\"ok\":true}}", "{\"not ok\":true}", okBody + " ".repeat(600))) {
            assertEquals(other.take(40), Probe.REFUSED, Rules.probeResult(200, true, null, other))
        }
        assertEquals(Probe.REFUSED, Rules.probeResult(200, true, null, null))
    }

    @Test
    fun `a device that answers 200 at the home address on another network is not taken for home`() {
        val device = Rules.probeResult(200, true, null, "<html>router</html>")
        // At a start: outside, when CineHarbor answers there; otherwise the app waits instead of showing that device.
        assertEquals(Start.REMOTE, Rules.startChoice(device, 200, hasRemote = true, waiting = false))
        assertEquals(Start.WAIT, Rules.startChoice(device, 302, hasRemote = true, waiting = false))
        // At a re-check: a page on the outside address is not moved onto that device; one on it leaves.
        assertEquals(Recheck.STAY, Rules.recheckChoice(device, onLan = false, remoteStatus = null))
        assertEquals(Recheck.TO_REMOTE, Rules.recheckChoice(device, onLan = true, remoteStatus = 200))
    }

    @Test
    fun `a home address whose answer stops after its status is slow, not restarting`() {
        // The status came, the body did not within the look's time: busy, as a slow status is.
        assertEquals(Probe.SLOW, Rules.probeResult(200, true, "SocketTimeoutException: timeout", null))
        assertEquals(Probe.REFUSED, Rules.probeResult(200, true, "SocketException: Connection reset", null))
    }

    @Test
    fun `a refused connection is read as refused from either of the words Android uses for it`() {
        // Not connected (connected = false), so only the words decide.
        assertEquals(Probe.REFUSED, Rules.probeResult(null, connected = false, error = "isConnected failed: ECONNREFUSED"))
        assertEquals(Probe.REFUSED, Rules.probeResult(null, connected = false, error = "ConnectException: Connection refused"))
    }

    @Test
    fun `a reset connection is read as refused from either of the words Android uses for it`() {
        assertEquals(Probe.REFUSED, Rules.probeResult(null, connected = false, error = "recvfrom failed: ECONNRESET"))
        assertEquals(Probe.REFUSED, Rules.probeResult(null, connected = false, error = "SocketException: Connection reset by peer"))
    }

    @Test
    fun `a refused or reset connection is read as refused whatever the case of its words`() {
        // Not connected, so only the words decide; a lower-case "econnreset" used to count the same, and must.
        assertEquals(Probe.REFUSED, Rules.probeResult(null, connected = false, error = "recvfrom failed: econnreset"))
        assertEquals(Probe.REFUSED, Rules.probeResult(null, connected = false, error = "connection refused"))
    }

    @Test
    fun `a slow answer is read from Java's words for it, without the exception's name`() {
        // The exception's name ("SocketTimeoutException") carries "timeout" in itself: here only the message decides.
        assertEquals(Probe.SLOW, Rules.probeResult(null, connected = true, error = "Read timed out"))
        assertEquals(Probe.SLOW, Rules.probeResult(200, connected = true, error = "Read timed out", body = null))
    }

    @Test
    fun `a slow answer is read from Android's word for it, without the exception's name`() {
        assertEquals(Probe.SLOW, Rules.probeResult(null, connected = true, error = "timeout"))
        assertEquals(Probe.SLOW, Rules.probeResult(200, connected = true, error = "timeout", body = null))
    }

    @Test
    fun `only a 200 counts as CineHarbor answering`() {
        // Another success status is not Core's health answer, at home or outside.
        assertEquals(Probe.REFUSED, Rules.probeResult(204, connected = true, error = null, body = okBody))
        assertEquals(Probe.REFUSED, Rules.probeResult(201, connected = true, error = null, body = okBody))
        assertEquals(Start.WAIT, Rules.startChoice(Probe.REFUSED, remoteStatus = 204, hasRemote = true, waiting = false))
        assertEquals(Start.LAN, Rules.startChoice(Probe.SLOW, remoteStatus = 204, hasRemote = true, waiting = false))
        assertEquals(Recheck.STAY, Rules.recheckChoice(Probe.REFUSED, onLan = true, remoteStatus = 204))
    }

    @Test
    fun `a plain start outside does not wait while Cloudflare says the Mac is down`() {
        // Only the waiting screen's retries keep waiting on Cloudflare's 530; a start opens the outside address,
        // whose own load error then shows the waiting screen.
        assertEquals(Start.REMOTE, Rules.startChoice(Probe.SILENT, remoteStatus = 530, hasRemote = true, waiting = false))
        assertEquals(Start.WAIT, Rules.startChoice(Probe.SILENT, remoteStatus = 530, hasRemote = true, waiting = true))
    }
}
