package app.cineharbor.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** Offline copies: the phone's records of its copies (OfflineStore), kept across a restart of the app. */
class OfflineStoreTest {
    private fun store() = OfflineStore(Files.createTempDirectory("offline-store").toFile())

    private val item = OfflineItem(
        id = "a1", kind = "episode", title = "פרק \"ראשון\"", showTitle = "Show", season = 1, episode = 2, durationSec = 2700,
        posterUrl = "/api/offline/a1/poster.jpg", phase = "prepared", progress = 1.0, sizeBytes = 600_000_000,
        askedAt = "2026-12-01T10:00:00.000Z", subtitles = listOf(OfflineSub("he", "/api/offline/a1/sub/he.srt")),
        copied = true, etag = "\"e1\"", positionMs = 1_000, watched = false, changed = 2, sent = 1, onDeviceSent = true,
    )

    @Test
    fun `what the phone knows of its copies comes back whole after a restart`() {
        val s = store()
        s.update { listOf(item) }
        // A new store on the same folder: the app started again.
        assertEquals(listOf(item), OfflineStore(s.dir).read())
    }

    @Test
    fun `the subtitles chosen for a film and the last choice on this phone come back after a restart`() {
        val s = store()
        s.update { listOf(item, item.copy(id = "b2", subChoice = "off")) }
        assertNull(s.lastSubChoice())
        s.setLastSubChoice("en")
        val again = OfflineStore(s.dir)
        assertNull(again.get("a1")!!.subChoice)
        assertEquals("off", again.get("b2")!!.subChoice)
        assertEquals("en", again.lastSubChoice())
        // Only a choice is kept: anything else leaves the last one.
        again.setLastSubChoice("../etc")
        assertEquals("en", again.lastSubChoice())
        File(s.dir, "subtitles.txt").writeText("{broken")
        assertNull(again.lastSubChoice())
    }

    @Test
    fun `a record written by an older app, with no subtitle choice, is read with none`() {
        val s = store()
        s.dir.mkdirs()
        File(s.dir, "index.json").writeText("""[{"id":"a1","kind":"movie","title":"A Film","durationSec":6000,"phase":"watched","copied":true,"positionMs":1200000,"watched":true,"changed":4,"sent":4}]""")
        val old = s.get("a1")!!
        assertNull(old.subChoice)
        assertEquals(1_200_000L, old.positionMs)
        // A choice that is not one (a file changed by hand) is none.
        File(s.dir, "index.json").writeText("""[{"id":"a1","kind":"movie","title":"A Film","copied":true,"subChoice":"../x"}]""")
        assertNull(s.get("a1")!!.subChoice)
    }

    @Test
    fun `a change is made to the record as it is now`() {
        val s = store()
        s.update { listOf(item) }
        s.change("a1") { it.copy(positionMs = 5_000) }
        s.change("a1") { it.copy(sent = 2) }
        val now = s.get("a1")!!
        assertEquals(5_000L, now.positionMs)
        assertEquals(2L, now.sent)
    }

    @Test
    fun `an index that cannot be read is an empty list, not a crash`() {
        val s = store()
        File(s.dir, "index.json").writeText("{not json")
        assertTrue(s.read().isEmpty())
    }

    @Test
    fun `deleting a copy removes its folder only`() {
        val s = store()
        s.update { listOf(item, item.copy(id = "b2")) }
        s.video("a1").apply { parentFile!!.mkdirs(); writeBytes(ByteArray(10)) }
        s.video("b2").apply { parentFile!!.mkdirs(); writeBytes(ByteArray(20)) }
        assertEquals(30L, s.bytesUsed() - File(s.dir, "index.json").length())
        s.deleteFiles("a1")
        assertFalse(s.folder("a1").exists())
        assertTrue(s.video("b2").exists())
        // A name that is not plain is never a path.
        s.deleteFiles("..")
        assertTrue(s.dir.exists())
    }
}
