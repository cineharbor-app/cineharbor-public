package app.cineharbor.android

import app.cineharbor.android.Rules.FormEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The address form (the first start without a setup link, and "Change address"): it saves what a setup link
 * would. It saved exactly what was typed, so an outside address typed with http:// never matched the page
 * Cloudflare redirects to (https://), and the owner's own page got no bridge: no Update button, no TV card.
 * Its one box takes the outside address or the Mac's own: what is typed decides.
 */
class AddressFormTest {
    private fun outside(a: String) = FormEntry.Ok(a, home = false)
    private fun home(a: String) = FormEntry.Ok(a, home = true)

    @Test
    fun `an outside address typed without a scheme is saved as https`() {
        assertEquals(outside("https://home.example.org"), Rules.formAddress("home.example.org"))
        assertEquals(outside("https://home.example.org"), Rules.formAddress("  Home.Example.org/ \n"))
        assertEquals(outside("https://home.example.org:8443"), Rules.formAddress("home.example.org:8443"))
        // A name that only begins with the letters "http" has no scheme either: it used to be saved as typed.
        assertEquals(outside("https://httpbin.example.org"), Rules.formAddress("httpbin.example.org"))
    }

    @Test
    fun `an outside address typed with http is saved as https`() {
        assertEquals(outside("https://home.example.org"), Rules.formAddress("http://home.example.org"))
        assertEquals(outside("https://home.example.org"), Rules.formAddress("HTTP://home.example.org/"))
        assertEquals(outside("https://home.example.org"), Rules.formAddress("https://home.example.org"))
    }

    @Test
    fun `an outside address typed with http and a port of its own is kept as typed`() {
        // A port speaks one protocol: a public name with plain http on a port a router forwards (no Cloudflare) cannot
        // open over https, and nothing there redirects it. The released form saved it as typed; so does this one.
        assertEquals(outside("http://home.example.org:8480"), Rules.formAddress("http://home.example.org:8480"))
        assertEquals(outside("http://home.example.org:8443"), Rules.formAddress("HTTP://Home.Example.org:8443/"))
        assertEquals(outside("http://203.0.113.5:8480"), Rules.formAddress("http://203.0.113.5:8480"))
    }

    @Test
    fun `an outside address typed or saved with http and port 443 is https without that port`() {
        // Port 443 speaks https: kept as plain http on it, every look got an error for plain http on the https port.
        // So it is like port 80: https, the port dropped, in the form and at the start's write-back.
        for (value in listOf("http://home.example.org:443", "HTTP://Home.Example.org:443/")) {
            assertEquals(value, outside("https://home.example.org"), Rules.formAddress(value))
            assertEquals(value, "https://home.example.org", Rules.savedRemoteFixed(value))
        }
        assertEquals(outside("https://203.0.113.5"), Rules.formAddress("http://203.0.113.5:443"))
        // Written back once: the https value needs nothing more.
        assertEquals(null, Rules.savedRemoteFixed("https://home.example.org"))
    }

    @Test
    fun `each kind of outside address, typed in the form or saved before, gets the one form the app keeps`() {
        // (typed or saved, what the form saves, what the start writes back: null leaves it as it is)
        val kinds = listOf(
            // No scheme typed: https, with or without a port (only a typed value can lack one).
            Triple("home.example.org", "https://home.example.org", null),
            Triple("home.example.org:8480", "https://home.example.org:8480", null),
            // http:// with no port, or with port 80: https without the port.
            Triple("http://home.example.org", "https://home.example.org", "https://home.example.org"),
            Triple("http://home.example.org:80", "https://home.example.org", "https://home.example.org"),
            // http:// with port 443, which speaks https: the same.
            Triple("http://home.example.org:443", "https://home.example.org", "https://home.example.org"),
            // http:// with a port of its own: as it is.
            Triple("http://home.example.org:8480", "http://home.example.org:8480", null),
            Triple("http://203.0.113.5:8080", "http://203.0.113.5:8080", null),
            // https:// as typed.
            Triple("https://home.example.org", "https://home.example.org", null),
            Triple("https://home.example.org:8443", "https://home.example.org:8443", null),
            Triple("https://home.example.org:80", "https://home.example.org:80", null),
        )
        for ((value, form, writeBack) in kinds) {
            assertEquals(value, outside(form), Rules.formAddress(value))
            assertEquals(value, writeBack, Rules.savedRemoteFixed(value))
            // What the start leaves or writes is what the form would save for it, and is never written again.
            val saved = writeBack ?: (if (value.contains("://")) value else null) ?: continue
            assertEquals(value, null, Rules.savedRemoteFixed(saved))
            assertEquals(value, outside(saved), Rules.formAddress(saved))
        }
    }

    @Test
    fun `a saved outside address with http and a port of its own is shown and kept by the form`() {
        val saved = "http://home.example.org:8480"
        // Shown with its scheme (without it the box would read as https), and Continue on the untouched box writes nothing.
        assertEquals(saved, Rules.formShown(null, saved))
        assertEquals(FormEntry.Unchanged, Rules.formSave(saved, saved))
        // Typed again, it is saved as it is, in the same slot.
        assertEquals(outside(saved), Rules.formSave("home.example.org", saved))
        // The start leaves it, and the page and the bridge read the same address.
        assertEquals(null, Rules.savedRemoteFixed(saved))
        assertTrue(Rules.onSavedAddress("http://home.example.org:8480/tv", null, saved))
    }

    @Test
    fun `an outside address typed with http and port 80 is saved as https without that port`() {
        // https on port 80 cannot open: port 80 is http's own.
        assertEquals(outside("https://home.example.org"), Rules.formAddress("http://home.example.org:80"))
        assertEquals(outside("https://home.example.org"), Rules.formAddress("HTTP://home.example.org:80/"))
        // With no scheme, port 80 is the same plain web port; only a port 80 typed with https:// itself is kept.
        assertEquals(outside("https://home.example.org"), Rules.formAddress("home.example.org:80"))
        assertEquals(outside("https://home.example.org:80"), Rules.formAddress("https://home.example.org:80"))
        // The box shows such a saved address with its scheme, so Continue keeps it.
        assertEquals("https://home.example.org:80", Rules.formShown(null, "https://home.example.org:80"))
    }

    @Test
    fun `the Mac's own address typed in the form keeps its scheme and port, and is saved as the home address`() {
        // Someone with no outside address types the Mac's: it used to be made https on a plain-http port, which
        // cannot open, and retyping changed nothing.
        assertEquals(home("http://192.168.1.20:8480"), Rules.formAddress("http://192.168.1.20:8480"))
        assertEquals(home("http://192.168.1.20:8480"), Rules.formAddress("192.168.1.20:8480"))
        assertEquals(home("http://192.168.1.20:3000"), Rules.formAddress("http://192.168.1.20:3000/"))
        assertEquals(home("https://192.168.1.20"), Rules.formAddress("https://192.168.1.20"))
        assertEquals(home("http://192.168.1.20:80"), Rules.formAddress("http://192.168.1.20:80"))
        for (typed in listOf("10.0.0.5:8480", "172.16.0.9:8480", "172.31.255.1:8480", "169.254.10.20:8480", "127.0.0.1:8480", "localhost:8480", "macmini:8480", "Mac-Mini.local:8480")) {
            val e = Rules.formAddress(typed)
            assertTrue(typed, e is FormEntry.Ok && e.home && e.address.startsWith("http://") && e.address.endsWith(":8480"))
        }
    }

    @Test
    fun `an address just outside the private networks, or a name with a dot, is an outside address`() {
        for (typed in listOf("172.15.0.1", "172.32.0.1", "192.169.1.20", "11.0.0.1", "169.255.0.1", "128.0.0.1", "home.example.org", "local.example.org", "10.example.org")) {
            val e = Rules.formAddress("$typed:8480")
            assertEquals(typed, outside("https://$typed:8480"), e)
        }
    }

    @Test
    fun `the Mac's own address is known whatever the case of its name or a dot at its end`() {
        // A name ends with a dot in its fully written form, and a host's case means nothing: the same address.
        for (h in listOf("192.168.1.20.", "macmini.local.", "Mac-Mini.LOCAL", "LOCALHOST", "MacMini")) assertTrue(h, Rules.privateHost(h))
    }

    @Test
    fun `an IPv6 address, a number over 255 or a part of more than three digits is not taken for the Mac's own`() {
        // Only the IPv4 private networks and the local names are the Mac's own; an IPv6 address is read as outside.
        for (h in listOf("[2001:db8::20]", "[fd00::20]", "192.168.1.256", "10.0.0.300", "0010.0.0.1", "192.0168.1.20")) assertFalse(h, Rules.privateHost(h))
        // Typed in the form, an IPv6 address is therefore the outside address: https, its port kept (typed with http and
        // a port of its own, it stays as typed).
        assertEquals(outside("https://[2001:db8::20]:8480"), Rules.formAddress("[2001:db8::20]:8480"))
        assertEquals(outside("http://[2001:db8::20]:8480"), Rules.formAddress("http://[2001:db8::20]:8480"))
    }

    @Test
    fun `the form's box shows the saved address as it is, so Continue on a box nobody edited saves what was there`() {
        // The ordinary scheme is left out (https outside, http for the Mac); any other scheme, and a port, are shown.
        assertEquals("home.example.org", Rules.formShown(null, "https://home.example.org"))
        assertEquals("home.example.org:8443", Rules.formShown(null, "https://home.example.org:8443"))
        assertEquals("192.168.1.20:8480", Rules.formShown("http://192.168.1.20:8480", null))
        assertEquals("https://192.168.1.20", Rules.formShown("https://192.168.1.20", null))
        // Both saved: the outside address, as before. Nothing saved: an empty box.
        assertEquals("home.example.org", Rules.formShown("http://192.168.1.20:8480", "https://home.example.org"))
        assertEquals("", Rules.formShown(null, null))
        assertEquals("192.168.1.20:8480", Rules.formShown("http://192.168.1.20:8480", "  "))
        // Continue on the untouched box saves the same address.
        for ((lan, remote) in listOf(
            null to "https://home.example.org",
            null to "https://home.example.org:8443",
            "http://192.168.1.20:8480" to null,
            "https://192.168.1.20" to null,
            "http://192.168.1.20:80" to null,
            "http://192.168.1.20:8480" to "https://home.example.org",
        )) {
            val saved = remote ?: lan
            val e = Rules.formAddress(Rules.formShown(lan, remote))
            assertEquals("$lan $remote", FormEntry.Ok(saved!!, home = remote == null), e)
        }
    }

    /**
     * Continue as `showSetup` runs it: the box filled with Rules.formShown, then [typed] in it (null: nobody edited it),
     * and Rules.formSave on what the form put in it and what the box holds. Gives the saved (lan, remote) after it.
     */
    private fun pressContinue(lan: String?, remote: String?, typed: String? = null): Pair<String?, String?> {
        val shown = Rules.formShown(lan, remote)
        return when (val e = Rules.formSave(shown, typed ?: shown)) {
            is FormEntry.Ok -> if (e.home) e.address to remote else lan to e.address
            FormEntry.Unchanged, FormEntry.Empty, FormEntry.NotAddress -> lan to remote
        }
    }

    @Test
    fun `Continue on a box nobody edited writes nothing, whatever slot the saved address is in`() {
        // The checker's cases: the published form saved the Mac's own address typed with http:// as the outside address,
        // and a hand-made setup link can save a home address the rule does not call private (IPv6, 100.64.0.0/10). The
        // box was read again as if typed, and Continue moved the address into the other slot: over the saved home
        // address, or as an https outside address that cannot open.
        for ((lan, remote) in listOf(
            "http://192.168.1.21:8480" to "http://192.168.1.20:8480",
            null to "https://mac.local",
            "http://[fe80::1]:8480" to null,
            "http://100.64.1.2:8480" to null,
            // And the ordinary ones.
            null to "https://home.example.org",
            "http://192.168.1.20:8480" to "https://home.example.org",
            "http://192.168.1.20:8480" to null,
        )) {
            assertEquals("$lan $remote", FormEntry.Unchanged, Rules.formSave(Rules.formShown(lan, remote), Rules.formShown(lan, remote)))
            assertEquals("$lan $remote", lan to remote, pressContinue(lan, remote))
            // Spaces around it are not an edit.
            assertEquals("$lan $remote", lan to remote, pressContinue(lan, remote, "  ${Rules.formShown(lan, remote)} \n"))
        }
    }

    @Test
    fun `a public name that only ends in the letters local, without the dot before them, is an outside address`() {
        // Only a name ending in ".local" (the Mac's own name on the home network) is the Mac's: a public name whose last
        // label merely ends in those letters is an outside address, https, saved as remote.
        for (h in listOf("cine.mylocal", "home.example.glocal", "mylocal.example.org")) assertFalse(h, Rules.privateHost(h))
        assertEquals(outside("https://cine.mylocal"), Rules.formAddress("cine.mylocal"))
        assertTrue(Rules.privateHost("macmini.local"))
    }

    @Test
    fun `a number of five parts is not the Mac's own address`() {
        // An IPv4 address has four parts: five (or three) is no private address, whatever its first number.
        for (h in listOf("10.0.0.1.5", "192.168.1.20.5", "127.0.0.1.1", "10.0.1")) assertFalse(h, Rules.privateHost(h))
    }

    @Test
    fun `a saved value that is not a plain address is shown in the box as it is, and Continue on it keeps it`() {
        // Saved by hand or by an old build (with a path, say): the box shows it as it is, not empty, and Continue on the
        // untouched box writes nothing (K3), so it is neither lost nor moved to the other slot.
        for ((lan, remote) in listOf(
            null to "https://home.example.org/cine",
            "http://192.168.1.20:8480/app" to null,
        )) {
            val shown = Rules.formShown(lan, remote)
            assertEquals((remote ?: lan)!!, shown)
            assertEquals(FormEntry.Unchanged, Rules.formSave(shown, shown))
            assertEquals("$lan $remote", lan to remote, pressContinue(lan, remote))
        }
    }

    @Test
    fun `a box in which only the scheme was changed is an edited box, read as typed and saved as the form saves it`() {
        // A saved http://name:8480 is shown with its scheme. The owner deletes "http://" to have https on that port: that
        // is an edit, read as typed (no scheme: https, the port kept), not the untouched box that writes nothing.
        val saved = "http://home.example.org:8480"
        val shown = Rules.formShown(null, saved)
        assertEquals(saved, shown)
        assertEquals(outside("https://home.example.org:8480"), Rules.formSave(shown, "home.example.org:8480"))
        assertEquals(Rules.formAddress("home.example.org:8480"), Rules.formSave(shown, "home.example.org:8480"))
        assertEquals(null to "https://home.example.org:8480", pressContinue(null, saved, "home.example.org:8480"))
        // The same the other way: https:// typed in front of a box that showed the bare name is an edit too.
        assertEquals(outside("https://home.example.org:8480"), Rules.formSave("home.example.org:8480", "https://home.example.org:8480"))
    }

    @Test
    fun `an edited box is read as typed, and an emptied box saves nothing`() {
        // Edited: as the form reads what is typed (Rules.formAddress), into the slot the text decides.
        assertEquals("http://192.168.1.20:8480" to "https://new.example.org", pressContinue("http://192.168.1.20:8480", "https://home.example.org", "new.example.org"))
        assertEquals("http://192.168.1.30:8480" to "https://home.example.org", pressContinue("http://192.168.1.20:8480", "https://home.example.org", "192.168.1.30:8480"))
        assertEquals(Rules.formAddress("new.example.org"), Rules.formSave("home.example.org", "new.example.org"))
        assertEquals(FormEntry.NotAddress, Rules.formSave("home.example.org", "home example org"))
        // Emptied, or nothing saved and nothing typed: nothing is saved, nothing is said.
        for (typed in listOf("", "  ")) {
            assertEquals("[$typed]", FormEntry.Empty, Rules.formSave("home.example.org", typed))
            assertEquals("[$typed]", FormEntry.Empty, Rules.formSave("", typed))
        }
    }

    @Test
    fun `an address the form cannot use is refused, and nothing is saved`() {
        for (typed in listOf(
            "ftp://home.example.org",
            "home.example.org/tv",
            "https://home.example.org?x=1",
            "user@home.example.org",
            "home example org",
            "http://",
            "/",
            "home.example.org:99999",
            "h".repeat(64) + ".example.org",
            "a." .repeat(150) + "org",
        )) {
            assertEquals(typed, FormEntry.NotAddress, Rules.formAddress(typed))
        }
    }

    @Test
    fun `an empty box saves nothing and says nothing`() {
        for (typed in listOf("", "   ", "\n")) assertEquals("[$typed]", FormEntry.Empty, Rules.formAddress(typed))
    }

    @Test
    fun `the form saves what a setup link with the same address would`() {
        for (typed in listOf("home.example.org", "https://home.example.org/", "HTTPS://HOME.example.org")) {
            val saved = (Rules.formAddress(typed) as FormEntry.Ok).address
            // A setup link with that address then has nothing to ask.
            assertEquals(typed, null, Rules.setupChange(null, saved, null, "https://home.example.org"))
        }
    }

    @Test
    fun `the form's refusal says what happened and what to do, Hebrew first`() {
        val lines = Rules.FORM_NOT_ADDRESS.lines()
        assertEquals(listOf("הכתובת הזו לא נראית תקינה. בדוק ונסה שוב.", "This address does not look right. Check it and try again."), lines)
        assertTrue(lines[0].first() in 'א'..'ת')
    }

    @Test
    fun `an outside address saved with http on a public name is written back as https once, at start`() {
        // The released form (and this round's first builds) saved what was typed. The probes, the sign-in check and the
        // card read it as saved, and Cloudflare's redirect to https made each of them fail.
        assertEquals("https://home.example.org", Rules.savedRemoteFixed("http://home.example.org"))
        assertEquals("https://home.example.org", Rules.savedRemoteFixed(" HTTP://Home.Example.org/ "))
        assertEquals("https://home.example.org", Rules.savedRemoteFixed("http://home.example.org:80"))
        // Once: the value written back needs nothing more.
        assertEquals(null, Rules.savedRemoteFixed(Rules.savedRemoteFixed("http://home.example.org")))
    }

    @Test
    fun `a saved outside address that is https already, the Mac's own, or not a plain address is left as it is`() {
        for (saved in listOf(null, "", "  ", "https://home.example.org", "https://home.example.org:8443", "http://192.168.1.20:8480", "http://macmini:8480", "http://home.example.org/tv", "http://home.example.org:8443", "HTTP://Home.Example.org:8480/")) {
            assertEquals("[$saved]", null, Rules.savedRemoteFixed(saved))
        }
    }

    @Test
    fun `the bridge reads the saved outside address as it is, the same value the probes, the sign-in check and the card read`() {
        // Written back as https at start, it gives the bridge to its https page.
        assertTrue(Rules.onSavedAddress("https://home.example.org/tv/42", null, Rules.savedRemoteFixed("http://home.example.org")))
        // With a port of its own it is left as http (Rules.savedRemoteFixed gives nothing to write): its http page has
        // the bridge, and an https page on that port does not.
        val kept = Rules.savedRemoteFixed("http://home.example.org:8443") ?: "http://home.example.org:8443"
        assertTrue(Rules.onSavedAddress("http://home.example.org:8443/", null, kept))
        assertFalse(Rules.onSavedAddress("https://home.example.org:8443/", null, kept))
        // No reading of its own: an http value is http for the bridge as for everything else.
        assertFalse(Rules.onSavedAddress("https://home.example.org/", null, "http://home.example.org"))
        // The home address keeps its own scheme.
        assertTrue(Rules.onSavedAddress("http://192.168.1.20:3000/", "http://192.168.1.20:3000", null))
        assertFalse(Rules.onSavedAddress("https://192.168.1.20:3000/", "http://192.168.1.20:3000", null))
        // An outside value on the Mac's own address (an old form saved it so) stays http, and its page keeps the bridge.
        assertTrue(Rules.onSavedAddress("http://192.168.1.20:8480/", null, "http://192.168.1.20:8480"))
    }

    // ---------- a saved address kept in the app's one form ----------

    @Test
    fun `a saved address with capitals or a slash at its end is written back once in the app's one form, its scheme and port as they are`() {
        // The released form saved what was typed. The WebView reports hosts in small letters, and the app compares them
        // letter by letter: a waiting that never ended, a share never opened, in-page links sent to the browser.
        // (saved, outside slot, what the start writes)
        for ((saved, outside, fixed) in listOf(
            Triple("HTTP://Home.Example.org:8480/", true, "http://home.example.org:8480"),
            Triple("https://Home.Example.org/", true, "https://home.example.org"),
            Triple("https://home.example.org:8443/", true, "https://home.example.org:8443"),
            Triple(" https://home.example.org ", true, "https://home.example.org"),
            Triple("http://192.168.1.20:8480/", true, "http://192.168.1.20:8480"),
            Triple("http://MacMini.local:8480/", false, "http://macmini.local:8480"),
            Triple("HTTPS://192.168.1.20/", false, "https://192.168.1.20"),
            Triple("http://192.168.1.20:80/", false, "http://192.168.1.20:80"),
            // What H6, K4 and M2 decide for the outside address holds with it: http with no port of its own is https.
            Triple("HTTP://Home.Example.org/", true, "https://home.example.org"),
            Triple("http://Home.Example.org:443/", true, "https://home.example.org"),
        )) {
            assertEquals("$saved $outside", fixed, Rules.savedAddressFixed(saved, outside))
            // Once: the value written back needs nothing more.
            assertEquals("$saved $outside", null, Rules.savedAddressFixed(fixed, outside))
        }
    }

    @Test
    fun `a saved address already in the app's one form, or not a plain address, is left as it is`() {
        for (outside in listOf(true, false)) {
            for (saved in listOf(null, "", "  ", "https://home.example.org", "http://home.example.org:8480", "http://192.168.1.20:8480", "https://home.example.org/cine", "ftp://home.example.org", "home.example.org")) {
                assertEquals("[$saved] $outside", null, Rules.savedAddressFixed(saved, outside))
            }
        }
        // The home address keeps its http on a public name: only the outside address is made https.
        assertEquals(null, Rules.savedAddressFixed("http://home.example.org", outside = false))
        assertEquals("http://home.example.org", Rules.savedAddressFixed("http://Home.Example.org/", outside = false))
    }

    @Test
    fun `a page the WebView reports in small letters is on the saved address once it was written back`() {
        // The page's path on the address in use is read by comparing hosts letter by letter (Rules.pathOf).
        val saved = "https://Home.Example.org/"
        val page = "https://home.example.org/tv/42"
        val fixed = Rules.savedAddressFixed(saved, outside = true) ?: saved
        assertEquals("/tv/42", Rules.pathOf(page, fixed))
        assertTrue(Rules.onSavedAddress(page, null, fixed))
    }
}
