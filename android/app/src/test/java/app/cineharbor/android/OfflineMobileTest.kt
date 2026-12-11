package app.cineharbor.android

import app.cineharbor.android.Offline.NetLook
import app.cineharbor.android.Offline.RunStep
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/**
 * The owner's rulings of 2 December 2026 (app 1.9.3): subtitles (and posters) are small and come on any network, mobile
 * data too; the film only on Wi-Fi, except an item he tapped "Copy on mobile data" for, and never while roaming.
 * Subtitles that appear or change on the Mac after the film was copied reach the phone by their version.
 */
class OfflineMobileTest {
    private val device = "0123456789abcdef0123456789abcdef"

    private fun newStore() = OfflineStore(Files.createTempDirectory("offline-mobile").toFile())

    private fun item(id: String, phase: String = "prepared", subs: String = "[]") =
        """{"id":"$id","kind":"movie","ratingKey":"1","title":"t","durationSec":7200,"posterUrl":"/api/offline/$id/poster.jpg","phase":"$phase",
           "progress":1,"sizeBytes":1200000000,"deviceId":"$device","askedAt":"2026-12-02T03:35:28Z","subtitles":$subs}"""

    private fun list(vararg items: String) = """{"ssd":null,"device":{"id":"$device"},"items":[${items.joinToString(",")}],"deleted":[]}"""

    /** The phone on a network: [net] as the run finds it; Core's list; each copy and subtitle fetch counted. */
    private inner class Phone(val store: OfflineStore, var net: OfflineRun.Net, var core: String) : OfflineRun.Io {
        val copiedIds = ArrayList<String>()
        val subs = ArrayList<String>()
        var roamingNow = false
        var subStatus = 200
        override fun network() = net
        override fun reach() = OfflineRun.Reached("outside", device)
        override fun list() = OfflineHttp.Answer(200, core)
        override fun sendReports() = true
        override fun poster(item: OfflineItem) = 200.also { store.poster(item.id).apply { parentFile?.mkdirs() }.writeBytes(byteArrayOf(1)) }
        override fun copy(item: OfflineItem, step: (RunStep) -> Unit): OfflineRun.Done {
            if (roamingNow) return OfflineRun.Done.LATER
            store.change(item.id) { it.copy(copied = true) }
            store.video(item.id).apply { parentFile?.mkdirs() }.writeBytes(byteArrayOf(1))
            copiedIds += item.id
            return OfflineRun.Done.COPIED
        }
        override fun subtitle(item: OfflineItem, sub: OfflineSub): Int {
            subs += "${item.id}/${sub.lang}/${sub.version}"
            if (subStatus == 200) store.sub(item.id, sub.lang).apply { parentFile?.mkdirs() }.writeText("1\n")
            return subStatus
        }
        override fun roaming() = roamingNow
        override fun paused() = false
        override fun stopped() = false
    }

    private val wifi = OfflineRun.Net(true, "wifi")
    private val cellularAllowed = OfflineRun.Net(true, "cellular", mobile = true)

    @Test
    fun `an item the owner allowed copies on mobile data, one not allowed never does, and the allowance goes once it is on the phone`() {
        val store = newStore()
        val core = list(item("aaaa1"), item("bbbb2"))
        // Listed first (the page's look), then the tap on "Copy on mobile data" for aaaa1 only.
        OfflineRun.keep(store, Offline.parseList(core)!!, device)
        store.change("aaaa1") { it.copy(mobileOk = true) }
        val phone = Phone(store, cellularAllowed, core)
        val out = OfflineRun(store, phone) { 0L }.run("mobile_tap", null)
        assertEquals(listOf("aaaa1"), phone.copiedIds)
        assertEquals("copied", out.log.end)
        assertTrue(out.log.steps.any { it.step == "copy_on_mobile" && it.item == "aaaa1" && it.error == "copied on mobile data by the owner's tap" })
        assertFalse("cleared once on the phone", store.get("aaaa1")!!.mobileOk)
        assertFalse(store.get("bbbb2")!!.copied)
    }

    @Test
    fun `the film is never copied on mobile data without the tap, and a run on Wi-Fi copies everything as before`() {
        val store = newStore()
        val core = list(item("aaaa1"))
        val phone = Phone(store, OfflineRun.Net(false, "cellular"), core)
        val out = OfflineRun(store, phone) { 0L }.run("copy_now", null)
        assertEquals("no_wifi", out.log.end)
        assertTrue(phone.copiedIds.isEmpty())
        // A cellular network Android calls not metered (a 5G plan) is still never a copy's, without the tap.
        assertFalse(Offline.mayCopyOn(true, unmetered = true, cellular = true))
        phone.net = wifi
        OfflineRun(store, phone) { 0L }.run("copy_now", null)
        assertEquals(listOf("aaaa1"), phone.copiedIds)
    }

    @Test
    fun `roaming stops a copy on mobile data, even an allowed one, and says so`() {
        assertNull(Offline.pickMobileNetwork(NetLook("w", "cellular", false, roaming = true), NetLook("a", "cellular", false, roaming = true)))
        assertEquals("a", Offline.pickMobileNetwork(null, NetLook("a", "cellular", false))?.key)
        val store = newStore()
        val core = list(item("aaaa1"))
        OfflineRun.keep(store, Offline.parseList(core)!!, device)
        store.change("aaaa1") { it.copy(mobileOk = true) }
        // Roaming before the run: nothing at all.
        val phone = Phone(store, OfflineRun.Net(false, "roaming"), core)
        assertEquals("roaming", OfflineRun(store, phone) { 0L }.run("mobile_tap", null).log.end)
        // Roaming in the middle of the copy: it stops there.
        phone.net = cellularAllowed
        phone.roamingNow = true
        val out = OfflineRun(store, phone) { 0L }.run("mobile_tap", null)
        assertEquals("roaming", out.log.end)
        assertTrue(phone.copiedIds.isEmpty())
        assertTrue("the allowance stays for later", store.get("aaaa1")!!.mobileOk)
        assertTrue("roaming" in Offline.ENDS)
    }

    @Test
    fun `subtitles are fetched on mobile data, named apart in the run, and a newer version on the Mac is fetched again`() {
        val store = newStore()
        var core = list(item("aaaa1", "on_device", """[{"lang":"he","url":"/api/offline/aaaa1/sub/he.srt","version":"f1"}]"""))
        OfflineRun.keep(store, Offline.parseList(core)!!, device)
        store.change("aaaa1") { it.copy(copied = true) }
        val steps = OfflineRun.fetchSubs(store, "cellular") { i, s -> Phone(store, wifi, core).subtitle(i, s) }
        assertEquals(listOf("subtitles_mobile"), steps.map { it.step })
        assertEquals(mapOf("he" to "f1"), store.get("aaaa1")!!.subsHeld)
        assertTrue("nothing more to fetch", OfflineRun.fetchSubs(store, "cellular") { _, _ -> error("not fetched again") }.isEmpty())
        // A Hebrew file translated on the Mac later, and an English one that came: both fetched; the film is not.
        core = list(item("aaaa1", "on_device", """[{"lang":"he","url":"/api/offline/aaaa1/sub/he.srt","version":"f2"},{"lang":"en","url":"/api/offline/aaaa1/sub/en.srt","version":"i9"}]"""))
        OfflineRun.keep(store, Offline.parseList(core)!!, device)
        val phone = Phone(store, OfflineRun.Net(false, "cellular"), core)
        // The small files' run (OfflineWork.smallFiles, from the report's worker, on any network) fetches them...
        OfflineRun.fetchSubs(store, "cellular") { i, s -> phone.subtitle(i, s) }
        assertEquals(listOf("aaaa1/he/f2", "aaaa1/en/i9"), phone.subs)
        assertEquals(mapOf("he" to "f2", "en" to "i9"), store.get("aaaa1")!!.subsHeld)
        // ...while a copying run on mobile data copies no film and fetches nothing more.
        store.update { all -> all + OfflineItem(id = "cccc3", kind = "movie", title = "t", phase = "prepared", sizeBytes = 1) }
        phone.core = list(item("cccc3"))
        val out = OfflineRun(store, phone) { 0L }.run("copy_now", null)
        assertTrue("the film never on mobile data", phone.copiedIds.isEmpty())
        assertEquals("no_wifi", out.log.end)
    }

    @Test
    fun `a subtitle fetched for an item is told at once to whoever listens (the open player), and a failed fetch tells nothing`() {
        val store = newStore()
        val core = list(item("aaaa1", "on_device", """[{"lang":"he","url":"/api/offline/aaaa1/sub/he.srt","version":"f1"},{"lang":"en","url":"/api/offline/aaaa1/sub/en.srt","version":"i1"}]"""))
        OfflineRun.keep(store, Offline.parseList(core)!!, device)
        store.change("aaaa1") { it.copy(copied = true) }
        val heard = ArrayList<String>()
        val listener = OfflineStore.SubtitleListener { id, lang -> heard += "$id/$lang" }
        // A listener that fails does not stop the others, nor the fetch.
        val broken = OfflineStore.SubtitleListener { _, _ -> error("a player that is gone") }
        OfflineStore.listen(broken)
        OfflineStore.listen(listener)
        try {
            OfflineRun.fetchSubs(store, "wifi") { _, s -> if (s.lang == "he") 200 else 404 }
            assertEquals("told only of the one fetched, as soon as it is held", listOf("aaaa1/he"), heard)
            assertEquals(mapOf("he" to "f1"), store.get("aaaa1")!!.subsHeld)
        } finally {
            OfflineStore.unlisten(listener)
            OfflineStore.unlisten(broken)
        }
        heard.clear()
        OfflineRun.fetchSubs(store, "wifi") { _, _ -> 200 }
        assertTrue("a player that closed hears nothing", heard.isEmpty())
    }

    @Test
    fun `a subtitle file larger than 2 MB is refused and said, and the one on the phone is kept`() {
        val store = newStore()
        val core = list(item("aaaa1", "on_device", """[{"lang":"he","url":"/api/offline/aaaa1/sub/he.srt","version":"f2"}]"""))
        OfflineRun.keep(store, Offline.parseList(core)!!, device)
        store.change("aaaa1") { it.copy(copied = true, subsHeld = mapOf("he" to "f1")) }
        store.sub("aaaa1", "he").apply { parentFile?.mkdirs() }.writeText("old")
        val steps = OfflineRun.fetchSubs(store, "wifi") { _, _ -> OfflineHttp.TOO_BIG }
        assertEquals(1, steps.size)
        assertFalse(steps[0].ok)
        assertEquals("larger than 2 MB: not taken", steps[0].error)
        assertEquals("old", store.sub("aaaa1", "he").readText())
        assertEquals(mapOf("he" to "f1"), store.get("aaaa1")!!.subsHeld)
    }

    @Test
    fun `what the phone holds of its subtitles and the owner's allowance survive a restart of the app`() {
        val store = newStore()
        OfflineRun.keep(store, Offline.parseList(list(item("aaaa1", subs = """[{"lang":"he","url":"/api/offline/aaaa1/sub/he.srt","version":"f1"}]""")))!!, device)
        store.change("aaaa1") { it.copy(mobileOk = true, subsHeld = mapOf("he" to "f1", "en" to "")) }
        val again = OfflineStore(store.dir).get("aaaa1")!!
        assertTrue(again.mobileOk)
        assertEquals(mapOf("he" to "f1", "en" to ""), again.subsHeld)
        assertEquals("f1", again.subtitles.single().version)
        // A version that is not plain is not followed.
        assertNull(Offline.versionOf("../x"))
    }

    @Test
    fun `the offline player's media controls are back, play or pause, on, and the next episode only when there is one`() {
        assertEquals(listOf("rew", "pause", "ffwd", "next"), Offline.controls(playing = true, hasNext = true))
        assertEquals(listOf("rew", "play", "ffwd"), Offline.controls(playing = false, hasNext = false))
    }
}
