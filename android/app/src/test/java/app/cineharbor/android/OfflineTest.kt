package app.cineharbor.android

import app.cineharbor.android.Offline.Piece
import app.cineharbor.android.Offline.RowState
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Offline copies for a flight: the phone's decisions (Offline). Core's answers are written as Core sends them
 * (the build contract of 1 December 2026: GET /api/offline, the file in pieces with Range).
 */
class OfflineTest {
    private fun ep(id: String, show: String, s: Int, e: Int, copied: Boolean = true, watched: Boolean = false) =
        OfflineItem(id = id, kind = "episode", title = "Episode $e", showTitle = show, season = s, episode = e, durationSec = 2_700, phase = "on_device", copied = copied, watched = watched)

    // ---------- Core's list ----------

    private val listText = """
        {"ssd":{"connected":true,"freeBytes":500000000000},"device":{"id":"0123456789abcdef0123456789abcdef"},
         "items":[
          {"id":"a1","kind":"episode","ratingKey":"901","showTitle":"שטיסל","title":"פרק","season":2,"episode":3,
           "durationSec":2700,"posterUrl":"/api/offline/a1/poster.jpg","phase":"prepared","progress":1,
           "sizeBytes":600000000,"deviceId":"0123456789abcdef0123456789abcdef","askedAt":"2026-12-01T10:00:00.000Z",
           "subtitles":[{"lang":"he","url":"/api/offline/a1/sub/he.srt"},{"lang":"en","url":"/api/offline/a1/sub/en.srt"}]},
          {"id":"b2","kind":"movie","ratingKey":"77","title":"A Film","durationSec":6000,"posterUrl":"/api/offline/b2/poster.jpg",
           "phase":"watched","progress":1,"sizeBytes":1300000000,"askedAt":"2026-11-30T10:00:00.000Z","positionMs":5400000,"subtitles":[]},
          {"id":"../etc","kind":"movie","title":"bad id","phase":"prepared","subtitles":[]},
          {"id":"c3","kind":"movie","title":"Elsewhere","posterUrl":"https://other.example/p.jpg","phase":"preparing","progress":0.4,
           "askedAt":"2026-12-01T11:00:00.000Z","subtitles":[{"lang":"he","url":"https://other.example/he.srt"}]}
         ]}
    """.trimIndent()

    @Test
    fun `Core's list is read as Core sends it`() {
        val l = Offline.parseList(listText)!!
        assertEquals("0123456789abcdef0123456789abcdef", l.deviceId)
        assertEquals(listOf("a1", "b2", "c3"), l.items.map { it.id })
        val a = l.items[0]
        assertEquals("שטיסל", a.showTitle)
        assertEquals(2, a.season)
        assertEquals(3, a.episode)
        assertEquals(600_000_000L, a.sizeBytes)
        assertEquals(listOf(OfflineSub("he", "/api/offline/a1/sub/he.srt"), OfflineSub("en", "/api/offline/a1/sub/en.srt")), a.subtitles)
        // Watched on the Mac: the phone starts with Core's place and "watched".
        assertTrue(l.items[1].watched)
        assertEquals(5_400_000L, l.items[1].positionMs)
    }

    @Test
    fun `an id that is not plain never becomes a folder on the phone`() {
        val l = Offline.parseList(listText)!!
        assertTrue(l.items.none { it.id.contains('/') || it.id.contains('.') })
    }

    @Test
    fun `the sign-in's cookie never goes to another host for a poster or subtitles`() {
        val c = Offline.parseList(listText)!!.items.first { it.id == "c3" }
        assertNull(c.posterUrl)
        assertTrue(c.subtitles.isEmpty())
        assertFalse(Offline.pathOk("//other.example/api/x"))
        assertFalse(Offline.pathOk("/api/../../x"))
        assertFalse(Offline.pathOk("/somewhere/else"))
        assertTrue(Offline.pathOk("/api/offline/a1/poster.jpg"))
    }

    @Test
    fun `an answer that is not Core's list is not read as an empty list`() {
        assertNull(Offline.parseList("<html>Cloudflare sign-in</html>"))
        assertNull(Offline.parseList("{\"ok\":true}"))
        assertNull(Offline.parseList(""))
    }

    // ---------- joining Core's list to the phone's ----------

    @Test
    fun `the phone keeps its own place and copy when Core's list comes again`() {
        val local = listOf(OfflineItem(id = "a1", kind = "episode", title = "old", phase = "prepared", copied = true, positionMs = 1_000_000, changed = 3, sent = 1, etag = "e1"))
        val listed = listOf(OfflineItem(id = "a1", kind = "episode", title = "new", phase = "on_device", positionMs = 0))
        val m = Offline.merge(local, listed, deviceConfirmed = true)
        val a = m.items.single()
        assertEquals("new", a.title)
        assertEquals("on_device", a.phase)
        assertTrue(a.copied)
        assertEquals(1_000_000L, a.positionMs)
        assertEquals(3L, a.changed)
        assertEquals("e1", a.etag)
        // Core counts it on the phone already: nothing more to tell it.
        assertTrue(a.onDeviceSent)
    }

    @Test
    fun `a copy watched on the TV meanwhile counts as watched on the phone`() {
        val local = listOf(ep("a1", "S", 1, 1))
        val m = Offline.merge(local, listOf(ep("a1", "S", 1, 1, copied = false).copy(phase = "watched")), deviceConfirmed = true)
        assertTrue(m.items.single().watched)
        assertEquals(setOf("a1"), Offline.watchedIds(m.items))
    }

    @Test
    fun `a copy deleted on the page goes from the phone only when Core's answer named this phone`() {
        val local = listOf(ep("a1", "S", 1, 1), ep("a2", "S", 1, 2))
        val listed = listOf(ep("a1", "S", 1, 1, copied = false))
        val sure = Offline.merge(local, listed, deleted = setOf("a2"), deviceConfirmed = true)
        assertEquals(listOf("a2"), sure.dropped)
        assertEquals(listOf("a1"), sure.items.map { it.id })
        // Core did not say it read this phone's id: its list may be nobody's, so nothing is deleted (rule 5).
        val unsure = Offline.merge(local, listed, deleted = setOf("a2"), deviceConfirmed = false)
        assertTrue(unsure.dropped.isEmpty())
        assertEquals(setOf("a1", "a2"), unsure.items.map { it.id }.toSet())
    }

    @Test
    fun `Core's list that lost this phone's items deletes no copy on the phone, only those Core names as deleted`() {
        val local = listOf(ep("a1", "S", 1, 1), ep("a2", "S", 1, 2), ep("a3", "S", 1, 3, copied = false))
        // Core's record lost or begun anew: an empty list for this very phone. The copies on the phone stay; a copy not
        // made yet (a part at most) goes, since Core no longer knows it and it cannot be copied.
        val empty = Offline.merge(local, emptyList(), deleted = emptySet(), deviceConfirmed = true)
        assertEquals(listOf("a3"), empty.dropped)
        assertEquals(setOf("a1", "a2"), empty.items.map { it.id }.toSet())
        // A list that is not empty but lacks a copy: not a delete either, unless Core names it.
        val partial = Offline.merge(local, listOf(ep("a1", "S", 1, 1, copied = false)), deleted = emptySet(), deviceConfirmed = true)
        assertTrue("a2" !in partial.dropped)
        assertTrue(partial.items.any { it.id == "a2" })
        // Named by Core as deleted on the page: it goes, also with an empty list.
        assertEquals(listOf("a1", "a2"), Offline.merge(local.take(2), emptyList(), deleted = setOf("a1", "a2"), deviceConfirmed = true).dropped)
        // Core's list reads its deletes.
        val l = Offline.parseList("""{"device":{"id":"0123456789abcdef0123456789abcdef"},"items":[],"deleted":["a1","../x"]}""")!!
        assertEquals(setOf("a1"), l.deleted)
        assertEquals(emptySet<String>(), Offline.parseList("""{"items":[]}""")!!.deleted)
    }

    @Test
    fun `a delete on the phone is not undone by Core's list before Core heard it`() {
        val local = listOf(ep("a1", "S", 1, 1).copy(removed = true))
        val m = Offline.merge(local, listOf(ep("a1", "S", 1, 1, copied = false)), deviceConfirmed = true)
        assertTrue(m.items.single().removed)
        assertTrue(Offline.toCopy(m.items).isEmpty())
        // Once Core forgot it too, the record goes.
        assertTrue(Offline.merge(local, emptyList(), deviceConfirmed = true).items.isEmpty())
    }

    @Test
    fun `only what Core has ready and the phone does not have is copied, what was asked first first`() {
        val items = listOf(
            OfflineItem(id = "n", kind = "movie", title = "new", phase = "prepared", askedAt = "2026-12-01T12:00:00.000Z"),
            OfflineItem(id = "o", kind = "movie", title = "old", phase = "prepared", askedAt = "2026-12-01T09:00:00.000Z"),
            OfflineItem(id = "p", kind = "movie", title = "preparing", phase = "preparing", askedAt = "2026-12-01T08:00:00.000Z"),
            OfflineItem(id = "c", kind = "movie", title = "copied", phase = "prepared", copied = true),
            OfflineItem(id = "r", kind = "movie", title = "deleted", phase = "prepared", removed = true),
        )
        assertEquals(listOf("o", "n"), Offline.toCopy(items).map { it.id })
    }

    // ---------- pieces ----------

    @Test
    fun `each piece is 32 MB so a request ends well inside the 100 s cut away from home`() {
        assertEquals("bytes=0-33554431", Offline.rangeHeader(0, null))
        assertEquals("bytes=33554432-67108863", Offline.rangeHeader(33_554_432, 100_000_000))
        // The last piece ends at the file's end.
        assertEquals("bytes=67108864-99999999", Offline.rangeHeader(67_108_864, 100_000_000))
    }

    @Test
    fun `a piece is written only where it was asked`() {
        assertEquals(Piece.Write(0, 33_554_432, 100_000_000, "\"e1\""), Offline.piece(0, 206, "bytes 0-33554431/100000000", 33_554_432, "\"e1\"", null))
        assertTrue(Offline.piece(100, 206, "bytes 0-33554431/100000000", 33_554_432, "\"e1\"", "\"e1\"") is Piece.StartAgain)
        assertTrue(Offline.piece(0, 206, "bytes 0-99/100000000", 50, "\"e1\"", null) is Piece.Fail)
        assertTrue(Offline.piece(0, 206, null, 50, "\"e1\"", null) is Piece.Fail)
    }

    @Test
    fun `a part of a copy the Mac made again is not continued`() {
        val p = Offline.piece(33_554_432, 206, "bytes 33554432-67108863/100000000", 33_554_432, "\"new\"", "\"old\"")
        assertTrue(p is Piece.StartAgain)
        // A part longer than the Mac's file, or a whole file sent for a part, also begins again.
        assertTrue(Offline.piece(200_000_000, 416, null, null, null, "\"old\"") is Piece.StartAgain)
        assertTrue(Offline.piece(1_000, 200, null, 100_000_000, "\"old\"", "\"old\"") is Piece.StartAgain)
    }

    @Test
    fun `no answer or a sign-in page is not a piece`() {
        assertEquals(0, (Offline.piece(0, 0, null, null, null, null) as Piece.Fail).status)
        assertEquals(302, (Offline.piece(0, 302, null, null, null, null) as Piece.Fail).status)
        assertEquals(404, (Offline.piece(0, 404, null, null, null, null) as Piece.Fail).status)
    }

    @Test
    fun `a copy cut off goes on from where it stopped, only on a part whose mark was kept`() {
        assertEquals(64L shl 20, Offline.resumeFrom(64L shl 20, "\"e1\"", 600_000_000))
        assertEquals(0L, Offline.resumeFrom(64L shl 20, null, 600_000_000))
        assertEquals(0L, Offline.resumeFrom(700_000_000, "\"e1\"", 600_000_000))
        assertEquals(0L, Offline.resumeFrom(0, "\"e1\"", 600_000_000))
    }

    @Test
    fun `a copy never fills the phone`() {
        val gb = 1L shl 30
        assertTrue(Offline.hasRoom(3 * gb, 6 * gb))
        assertFalse(Offline.hasRoom(3 * gb, 4 * gb))
        assertTrue(Offline.complete(100, 100))
        assertFalse(Offline.complete(99, 100))
        assertFalse(Offline.complete(0, null))
    }

    @Test
    fun `an old Hebrew subtitle file in Windows-1255 is shown as Hebrew`() {
        val hebrew = "שלום"
        val win = hebrew.toByteArray(charset("windows-1255"))
        assertEquals(hebrew, String(Offline.srtUtf8(win), Charsets.UTF_8))
        val utf8 = byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) + hebrew.toByteArray()
        assertArrayEquals(hebrew.toByteArray(), Offline.srtUtf8(utf8))
    }

    // ---------- watching ----------

    @Test
    fun `ninety percent of a film counts as watched`() {
        assertTrue(Offline.isWatched(5_400_000, 6_000_000))
        assertFalse(Offline.isWatched(5_399_999, 6_000_000))
        assertFalse(Offline.isWatched(10, 0))
    }

    @Test
    fun `play starts where it stopped, and from the start when it stopped at the end or had barely begun`() {
        assertEquals(1_195_000L, Offline.startAt(1_200_000, 6_000_000))
        assertEquals(0L, Offline.startAt(5_500_000, 6_000_000))
        assertEquals(0L, Offline.startAt(8_000, 6_000_000))
    }

    @Test
    fun `a film watched once resumes where the second viewing stopped`() {
        // The owner's report (9 December 2026): after one whole viewing, every later one began at the start.
        val film = OfflineItem(id = "f", kind = "movie", title = "A Film", durationSec = 6_000, phase = "on_device", copied = true)
        val first = Offline.withPosition(film, 5_700_000, 6_000_000)
        assertTrue(first.watched)
        // Stopped in the credits: the next viewing is from the start.
        assertEquals(0L, Offline.startAt(first.positionMs, 6_000_000))
        val second = Offline.withPosition(first, 1_200_000, 6_000_000)
        // Still watched for the list and for Core, and the place is the second viewing's.
        assertTrue(second.watched)
        assertEquals(1_195_000L, Offline.startAt(second.positionMs, 6_000_000))
        // A film that played to its end starts from the start.
        val ended = Offline.withPosition(second, 6_000_000, 6_000_000, ended = true)
        assertEquals(0L, Offline.startAt(ended.positionMs, 6_000_000))
    }

    @Test
    fun `Core's list never moves the place or the subtitles the phone keeps for a copy`() {
        val local = listOf(ep("a1", "S", 1, 1).copy(positionMs = 1_200_000, watched = true, changed = 3, sent = 3, subChoice = "en"))
        // Core still has the place of the first viewing's end, and says "watched".
        val listed = listOf(ep("a1", "S", 1, 1, copied = false).copy(phase = "watched", positionMs = 2_600_000, watched = true))
        val m = Offline.merge(local, listed, deviceConfirmed = true).items.single()
        assertEquals(1_200_000L, m.positionMs)
        assertEquals("en", m.subChoice)
        assertTrue(m.watched)
        assertEquals(1_195_000L, Offline.startAt(m.positionMs, m.durationSec * 1000))
    }

    // ---------- the subtitles the owner chose ----------

    @Test
    fun `a film keeps the subtitles chosen for it, and one with no choice of its own takes the last choice on this phone`() {
        val film = OfflineItem(id = "f", kind = "movie", title = "A Film", copied = true)
        // Nothing was ever chosen: Hebrew when there is some, else English.
        assertNull(Offline.subtitleChoice(film, null))
        assertEquals(listOf("he", "en"), Offline.subtitleLanguages(null))
        // The last choice on this phone is the default.
        assertEquals("off", Offline.subtitleChoice(film, "off"))
        assertEquals("en", Offline.subtitleChoice(film, "en"))
        // The film's own choice comes first.
        val english = Offline.withSubChoice(film, "en")
        assertEquals("en", Offline.subtitleChoice(english, "off"))
        assertEquals("off", Offline.subtitleChoice(Offline.withSubChoice(film, "off"), "he"))
        // A choice that is not one (a broken record) is no choice.
        assertEquals("he", Offline.subtitleChoice(film.copy(subChoice = "../x"), "he"))
        assertNull(Offline.subtitleChoice(film, "EN!"))
        assertEquals(film, Offline.withSubChoice(film, "not a language"))
        // Choosing subtitles is the phone's own matter: nothing is owed to Core for it.
        assertEquals(film.changed, english.changed)
    }

    @Test
    fun `the chosen language is asked first, the others after it, and off shows none`() {
        assertEquals(listOf("en", "he"), Offline.subtitleLanguages("en"))
        assertEquals(listOf("he", "en"), Offline.subtitleLanguages("he"))
        assertEquals(listOf("fr", "he", "en"), Offline.subtitleLanguages("fr"))
        assertNull(Offline.subtitleLanguages("off"))
    }

    @Test
    fun `a tap in the subtitles menu is read as Hebrew, English, another language, or off`() {
        // "None" turns the text off, by either of the two ways the player's menu has had.
        assertEquals("off", Offline.subtitlePicked(off = true, picked = false, language = null))
        assertEquals("off", Offline.subtitlePicked(off = false, picked = false, language = null))
        assertEquals("he", Offline.subtitlePicked(off = false, picked = true, language = "he"))
        // The old code of Hebrew, a three-letter code, a region.
        assertEquals("he", Offline.subtitlePicked(off = false, picked = true, language = "iw"))
        assertEquals("he", Offline.subtitlePicked(off = false, picked = true, language = "heb"))
        assertEquals("en", Offline.subtitlePicked(off = false, picked = true, language = "en-US"))
        assertEquals("en", Offline.subtitlePicked(off = false, picked = true, language = "eng"))
        assertEquals("fr", Offline.subtitlePicked(off = false, picked = true, language = "fr"))
        // A track that names no language cannot be asked for by language: it is not remembered.
        assertNull(Offline.subtitlePicked(off = false, picked = true, language = null))
        assertNull(Offline.subtitlePicked(off = false, picked = true, language = "und"))
    }

    @Test
    fun `watched once stays watched and each change is owed to Core once`() {
        val i = ep("a", "S", 1, 1)
        val w = Offline.withPosition(i, 2_500_000, 2_700_000)
        assertTrue(w.watched)
        assertEquals(1L, w.changed)
        val back = Offline.withPosition(w, 60_000, 2_700_000)
        assertTrue(back.watched)
        assertEquals(2L, back.changed)
        // Nothing changed: nothing owed.
        assertEquals(back, Offline.withPosition(back, 60_000, 2_700_000))
        val ended = Offline.withPosition(i, 2_000_000, 2_700_000, ended = true)
        assertTrue(ended.watched)
        assertEquals(0L, ended.positionMs)
    }

    @Test
    fun `the next episode of the same show on the phone follows at the end`() {
        val items = listOf(
            ep("s1e1", "Show", 1, 1), ep("s1e3", "Show", 1, 3), ep("s1e2", "Show", 1, 2),
            ep("s2e1", "Show", 2, 1), ep("other", "Other", 1, 2), ep("gone", "Show", 1, 4).copy(removed = true),
            ep("notyet", "Show", 1, 5, copied = false),
        )
        assertEquals(listOf("s1e2", "s1e3", "s2e1"), Offline.playlist(items[0], items).drop(1).map { it.id })
        assertEquals("s1e3", Offline.nextEpisode(items[2], items)?.id)
        assertNull(Offline.nextEpisode(items[3], items))
        val film = OfflineItem(id = "f", kind = "movie", title = "F", copied = true)
        assertEquals(listOf(film), Offline.playlist(film, items + film))
    }

    @Test
    fun `the phone's report to Core is the contract's body`() {
        assertEquals("{\"onDevice\":true}", Offline.stateBody(onDevice = true))
        assertEquals("{\"positionMs\":1200000}", Offline.stateBody(positionMs = 1_200_000))
        assertEquals("{\"positionMs\":0,\"watched\":true}", Offline.stateBody(positionMs = 0, watched = true))
    }

    // ---------- delete, with Undo ----------

    @Test
    fun `delete what was watched takes only what was watched`() {
        val items = listOf(ep("a", "S", 1, 1, watched = true), ep("b", "S", 1, 2), ep("c", "S", 1, 3, watched = true).copy(removed = true))
        assertEquals(setOf("a"), Offline.watchedIds(items))
        assertEquals(setOf("a", "b"), Offline.allIds(items))
    }

    @Test
    fun `a delete waits ten seconds for Undo and a second delete ends the first one's wait`() {
        val first = Offline.deleteTapped(null, setOf("a"), 1_000)
        assertTrue(first.doNow.isEmpty())
        assertEquals(Offline.PendingDelete(setOf("a"), 11_000), first.pending)
        val items = listOf(ep("a", "S", 1, 1), ep("b", "S", 1, 2))
        // Gone from the list at once, while the files wait.
        assertEquals(listOf("b"), Offline.shown(items, first.pending).map { it.id })
        val second = Offline.deleteTapped(first.pending, setOf("b"), 5_000)
        assertEquals(setOf("a"), second.doNow)
        assertEquals(Offline.PendingDelete(setOf("b"), 15_000), second.pending)
        // Undo: the list is whole again.
        assertEquals(listOf("a", "b"), Offline.shown(items, null).map { it.id })
        // "Delete what was watched" with nothing watched changes nothing.
        assertEquals(Offline.DeleteStep(emptySet(), first.pending), Offline.deleteTapped(first.pending, emptySet(), 2_000))
    }

    // ---------- the screen's words ----------

    @Test
    fun `each line says where its copy is`() {
        val base = OfflineItem(id = "x", kind = "movie", title = "X", sizeBytes = 1_000)
        assertEquals(RowState.PREPARING, Offline.rowState(base.copy(phase = "preparing"), 0))
        assertEquals(RowState.WAITING_WIFI, Offline.rowState(base.copy(phase = "prepared"), 0))
        assertEquals(RowState.COPYING, Offline.rowState(base.copy(phase = "prepared"), 500))
        assertEquals(RowState.ON_PHONE, Offline.rowState(base.copy(phase = "on_device", copied = true), 0))
        assertEquals(RowState.WATCHED, Offline.rowState(base.copy(phase = "on_device", copied = true, watched = true), 0))
        assertEquals(RowState.FAILED, Offline.rowState(base.copy(phase = "failed"), 0))
        assertEquals(0.5, Offline.copiedShare(500, 1_000)!!, 0.0001)
        assertNull(Offline.copiedShare(500, null))
    }

    @Test
    fun `sizes and episode numbers stay left to right inside Hebrew`() {
        assertEquals("‎2.4 GB‎", Offline.sizeText((2.4 * (1L shl 30)).toLong()))
        assertEquals("‎350 MB‎", Offline.sizeText(350L shl 20))
        assertEquals("‎S2 E3‎", Offline.episodeCode(2, 3))
        assertEquals("", Offline.episodeCode(null, null))
    }

    // ---------- the start with no connection ----------

    @Test
    fun `with no connection the app opens straight to the copies on the phone`() {
        assertTrue(Offline.openAtStart(connected = false, copiesOnPhone = 3))
        assertFalse(Offline.openAtStart(connected = false, copiesOnPhone = 0))
        assertFalse(Offline.openAtStart(connected = true, copiesOnPhone = 3))
        assertTrue(Offline.openWhenNotAnswering(openedBefore = false, copiesOnPhone = 1))
        assertFalse(Offline.openWhenNotAnswering(openedBefore = true, copiesOnPhone = 1))
    }

    @Test
    fun `the phone's id is 32 hex digits`() {
        val id = Offline.newDeviceId(ByteArray(16) { it.toByte() })
        assertEquals("000102030405060708090a0b0c0d0e0f", id)
        assertTrue(Offline.deviceIdOk(id))
        assertFalse(Offline.deviceIdOk("x"))
    }

    // ---------- the small JSON reader ----------

    @Test
    fun `the JSON reader reads Core's escapes and numbers`() {
        val v = MiniJson.parse("""{"a":"ש\"\\\n","b":[1,-2.5,1e3,true,false,null],"c":{}}""") as Map<*, *>
        assertEquals("ש\"\\\n", v["a"])
        assertEquals(listOf(1L, -2.5, 1000.0, true, false, null), v["b"])
        assertEquals(emptyMap<String, Any?>(), v["c"])
    }

    @Test
    fun `the same file's mark handed on as a weak one by a proxy away from home is not a new copy`() {
        assertTrue(Offline.piece(100, 206, "bytes 100-199/1000", 100, "W/\"e1\"", "\"e1\"") is Piece.Write)
        assertTrue(Offline.piece(100, 206, "bytes 100-199/1000", 100, "\"e1\"", "W/\"e1\"") is Piece.Write)
        assertTrue(Offline.piece(100, 206, "bytes 100-199/1000", 100, "W/\"e2\"", "\"e1\"") is Piece.StartAgain)
    }

    @Test
    fun `a copy on the phone that Core lists as ready again (deleted on the page, then taken again) is told again`() {
        val local = listOf(ep("a1", "S", 1, 1).copy(onDeviceSent = true))
        val m = Offline.merge(local, listOf(ep("a1", "S", 1, 1, copied = false).copy(phase = "prepared")), deviceConfirmed = true)
        assertFalse(m.items.single().onDeviceSent)
        assertTrue(m.items.single().copied)
        val n = Offline.merge(local, listOf(ep("a1", "S", 1, 1, copied = false)), deviceConfirmed = true)
        assertTrue(n.items.single().onDeviceSent)
    }

    // ---------- review before release ----------

    @Test
    fun `copying goes only on the unmetered network it was allowed on, never with none named`() {
        assertTrue(Offline.mayCopyOn(hasNetwork = true, unmetered = true))
        assertFalse(Offline.mayCopyOn(hasNetwork = true, unmetered = false))
        assertFalse(Offline.mayCopyOn(hasNetwork = false, unmetered = true))
        // A mobile network Android marks not metered (a 5G plan) is still mobile data: never.
        assertFalse(Offline.mayCopyOn(hasNetwork = true, unmetered = true, cellular = true))
    }

    @Test
    fun `a part already whole (stopped between its last piece and its rename) is finished, not begun again`() {
        // Core answers the last byte of the same file: the part is the whole file.
        val whole = Offline.wholePart(1_000, 206, "bytes 999-999/1000", 1, "\"e1\"", "\"e1\"")
        assertEquals(Piece.Write(999, 1, 1_000, "\"e1\""), whole)
        // Another file meanwhile (another mark, or another size): begun again.
        assertTrue(Offline.wholePart(1_000, 206, "bytes 999-999/1000", 1, "\"e2\"", "\"e1\"") is Piece.StartAgain)
        assertTrue(Offline.wholePart(1_000, 206, "bytes 999-999/2000", 1, "\"e1\"", "\"e1\"") is Piece.StartAgain)
        assertTrue(Offline.wholePart(1_000, 416, null, null, null, "\"e1\"") is Piece.StartAgain)
        // No answer or a sign-in: not known, the part stays.
        assertEquals(0, (Offline.wholePart(1_000, 0, null, null, null, "\"e1\"") as Piece.Fail).status)
        assertEquals(302, (Offline.wholePart(1_000, 302, null, null, null, "\"e1\"") as Piece.Fail).status)
    }

    @Test
    fun `Pause stops the copying under way and not the next one`() {
        val run = OfflinePause.mark()
        assertFalse(OfflinePause.askedSince(run))
        OfflinePause.ask()
        assertTrue(OfflinePause.askedSince(run))
        // The next run (the 6-hour look, or the page's ask) is not paused by it.
        val next = OfflinePause.mark()
        assertFalse(OfflinePause.askedSince(next))
    }
}
