package app.cineharbor.android

import app.cineharbor.android.Rules.RendererGone
import app.cineharbor.android.Rules.Screen
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The WebView's and the activity's life: renderer crashes, replaced pages, recreation. */
class WebLifeTest {
    private val lan = "http://192.168.1.20:8080"
    private val remote = "https://home.example.org"
    private val now = 1_000_000_000L
    private val minute = 60_000L

    @Test
    fun `a crash of an old page's renderer only throws that page away`() {
        assertEquals(RendererGone.DROP_OLD, Rules.rendererGone(isCurrent = false, screen = Screen.WEB, visible = true, didCrash = true, earlierCrashes = emptyList(), now = now))
        assertEquals(RendererGone.DROP_OLD, Rules.rendererGone(false, Screen.WEB, true, true, listOf(now - minute, now - 2 * minute), now))
    }

    @Test
    fun `a crash of the shown page's renderer reloads the same page`() {
        assertEquals(RendererGone.RELOAD, Rules.rendererGone(isCurrent = true, screen = Screen.WEB, visible = true, didCrash = true, earlierCrashes = emptyList(), now = now))
        // The same page: the path of the crashed WebView, on the address in use.
        assertEquals("/tv/42?season=2", Rules.pathOf("$remote/tv/42?season=2", remote))
    }

    @Test
    fun `a crash of the page hidden behind a native screen keeps that screen`() {
        for (screen in listOf(Screen.SIGNIN, Screen.OFFLINE, Screen.MESSAGE, Screen.SETUP)) {
            assertEquals(RendererGone.DROP_OLD, Rules.rendererGone(isCurrent = true, screen = screen, visible = true, didCrash = true, earlierCrashes = emptyList(), now = now))
        }
    }

    @Test
    fun `three crashes in five minutes stop reloading and show the not-answering screen`() {
        assertEquals(RendererGone.RELOAD, Rules.rendererGone(true, Screen.WEB, true, true, listOf(now - minute), now))
        assertEquals(RendererGone.SHOW_OFFLINE, Rules.rendererGone(true, Screen.WEB, true, true, listOf(now - 4 * minute, now - minute), now))
    }

    @Test
    fun `crashes more than five minutes apart keep reloading`() {
        val old = listOf(now - 9 * minute, now - 5 * minute)
        assertEquals(RendererGone.RELOAD, Rules.rendererGone(true, Screen.WEB, true, true, old, now))
        assertEquals(emptyList<Long>(), Rules.recentCrashes(old, now))
        assertEquals(listOf(now - minute), Rules.recentCrashes(old + (now - minute), now))
    }

    @Test
    fun `a page process lost while the app is away is opened again when the app comes back, not in the background`() {
        // Ended by Android to free memory, or crashed: either way nothing is loaded while the app is out of sight.
        assertEquals(RendererGone.RELOAD_AT_RETURN, Rules.rendererGone(true, Screen.WEB, visible = false, didCrash = false, earlierCrashes = emptyList(), now = now))
        assertEquals(RendererGone.RELOAD_AT_RETURN, Rules.rendererGone(true, Screen.WEB, visible = false, didCrash = true, earlierCrashes = emptyList(), now = now))
        // Away, it never ends on the not-answering screen: the page is opened again at the return, in front.
        assertEquals(RendererGone.RELOAD_AT_RETURN, Rules.rendererGone(true, Screen.WEB, visible = false, didCrash = true, earlierCrashes = listOf(now - 2 * minute, now - minute), now = now))
        // At the return: the same path.
        assertEquals("/tv/42?season=2", Rules.reopenAtReturn(Screen.WEB, hasPage = false, path = "/tv/42?season=2"))
    }

    @Test
    fun `page processes ended by Android to free memory do not count toward the three-in-five-minutes stop`() {
        val two = listOf(now - 2 * minute, now - minute)
        assertEquals(RendererGone.RELOAD, Rules.rendererGone(true, Screen.WEB, visible = true, didCrash = false, earlierCrashes = two, now = now))
        assertFalse(Rules.countsAsCrash(RendererGone.RELOAD, didCrash = false))
        assertFalse(Rules.countsAsCrash(RendererGone.RELOAD_AT_RETURN, didCrash = false))
        // A real crash counts, also one while the app is away.
        assertTrue(Rules.countsAsCrash(RendererGone.RELOAD, didCrash = true))
        assertTrue(Rules.countsAsCrash(RendererGone.RELOAD_AT_RETURN, didCrash = true))
        assertTrue(Rules.countsAsCrash(RendererGone.SHOW_OFFLINE, didCrash = true))
        // A WebView already replaced or hidden is not the shown page: it does not count.
        assertFalse(Rules.countsAsCrash(RendererGone.DROP_OLD, didCrash = true))
    }

    @Test
    fun `a page thrown away while the app was away is kept across a recreation`() {
        val saved = Rules.pageToSave(Screen.WEB, pageUrl = null, base = remote, reopenPath = "/tv/42?season=2")
        assertEquals("$remote/tv/42?season=2", saved)
        assertEquals("/tv/42?season=2", Rules.restorePage(remote, saved, lan, remote))
        assertEquals("$lan/", Rules.pageToSave(Screen.WEB, pageUrl = null, base = "$lan/", reopenPath = "/"))
        // A page that is there is saved as it is; behind a native screen nothing is.
        assertEquals("$lan/movies", Rules.pageToSave(Screen.WEB, "$lan/movies", lan, null))
        assertNull(Rules.pageToSave(Screen.OFFLINE, "$lan/movies", lan, "/tv/42"))
        assertNull(Rules.pageToSave(Screen.WEB, null, lan, null))
    }

    @Test
    fun `the page shown is kept across a recreation rather than a path thrown away before it`() {
        // Both cannot be there today (every new page clears the path kept for the return), but if both ever are,
        // the page the owner sees is the one he expects back.
        assertEquals("$lan/movies/7", Rules.pageToSave(Screen.WEB, pageUrl = "$lan/movies/7", base = lan, reopenPath = "/tv/42"))
    }

    @Test
    fun `a page thrown away while the app was away is not opened at the return once something else took its place`() {
        // A start chose meanwhile (a share, a setup link): its own screen, or a new page, is up.
        assertNull(Rules.reopenAtReturn(Screen.MESSAGE, hasPage = false, path = "/tv/42"))
        assertNull(Rules.reopenAtReturn(Screen.WEB, hasPage = true, path = "/tv/42"))
        assertNull(Rules.reopenAtReturn(Screen.WEB, hasPage = false, path = null))
    }

    @Test
    fun `a call from a page that was replaced is refused`() {
        assertFalse(Rules.bridgeAllowed(fromShownPage = false, pageIsOurs = true))
        assertTrue(Rules.bridgeAllowed(fromShownPage = true, pageIsOurs = true))
        assertFalse(Rules.bridgeAllowed(fromShownPage = true, pageIsOurs = false))
    }

    @Test
    fun `a saved page is opened again after the activity is recreated`() {
        assertEquals("/tv/42?season=2", Rules.restorePage(lan, "$lan/tv/42?season=2", lan, remote))
        assertEquals("/movies", Rules.restorePage(remote, "$remote/movies", lan, remote))
        assertEquals("/", Rules.restorePage(remote, "$remote/", null, remote))
    }

    @Test
    fun `a saved page on an address that is no longer saved is not opened again`() {
        assertNull(Rules.restorePage("http://192.168.1.30:8080", "http://192.168.1.30:8080/tv/42", lan, remote))
        assertNull(Rules.restorePage(remote, "$remote/tv/42", lan, null))
    }

    @Test
    fun `a saved page that is not on its address starts the app as usual`() {
        assertNull(Rules.restorePage(remote, "https://team.cloudflareaccess.com/cdn-cgi/access/login", lan, remote))
        assertNull(Rules.restorePage(lan, "http://192.168.1.20:9090/tv/42", lan, remote))
        assertNull(Rules.restorePage(lan, "about:blank", lan, remote))
        assertNull(Rules.restorePage(lan, null, lan, remote))
        assertNull(Rules.restorePage(null, "$lan/tv/42", lan, remote))
    }

    @Test
    fun `only a page on a saved address, with its scheme, host and port, gets the bridge`() {
        // CineHarbor's own pages, at home and outside.
        assertTrue(Rules.onSavedAddress("$lan/tv/42", lan, remote))
        assertTrue(Rules.onSavedAddress("$remote/movies?q=x", lan, remote))
        assertTrue(Rules.onSavedAddress("https://HOME.example.org:443/", lan, remote))
        assertTrue(Rules.onSavedAddress("$lan/", "$lan/", null))
        assertTrue(Rules.onSavedAddress("$remote/", null, remote))
        // Another port of the Mac, another scheme on the same host, Cloudflare's own pages: inside the app, no bridge.
        assertFalse(Rules.onSavedAddress("http://192.168.1.20:9090/", lan, remote))
        assertFalse(Rules.onSavedAddress("http://192.168.1.20/", lan, remote))
        assertFalse(Rules.onSavedAddress("http://home.example.org/", lan, remote))
        assertFalse(Rules.onSavedAddress("https://team.cloudflareaccess.com/cdn-cgi/access/login", lan, remote))
        assertFalse(Rules.onSavedAddress("https://dash.cloudflare.com/", lan, remote))
        assertFalse(Rules.onSavedAddress("https://home.example.org.evil.example/", lan, remote))
        assertFalse(Rules.onSavedAddress("about:blank", lan, remote))
        assertFalse(Rules.onSavedAddress(null, lan, remote))
        assertFalse(Rules.onSavedAddress("$lan/", null, ""))
    }

    @Test
    fun `a saved http page is not reopened on the https address of the same host`() {
        // The same host and port by another scheme is another address: the page is not opened again on it.
        val https = "https://home.example.org:8443"
        assertNull(Rules.restorePage(https, "http://home.example.org:8443/tv/42", lan, https))
        assertEquals("/tv/42", Rules.restorePage(https, "https://home.example.org:8443/tv/42", lan, https))
    }

    @Test
    fun `a crash of the page hidden behind the waiting screen keeps the waiting screen`() {
        // The waiting screen tries again by itself; a page loaded behind it would take its place.
        assertEquals(RendererGone.DROP_OLD, Rules.rendererGone(isCurrent = true, screen = Screen.WAITING, visible = true, didCrash = true, earlierCrashes = emptyList(), now = now))
    }
}
