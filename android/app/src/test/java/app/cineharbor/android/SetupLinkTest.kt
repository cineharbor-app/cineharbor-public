package app.cineharbor.android

import app.cineharbor.android.Rules.PageServers
import app.cineharbor.android.Rules.SetupChange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A cineharbor://setup link: it may only offer new home addresses; the owner says yes before anything changes. */
class SetupLinkTest {
    private val lan = "http://192.168.1.20:8080"
    private val remote = "https://home.example.org"

    @Test
    fun `a setup link with the addresses already saved asks nothing`() {
        assertNull(Rules.setupChange(lan, remote, lan, remote))
        // A link with only one of them, the same as saved.
        assertNull(Rules.setupChange(lan, remote, null, remote))
        // A link with no address at all.
        assertNull(Rules.setupChange(lan, remote, null, null))
    }

    @Test
    fun `a setup link with a new outside address asks and shows only that address`() {
        val change = Rules.setupChange(lan, remote, lan, "https://other.example.org")
        assertEquals(SetupChange.Ask(lan = null, remote = "https://other.example.org", firstTime = false), change)
        val q = Rules.setupQuestion(change as SetupChange.Ask)
        assertTrue(q.message.contains("https://other.example.org"))
        assertFalse(q.message.contains(lan))
        assertEquals(1, q.message.lines().size)
    }

    @Test
    fun `a setup link with an empty value keeps the saved value`() {
        assertNull(Rules.setupChange(lan, remote, "", remote))
        assertNull(Rules.setupChange(lan, remote, "  ", ""))
        assertEquals(SetupChange.Ask(lan = "http://192.168.1.30:8080", remote = null, firstTime = false), Rules.setupChange(lan, remote, "http://192.168.1.30:8080", ""))
    }

    @Test
    fun `a setup link with an address that is not http or https is refused`() {
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, null, "javascript:alert(1)"))
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, "ftp://192.168.1.20", null))
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, null, "home.example.org"))
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, null, "file:///sdcard/x.html"))
        // One bad address refuses the whole link, also the good one in it.
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, "http://192.168.1.30:8080", "intent://x"))
    }

    @Test
    fun `a setup link with a path or a user name in the address is refused`() {
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, null, "https://other.example.org/page"))
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, null, "https://someone@other.example.org"))
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, null, "https://other.example.org?x=1"))
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, null, "https://other.example.org#top"))
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, "http://192.168.1.20:99999", null))
        assertEquals(SetupChange.Refused, Rules.setupChange(lan, remote, "http://", null))
    }

    @Test
    fun `a trailing slash does not count as a different address`() {
        assertNull(Rules.setupChange(lan, remote, "$lan/", "$remote/"))
        // Nor does the letter case of the scheme or the host.
        assertNull(Rules.setupChange(lan, remote, null, "HTTPS://Home.Example.org"))
        // A saved address from before, kept with its slash, is the same one too.
        assertNull(Rules.setupChange("$lan/", remote, lan, null))
    }

    @Test
    fun `a setup link on a phone with nothing saved asks to set the address, not to change it`() {
        val first = Rules.setupChange(null, null, lan, remote) as SetupChange.Ask
        assertEquals(SetupChange.Ask(lan = lan, remote = remote, firstTime = true), first)
        val q = Rules.setupQuestion(first)
        // The lead's words, with a left-to-right mark after the English half (it takes no place on the screen).
        assertEquals("להגדיר את כתובת הבית? · Set the home address?\u200E", q.title)
        assertEquals("הגדר · Set", q.yes)
        assertEquals(2, q.message.lines().size)

        val later = Rules.setupQuestion(Rules.setupChange(lan, null, null, remote) as SetupChange.Ask)
        assertEquals("לשנות את כתובת הבית? · Change the home address?\u200E", later.title)
        assertEquals("שנה · Change", later.yes)
    }

    @Test
    fun `the addresses in the question are kept apart from the Hebrew around them`() {
        val q = Rules.setupQuestion(SetupChange.Ask(lan = lan, remote = remote, firstTime = false))
        // Each Hebrew line begins with a Hebrew word; each address sits in a left-to-right isolate, and each English
        // label ends with a left-to-right mark.
        assertEquals(listOf("כתובת בבית · At home:\u200E ⁦$lan⁩", "כתובת מבחוץ · Outside:\u200E ⁦$remote⁩"), q.message.lines())
    }

    // ---------- the page telling the app the home's addresses (setServers, C2) ----------

    private val none = emptySet<SetupChange.Ask>()

    @Test
    fun `the page telling the addresses already saved changes nothing and asks nothing`() {
        assertEquals(PageServers.Same, Rules.pageServers(lan, remote, lan, remote, none, null))
        // Core without a tunnel says no outside address: the saved one stays.
        assertEquals(PageServers.Same, Rules.pageServers(lan, remote, lan, null, none, null))
        assertEquals(PageServers.Same, Rules.pageServers(lan, null, "$lan/", "", none, null))
    }

    @Test
    fun `the page teaching the app the outside address asks the owner first`() {
        assertEquals(PageServers.Ask(SetupChange.Ask(lan = null, remote = remote, firstTime = false)), Rules.pageServers(lan, null, lan, remote, none, null))
    }

    @Test
    fun `a new address from the page is asked about, never saved without a yes`() {
        // The Mac got a new address at home; the page, open outside, says so.
        assertEquals(PageServers.Ask(SetupChange.Ask(lan = "http://192.168.1.21:8080", remote = null, firstTime = false)), Rules.pageServers(lan, remote, "http://192.168.1.21:8080", remote, none, null))
        // A page that would plant another outside address gets the same question.
        assertEquals(PageServers.Ask(SetupChange.Ask(lan = null, remote = "https://other.example.org", firstTime = false)), Rules.pageServers(lan, remote, lan, "https://other.example.org", none, null))
    }

    @Test
    fun `an address from the page that is not a plain address is not used`() {
        assertEquals(PageServers.NotAddress, Rules.pageServers(lan, remote, "javascript:alert(1)", remote, none, null))
        assertEquals(PageServers.NotAddress, Rules.pageServers(lan, remote, lan, "https://other.example.org/path", none, null))
    }

    @Test
    fun `addresses the owner cancelled are not asked again until the app starts again`() {
        val cancelled = setOf(SetupChange.Ask(lan = null, remote = "https://other.example.org", firstTime = false))
        assertEquals(PageServers.CancelledBefore, Rules.pageServers(lan, remote, lan, "https://other.example.org", cancelled, null))
        // Other addresses are asked.
        assertEquals(PageServers.Ask(SetupChange.Ask(lan = null, remote = "https://third.example.org", firstTime = false)), Rules.pageServers(lan, remote, lan, "https://third.example.org", cancelled, null))
    }

    @Test
    fun `a question already up for the same addresses is not asked twice`() {
        val up = SetupChange.Ask(lan = null, remote = "https://other.example.org", firstTime = false)
        assertEquals(PageServers.AskingAlready, Rules.pageServers(lan, remote, lan, "https://other.example.org", none, up))
    }

    // ---------- an address has a length (C4) ----------

    @Test
    fun `a setup link with an address longer than a host can be is refused`() {
        // A wall of characters pushed the other address out of the question, and filled the saved state.
        assertEquals(SetupChange.Refused, Rules.setupChange(null, null, "http://" + "a".repeat(100_000) + ".example.org", remote))
        // A host of 255 characters, each label within 63, the whole value within 300: still longer than a host can be.
        assertNull(Rules.address("https://" + List(4) { "a".repeat(63) }.joinToString(".")))
        // The whole value, over 300 characters.
        assertNull(Rules.address("https://home.example.org" + " ".repeat(300)))
    }

    @Test
    fun `a setup link with a host label longer than 63 characters is refused`() {
        assertNull(Rules.address("https://" + "b".repeat(64) + ".example.org"))
        assertEquals("https://" + "b".repeat(63) + ".example.org", Rules.address("https://" + "b".repeat(63) + ".example.org"))
    }

    @Test
    fun `a long real address is still taken`() {
        // Four labels of up to 63 characters, 249 in all, and a port: a host can be that long.
        val host = listOf("a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(57)).joinToString(".")
        assertEquals(249, host.length)
        assertEquals("https://$host:8443", Rules.address("https://$host:8443/"))
        assertEquals("http://192.168.1.20:8080", Rules.address("  http://192.168.1.20:8080/  "))
    }

    // ---------- the question reads right in both languages (C5) ----------

    /** The text in the order it is drawn, left to right (the Unicode bidi algorithm, as Android lays out a line). */
    private fun drawn(s: String): String {
        val b = java.text.Bidi(s, java.text.Bidi.DIRECTION_DEFAULT_LEFT_TO_RIGHT)
        val levels = ByteArray(s.length) { b.getLevelAt(it).toByte() }
        val order: Array<Any> = Array(s.length) { it }
        java.text.Bidi.reorderVisually(levels, 0, order, 0, s.length)
        // Without the invisible marks, which take no place on the screen.
        return order.map { s[it as Int] }.filter { it.code !in 0x2066..0x2069 && it != '\u200E' && it != '\u200F' }.joinToString("")
    }

    @Test
    fun `the English half of the setup question is drawn with its question mark at its end`() {
        val change = drawn(Rules.setupQuestion(SetupChange.Ask(lan = null, remote = "https://other.example.org", firstTime = false)).title)
        assertTrue(change, change.contains("Change the home address?"))
        val set = drawn(Rules.setupQuestion(SetupChange.Ask(lan = lan, remote = remote, firstTime = true)).title)
        assertTrue(set, set.contains("Set the home address?"))
    }

    @Test
    fun `the English label of an address line is drawn with its colon after it`() {
        val lines = Rules.setupQuestion(SetupChange.Ask(lan = lan, remote = remote, firstTime = false)).message.lines().map { drawn(it) }
        assertTrue(lines[0], lines[0].contains("At home:"))
        assertTrue(lines[1], lines[1].contains("Outside:"))
        // The address itself stays whole and in its own order.
        assertTrue(lines[0], lines[0].contains(lan))
        assertTrue(lines[1], lines[1].contains(remote))
    }

    @Test
    fun `a phone with only the outside address saved is asked to change, not to set`() {
        val ask = Rules.setupChange(null, remote, lan, null) as SetupChange.Ask
        assertFalse(ask.firstTime)
        assertEquals("שנה · Change", Rules.setupQuestion(ask).yes)
    }

    @Test
    fun `spaces around a setup link's value are not part of the address`() {
        // A link copied from a chat can carry a space or a line break at either end.
        assertEquals(SetupChange.Ask(lan, null, firstTime = true), Rules.setupChange(null, null, " $lan ", null))
        assertEquals(SetupChange.Ask(null, remote, firstTime = true), Rules.setupChange(null, null, null, "\n$remote\t"))
    }
}
