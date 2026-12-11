package app.cineharbor.android

import app.cineharbor.android.Rules.Auth
import app.cineharbor.android.Rules.Screen
import app.cineharbor.android.Rules.SignIn
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Outside home, a Cloudflare sign-in that ends while the page stays open. */
class SignInTest {
    private val signInPage = "https://team.cloudflareaccess.com/cdn-cgi/access/login/home.example.org?kid=abc&redirect_url=%2Fapi%2Fhealth"

    @Test
    fun `a redirect to the Cloudflare sign-in means signed out`() {
        assertEquals(Auth.SIGNED_OUT, Rules.authCheck(302, signInPage))
        assertEquals(Auth.SIGNED_OUT, Rules.authCheck(307, "HTTPS://Team.CloudflareAccess.com/cdn-cgi/access/login/home.example.org"))
        // A redirect address with characters java.net.URI refuses is still read.
        assertEquals(Auth.SIGNED_OUT, Rules.authCheck(302, "https://team.cloudflareaccess.com/cdn-cgi/access/login?meta=a|b c"))
    }

    @Test
    fun `a 401 from the outside address means signed out`() {
        assertEquals(Auth.SIGNED_OUT, Rules.authCheck(401, null))
    }

    @Test
    fun `a good answer means signed in`() {
        assertEquals(Auth.OK, Rules.authCheck(200, null))
    }

    @Test
    fun `an error page from Cloudflare while CineHarbor restarts says nothing about the sign-in`() {
        for (status in listOf(500, 502, 503, 504, 520, 522, 530)) assertEquals("status $status", Auth.UNKNOWN, Rules.authCheck(status, null))
    }

    @Test
    fun `a check that got no answer says nothing about the sign-in`() {
        assertEquals(Auth.UNKNOWN, Rules.authCheck(null, null))
    }

    @Test
    fun `a redirect anywhere else says nothing about the sign-in`() {
        assertEquals(Auth.UNKNOWN, Rules.authCheck(302, "https://home.example.org/"))
        assertEquals(Auth.UNKNOWN, Rules.authCheck(302, "/login"))
        assertEquals(Auth.UNKNOWN, Rules.authCheck(302, null))
        // A host that only ends with the same letters is not Cloudflare's.
        assertEquals(Auth.UNKNOWN, Rules.authCheck(302, "https://evilcloudflareaccess.com/x"))
        // A 403 is not read as signed out (what Cloudflare sends then is not known); the phone log shows it.
        assertEquals(Auth.UNKNOWN, Rules.authCheck(403, null))
    }

    @Test
    fun `a signed-out check opens the sign-in only from the page`() {
        val now = 10_000_000L
        assertEquals(SignIn.BROWSER, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.WEB, onRemote = true, pageOnBase = true, loginHere = false, now = now, loginAt = 0L))
        for (screen in listOf(Screen.BLANK, Screen.MESSAGE, Screen.SETUP, Screen.OFFLINE, Screen.WAITING)) {
            assertEquals("screen $screen", SignIn.NOTHING, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, screen, onRemote = true, pageOnBase = true, loginHere = false, now = now, loginAt = 0L))
        }
        // A good answer, or one that says nothing, opens nothing.
        assertEquals(SignIn.NOTHING, Rules.openSignIn(inFront = true, auth = Auth.OK, Screen.WEB, onRemote = true, pageOnBase = true, loginHere = false, now = now, loginAt = 0L))
        assertEquals(SignIn.NOTHING, Rules.openSignIn(inFront = true, auth = Auth.UNKNOWN, Screen.WEB, onRemote = true, pageOnBase = true, loginHere = false, now = now, loginAt = 0L))
    }

    @Test
    fun `a signed-out check does not open the browser again while the sign-in screen is up`() {
        assertEquals(SignIn.NOTHING, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.SIGNIN, onRemote = true, pageOnBase = true, loginHere = false, now = 10_000_000L, loginAt = 0L))
    }

    @Test
    fun `a signed-out check within a minute of a sign-in coming back is ignored`() {
        val loginAt = 10_000_000L
        assertEquals(SignIn.NOTHING, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.WEB, onRemote = true, pageOnBase = true, loginHere = false, now = loginAt + 59_000, loginAt = loginAt))
        assertEquals(SignIn.BROWSER, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.WEB, onRemote = true, pageOnBase = true, loginHere = false, now = loginAt + 61_000, loginAt = loginAt))
    }

    @Test
    fun `a signed-out check that comes back after the page moved home is ignored`() {
        assertEquals(SignIn.NOTHING, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.WEB, onRemote = false, pageOnBase = true, loginHere = false, now = 10_000_000L, loginAt = 0L))
    }

    @Test
    fun `after the owner chose to sign in here a signed-out check shows the sign-in inside the app`() {
        assertEquals(SignIn.IN_APP, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.WEB, onRemote = true, pageOnBase = true, loginHere = true, now = 10_000_000L, loginAt = 0L))
    }

    @Test
    fun `coming back with the code while signing in inside the app does not reload the sign-in page`() {
        // "Sign in here": the WebView shows Cloudflare's own sign-in (the screen is the page, the address in use
        // is the outside one, no sign-in has come back yet). The owner left for his mail to read the code and
        // came back: the check is still signed out, and the form he is filling in must not be loaded again.
        val now = 10_000_000L
        assertEquals(SignIn.NOTHING, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.WEB, onRemote = true, pageOnBase = false, loginHere = true, now = now, loginAt = 0L))
        // Without "Sign in here", a Cloudflare page inside the app (its checks) is not left for the browser either.
        assertEquals(SignIn.NOTHING, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.WEB, onRemote = true, pageOnBase = false, loginHere = false, now = now, loginAt = 0L))
        // CineHarbor's own page, whose sign-in ended, still brings the sign-in up inside the app.
        assertEquals(SignIn.IN_APP, Rules.openSignIn(inFront = true, auth = Auth.SIGNED_OUT, Screen.WEB, onRemote = true, pageOnBase = true, loginHere = true, now = now, loginAt = 0L))
    }

    @Test
    fun `only a page on the address in use counts as CineHarbor's page`() {
        val remote = "https://home.example.org"
        assertTrue(Rules.pageOnBase("https://home.example.org/tv/12?x=1", remote))
        assertTrue(Rules.pageOnBase("https://HOME.example.org/", remote))
        assertFalse(Rules.pageOnBase("https://team.cloudflareaccess.com/cdn-cgi/access/login/home.example.org", remote))
        assertFalse(Rules.pageOnBase("https://challenges.cloudflare.com/x", remote))
        assertFalse(Rules.pageOnBase("about:blank", remote))
        // No page yet (a load that has only just begun): nothing is reloaded; the next check asks again.
        assertFalse(Rules.pageOnBase(null, remote))
        assertFalse(Rules.pageOnBase("http://192.168.1.20:3000/", remote))
    }

    @Test
    fun `a host that only ends with the address in use is not the address in use`() {
        // A look-alike name would get CineHarbor's page reloaded under the owner's fingers, as if it were his own.
        val remote = "https://home.example.org"
        assertFalse(Rules.pageOnBase("https://xhome.example.org/tv/12", remote))
        assertFalse(Rules.pageOnBase("https://myhome.example.org/", remote))
        // And with no address in use there is no page on it.
        assertFalse(Rules.pageOnBase("https://home.example.org/tv/12", null))
    }

    @Test
    fun `a signed-out check while the app is in the background waits for the app to come back`() {
        // The browser cannot be brought up from the background; the check runs again when the app is resumed.
        assertEquals(SignIn.NOTHING, Rules.openSignIn(inFront = false, auth = Auth.SIGNED_OUT, screen = Screen.WEB, onRemote = true, pageOnBase = true, loginHere = false, now = 10_000_000L, loginAt = 0L))
    }

    @Test
    fun `a look asked by the page moves it outside when home does not answer at all`() {
        // A network change the watch dropped (another check was running) leaves the page on home outside; its
        // requests fail, and its own call moves it like any other look: the same rule, with nothing of its own.
        val silent = Rules.probeResult(null, false, "SocketTimeoutException: failed to connect to /192.168.1.20 (port 3000) after 1500ms")
        assertEquals(Rules.Recheck.TO_REMOTE, Rules.recheckChoice(silent, onLan = true, remoteStatus = null))
        // CineHarbor restarting at home refuses: the page's call leaves it where it is, as every look does.
        val refused = Rules.probeResult(null, false, "ConnectException: ECONNREFUSED (Connection refused)")
        assertEquals(Rules.Recheck.STAY, Rules.recheckChoice(refused, onLan = true, remoteStatus = 502))
    }

    @Test
    fun `a browser sign-in asked for while the app is in the background opens at the next return`() {
        // A move behind the app's back reaches Cloudflare's sign-in: the browser must not jump in front of what
        // the owner is using (Android 7 to 9), nor be refused for good (10 and newer).
        assertEquals(Rules.BrowserSignIn.AT_RETURN, Rules.browserSignIn(inFront = false))
        assertEquals(Rules.BrowserSignIn.OPEN, Rules.browserSignIn(inFront = true))
        // At the return: opened only when it was asked for and the sign-in screen is still up.
        assertTrue(Rules.browserAtReturn(asked = true, screen = Screen.SIGNIN))
        assertFalse(Rules.browserAtReturn(asked = false, screen = Screen.SIGNIN))
        // Meanwhile the page came back (a move home, a sign-in that came back): no browser.
        for (s in Screen.values().filter { it != Screen.SIGNIN }) assertFalse("screen $s", Rules.browserAtReturn(asked = true, screen = s))
    }

    @Test
    fun `the page's asks to look again, every thirty seconds by its own clock, all run a check, and closer ones do not`() {
        assertTrue(Rules.pageRecheckDue(last = 0L, now = 5_000L))
        // The page paces itself (30 s); the app's limit sits below that, so an ask a moment early on its clock still runs.
        assertTrue(Rules.pageRecheckDue(last = 100_000L, now = 129_990L))
        assertTrue(Rules.pageRecheckDue(last = 100_000L, now = 125_000L))
        // A page that asks far more often than it should still runs one check at most every 25 s.
        assertFalse(Rules.pageRecheckDue(last = 100_000L, now = 124_999L))
        assertFalse(Rules.pageRecheckDue(last = 100_000L, now = 105_000L))
    }

    // ---------- a sign-in link only when a sign-in was asked for (C3) ----------

    private val asked = 5_000_000L
    private val minute = 60_000L

    @Test
    fun `a sign-in link that no sign-in asked for is ignored`() {
        // Any page or chat can send cineharbor://auth: it would replace the owner's good sign-in.
        assertFalse(Rules.authLinkAccepted(askedAt = 0L, now = asked))
    }

    @Test
    fun `a sign-in link that no sign-in asked for is ignored also on a phone that started minutes ago`() {
        // "Never asked" is 0 on the same clock: within fifteen minutes of the phone's start, the window alone would
        // take the link.
        assertFalse(Rules.authLinkAccepted(askedAt = Rules.SIGN_IN_NOT_ASKED, now = 5 * minute))
        assertFalse(Rules.authLinkAccepted(askedAt = Rules.SIGN_IN_NOT_ASKED, now = 0L))
    }

    @Test
    fun `a sign-in that takes ten minutes in the browser is taken`() {
        // The browser was opened for the sign-in (the time is kept in the saved settings, so the app may have
        // been ended meanwhile), and the owner waited for the code in his mail.
        assertTrue(Rules.authLinkAccepted(askedAt = asked, now = asked + 10 * minute))
        assertTrue(Rules.authLinkAccepted(askedAt = asked, now = asked + 15 * minute))
    }

    @Test
    fun `a sign-in link more than fifteen minutes after the browser opened is ignored`() {
        assertFalse(Rules.authLinkAccepted(askedAt = asked, now = asked + 15 * minute + 1))
        assertFalse(Rules.authLinkAccepted(askedAt = asked, now = asked + 24 * 60 * minute))
    }

    @Test
    fun `a sign-in link with a time that lies ahead of the clock is ignored`() {
        // The clock counts from the phone's start: a mark left from before a restart lies ahead of it while the new
        // clock is shorter. (Once the new clock reaches it, such a mark counts again for fifteen minutes: the rule
        // cannot tell, and section 15 says so.)
        assertFalse(Rules.authLinkAccepted(askedAt = asked, now = 3 * minute))
    }

    @Test
    fun `a sign-in link is taken once`() {
        assertTrue(Rules.authLinkAccepted(askedAt = asked, now = asked + minute))
        // Taking it clears the mark: a second link, even a minute later, finds none.
        assertFalse(Rules.authLinkAccepted(askedAt = Rules.SIGN_IN_NOT_ASKED, now = asked + 2 * minute))
    }

    @Test
    fun `a signed-out check exactly a minute after a sign-in came back is still ignored`() {
        val loginAt = 10_000_000L
        val at = { now: Long -> Rules.openSignIn(true, Auth.SIGNED_OUT, Screen.WEB, onRemote = true, pageOnBase = true, loginHere = false, now = now, loginAt = loginAt) }
        assertEquals(SignIn.NOTHING, at(loginAt + Rules.LOGIN_GRACE_MS))
        assertEquals(SignIn.BROWSER, at(loginAt + Rules.LOGIN_GRACE_MS + 1))
    }

    @Test
    fun `a sign-in site whose name only contains Cloudflare's is not Cloudflare's`() {
        assertEquals(Auth.UNKNOWN, Rules.authCheck(302, "https://team.cloudflareaccess.com.example.net/cdn-cgi/access/login"))
        assertEquals(Auth.UNKNOWN, Rules.authCheck(302, "https://cloudflareaccess.com.example.net/"))
        assertEquals(Auth.SIGNED_OUT, Rules.authCheck(302, "https://team.cloudflareaccess.com/cdn-cgi/access/login"))
    }

    @Test
    fun `only a redirect to the sign-in means signed out, not another answer that names it`() {
        // An error page that happens to carry a Location to the sign-in is still an error page: it says nothing.
        assertEquals(Auth.UNKNOWN, Rules.authCheck(503, signInPage))
        assertEquals(Auth.UNKNOWN, Rules.authCheck(403, signInPage))
        assertEquals(Auth.SIGNED_OUT, Rules.authCheck(302, signInPage))
        assertEquals(Auth.SIGNED_OUT, Rules.authCheck(307, signInPage))
    }
}
