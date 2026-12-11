package app.cineharbor.android

import app.cineharbor.android.Offline.NetLook
import app.cineharbor.android.Offline.RunLog
import app.cineharbor.android.Offline.RunStep
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.time.Instant

/**
 * The copying run (OfflineRun) and its rules, after the first real test (2 December 2026): the Mac had the film ready
 * at 03:41:51, "Copy now" was tapped at about 03:42, and the film reached the phone only at 03:49:18, with the three
 * episodes, in one run started 14 s after the last episode was ready. Nothing on the phone or the Mac said why.
 */
class OfflineRunTest {
    private fun t(hms: String): Long = Instant.parse("2026-12-02T${hms}Z").toEpochMilli()

    private val device = "0123456789abcdef0123456789abcdef"

    /** The Mac's side of that evening: when each copy was ready (from the report of 03:50:57). */
    private val readyAt = linkedMapOf(
        "fb03d696dd98ba9f" to t("03:41:51"),
        "dfff54631d12d8b9" to t("03:43:51"),
        "50a8bcf87ea21544" to t("03:46:02"),
        "31d5c5d1900d1305" to t("03:49:04"),
    )
    private val askedAt = mapOf(
        "fb03d696dd98ba9f" to t("03:35:28"),
        "dfff54631d12d8b9" to t("03:37:00"),
        "50a8bcf87ea21544" to t("03:37:00"),
        "31d5c5d1900d1305" to t("03:37:19"),
    )

    private fun coreList(now: Long, onPhone: Set<String>): String {
        val items = readyAt.filter { (id, _) -> askedAt.getValue(id) <= now }.map { (id, ready) ->
            val phase = when {
                id in onPhone -> "on_device"
                now >= ready -> "prepared"
                else -> "preparing"
            }
            val movie = id == "fb03d696dd98ba9f"
            """{"id":"$id","kind":"${if (movie) "movie" else "episode"}","ratingKey":"1","title":"t","${if (movie) "x" else "showTitle"}":"s",
               "season":1,"episode":${readyAt.keys.indexOf(id)},"durationSec":2700,"posterUrl":"/api/offline/$id/poster.jpg",
               "phase":"$phase","progress":${if (phase == "preparing") 0.27 else 1},"sizeBytes":500000000,"deviceId":"$device",
               "askedAt":"${Instant.ofEpochMilli(askedAt.getValue(id))}","subtitles":[]}"""
        }
        return """{"ssd":{"connected":true,"freeBytes":1},"device":{"id":"$device"},"items":[${items.joinToString(",")}],"deleted":[]}"""
    }

    /** The phone: Wi-Fi at home, Core answering, each film copied in 5 s (home Wi-Fi is fast: 2.6 GB took 20 s). */
    private inner class Phone(val store: OfflineStore) : OfflineRun.Io {
        var now = 0L
        val onPhone = LinkedHashMap<String, Long>()
        val posters = ArrayList<Pair<String, Long>>()
        var wifi = true
        override fun network() = OfflineRun.Net(wifi, if (wifi) "wifi" else "cellular")
        override fun reach() = OfflineRun.Reached("home", device)
        override fun list() = OfflineHttp.Answer(200, coreList(now, onPhone.keys))
        override fun sendReports() = true
        override fun poster(item: OfflineItem): Int {
            store.poster(item.id).apply { parentFile?.mkdirs() }.writeBytes(byteArrayOf(1))
            posters += item.id to now
            return 200
        }
        override fun copy(item: OfflineItem, step: (RunStep) -> Unit): OfflineRun.Done {
            now += 5_000
            store.change(item.id) { it.copy(copied = true) }
            onPhone[item.id] = now
            step(RunStep("copy", true, 200, item = item.id))
            return OfflineRun.Done.COPIED
        }
        override fun paused() = false
        override fun stopped() = false
    }

    private fun newStore() = OfflineStore(Files.createTempDirectory("offline-run").toFile())

    @Test
    fun `each item is copied within a minute of being ready on the Mac, not when the whole ask is ready`() {
        val store = newStore()
        val phone = Phone(store)
        // WorkManager, as far as the run sees it: the page's asks and "Copy now" start a run at once; a run that says
        // "look again" gets one more, a minute later (one waiting look at a time: REPLACE).
        val asks = listOf(t("03:35:28"), t("03:37:00"), t("03:37:19"), t("03:42:10"))
        val runs = ArrayList<Pair<Long, RunLog>>()
        var look: Long? = null
        var lastAsk: Long? = null
        val pending = asks.toMutableList()
        while (true) {
            val next = listOfNotNull(pending.firstOrNull(), look).minOrNull() ?: break
            if (next > t("05:00:00")) break
            val trigger = if (pending.firstOrNull() == next) "copy_now".also { pending.removeAt(0); lastAsk = next } else "look_again".also { look = null }
            phone.now = maxOf(phone.now, next)
            val out = OfflineRun(store, phone) { phone.now }.run(trigger, lastAsk)
            runs += next to out.log
            assertFalse("no failure on home Wi-Fi: ${out.log}", out.retry)
            out.lookAgainMs?.let { look = phone.now + it }
        }
        for ((id, ready) in readyAt) {
            val at = phone.onPhone[id] ?: error("$id never copied")
            assertTrue("$id ready at ${Instant.ofEpochMilli(ready)}, on the phone at ${Instant.ofEpochMilli(at)}", at - ready <= 60_000 + 3 * 5_000)
        }
        // The film was on the phone by 03:42:51 at the latest (it came at 03:49:18 on 2 December).
        assertTrue(phone.onPhone.getValue("fb03d696dd98ba9f") <= t("03:42:51"))
        // Every poster as soon as its item was listed, long before its film.
        for ((id, ask) in askedAt) assertTrue(phone.posters.first { it.first == id }.second <= ask + 60_000)
        assertEquals("each poster once", 4, phone.posters.size)
        // Once everything is on the phone, the looks stop (no run every minute for nothing).
        val lastRun = runs.last()
        assertTrue(lastRun.first <= t("03:50:30"))
        assertEquals("copied", runs.first { it.second.copied > 0 }.second.end)
        assertEquals("nothing_to_copy", runs.first().second.end)
    }

    @Test
    fun `the minute's looks stop two hours after the ask, and only while something is being prepared`() {
        val preparing = OfflineItem(id = "a1", kind = "movie", title = "t", phase = "preparing")
        val now = t("04:00:00")
        assertEquals(Offline.LOOK_AGAIN_MS, Offline.lookAgainIn(listOf(preparing), now - 60_000, now))
        assertNull(Offline.lookAgainIn(listOf(preparing), now - Offline.LOOK_AGAIN_FOR_MS, now))
        assertNull(Offline.lookAgainIn(listOf(preparing), null, now))
        assertNull(Offline.lookAgainIn(listOf(preparing.copy(phase = "prepared")), now - 60_000, now))
        assertNull(Offline.lookAgainIn(listOf(preparing.copy(removed = true)), now - 60_000, now))
    }

    @Test
    fun `a run with no Wi-Fi copies nothing, asks to be tried again, and says why`() {
        val store = newStore()
        val phone = Phone(store).apply { wifi = false; now = t("03:42:10") }
        val out = OfflineRun(store, phone) { phone.now }.run("copy_now", phone.now)
        assertTrue(out.retry)
        assertNull(out.lookAgainMs)
        assertEquals("no_wifi", out.log.end)
        assertEquals("cellular", out.log.net)
        assertTrue(phone.onPhone.isEmpty())
    }

    @Test
    fun `a list the Mac did not give, or a sign-in page, is a failure said plainly and tried again`() {
        val store = newStore()
        for ((answer, end) in listOf(OfflineHttp.Answer(0, null, "SocketTimeoutException: timeout") to "list_failed", OfflineHttp.Answer(302, null) to "sign_in", OfflineHttp.Answer(404, null) to "old_core")) {
            val phone = object : OfflineRun.Io by Phone(store) {
                override fun list() = answer
            }
            val out = OfflineRun(store, phone) { 1L }.run("copy_now", 1L)
            assertEquals(end, out.log.end)
            assertEquals(end != "old_core", out.retry)
            val step = out.log.steps.first { it.step == "list" }
            assertFalse(step.ok)
            assertEquals(answer.status, step.status)
        }
    }

    @Test
    fun `a run WorkManager started with no network named copies on the phone's Wi-Fi, never on mobile data`() {
        val wifi = NetLook("wifi", "wifi", unmetered = true)
        val cell = NetLook("cell", "cellular", unmetered = false)
        // WorkManager named none (it started the run itself, the app open): the active Wi-Fi. This was the run of
        // "Copy now" that found "no network" and waited 1, 2, 4 minutes.
        assertEquals(wifi, Offline.pickCopyNetwork(null, wifi, listOf(wifi)))
        // Mobile data active, Wi-Fi up beside it: the Wi-Fi.
        assertEquals(wifi, Offline.pickCopyNetwork(null, cell, listOf(cell, wifi)))
        // A 5G plan Android marks not metered is still mobile data.
        assertNull(Offline.pickCopyNetwork(NetLook("5g", "cellular", unmetered = true), NetLook("5g", "cellular", unmetered = true), emptyList()))
        // A metered Wi-Fi (a phone's hotspot) stays refused, as before.
        assertNull(Offline.pickCopyNetwork(null, NetLook("hot", "wifi", unmetered = false), listOf(NetLook("hot", "wifi", unmetered = false))))
        assertNull(Offline.pickCopyNetwork(null, null, emptyList()))
        assertEquals(wifi, Offline.pickCopyNetwork(wifi, cell, emptyList()))
    }

    @Test
    fun `Copy now replaces a run waiting for its backoff and follows one under way, never dropped`() {
        assertEquals("REPLACE", Offline.queuePolicy(emptyList()))
        assertEquals("REPLACE", Offline.queuePolicy(listOf("ENQUEUED")))
        assertEquals("REPLACE", Offline.queuePolicy(listOf("SUCCEEDED")))
        assertEquals("APPEND_OR_REPLACE", Offline.queuePolicy(listOf("RUNNING")))
    }

    @Test
    fun `a run asked while another ran is not lost, the running one reads the list once more`() {
        val store = newStore()
        var asked = true
        val base = Phone(store).apply { now = t("03:41:00") }
        val lists = ArrayList<Long>()
        val phone = object : OfflineRun.Io by base {
            override fun list(): OfflineHttp.Answer {
                lists += base.now
                return base.list()
            }
            override fun askedAgain() = asked.also { asked = false }
        }
        OfflineRun(store, phone) { base.now }.run("six_hours", null)
        assertEquals(2, lists.size)
    }

    @Test
    fun `the phone keeps its last 20 runs with no address, host or path, and Core is sent them as they are`() {
        val store = newStore()
        repeat(25) { i -> store.addRun(RunLog(i.toLong(), 10, "copy_now", "wifi", "home", if (i == 24) "list_failed" else "copied", 1, listOf(RunStep("list", i != 24, 200, 5)))) }
        val runs = store.runs()
        assertEquals(20, runs.size)
        assertEquals("list_failed", runs.last().end)
        assertEquals(runs, Offline.parseRuns(Offline.runsJson(runs)))
        val e = Offline.plainError(java.net.UnknownHostException("Unable to resolve host \"cine.example.org\" at https://cine.example.org/api/offline"))
        assertEquals("UnknownHostException: Unable to resolve host \"…\" at <address>", e)
        assertEquals("ConnectException: failed to connect to <host> port 443", Offline.plainText("ConnectException: failed to connect to cine.example.org port 443"))
        assertTrue(Offline.phoneLogBody(runs, "1.9.1").startsWith("{\"app\":\"1.9.1\",\"runs\":[{\"at\":5,"))
    }

    @Test
    fun `the page and the screen are told a copy under way, and what the last run did`() {
        val last = RunLog(t("03:49:10"), 27_000, "look_again", "wifi", "home", "copied", 4, emptyList())
        assertEquals("{\"running\":true,\"item\":\"a1\",\"share\":0.400,\"last\":{\"at\":${last.at},\"end\":\"copied\",\"copied\":4}}", Offline.statusJson(true, "a1", 0.4, last))
        assertEquals("{\"running\":false,\"item\":null,\"share\":null,\"last\":null}", Offline.statusJson(false, null, null, null))
        assertEquals(4, Offline.copiedJustNow(last, t("03:50:00")))
        assertEquals(0, Offline.copiedJustNow(last, t("03:55:00")))
        assertEquals(0, Offline.copiedJustNow(last.copy(end = "nothing_to_copy"), t("03:50:00")))
    }

    @Test
    fun `every word of the phone's screens is in Hebrew too`() {
        val names = Regex("<(?:string|plurals) name=\"([a-z0-9_]+)\"")
        val res = listOf(File("src/main/res"), File("app/src/main/res")).first { it.isDirectory }
        val en = names.findAll(File(res, "values/strings.xml").readText()).map { it.groupValues[1] }.toSet()
        val he = names.findAll(File(res, "values-iw/strings.xml").readText()).map { it.groupValues[1] }.toSet()
        assertEquals(emptySet<String>(), en - he)
        assertTrue("offline_close_player" in he)
    }
}
