package app.cineharbor.android

import org.junit.Assert.assertEquals
import org.junit.Test

/** Which page a move to the other address (or a fresh WebView) opens. */
class PathTest {
    private val lan = "http://192.168.1.20:8080"

    @Test
    fun `a move keeps the page's path and query`() {
        assertEquals("/tv/42?season=2", Rules.pathOf("$lan/tv/42?season=2", lan))
        assertEquals("/movies?q=the%20film", Rules.pathOf("$lan/movies?q=the%20film", lan))
    }

    @Test
    fun `a page with no path moves to the start page`() {
        assertEquals("/", Rules.pathOf(lan, lan))
    }

    @Test
    fun `a page on another host moves to the start page`() {
        assertEquals("/", Rules.pathOf("https://team.cloudflareaccess.com/cdn-cgi/access/login?x=1", lan))
        assertEquals("/", Rules.pathOf("about:blank", lan))
    }

    @Test
    fun `a page address that cannot be read moves to the start page`() {
        assertEquals("/", Rules.pathOf(null, lan))
        assertEquals("/", Rules.pathOf("", lan))
        assertEquals("/", Rules.pathOf("http://192.168.1.20:8080/a b|c", lan))
        assertEquals("/", Rules.pathOf("$lan/tv/42", null))
    }
}
