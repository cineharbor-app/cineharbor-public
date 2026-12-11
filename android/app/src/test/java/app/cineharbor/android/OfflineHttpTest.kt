package app.cineharbor.android

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files
import kotlin.concurrent.thread

/**
 * Offline copies: the phone's requests to Core (OfflineHttp), sent for real to a small server on this machine that
 * answers as the contract says Core does (206 pieces with Content-Range, an ETag), and that can cut the connection
 * in the middle of a piece, as Wi-Fi does.
 */
class OfflineHttpTest {
    private class Seen(val method: String, val path: String, val range: String?, val device: String?, val cookie: String?, val type: String?, val body: String)

    /** A file server with Range. [cutAfter]: the bytes sent of the first piece before the connection is cut (null: never). */
    private class FakeCore(val file: ByteArray, var etag: String = "\"e1\"", var cutAfter: Int? = null, var status: Int? = null) : AutoCloseable {
        val seen = mutableListOf<Seen>()
        private val server = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
        val base = "http://127.0.0.1:${server.localPort}"
        private val t = thread {
            try {
                while (true) {
                    server.accept().use { sock ->
                        val input = sock.getInputStream()
                        val head = ByteArrayOutputStream()
                        while (!head.toString("ISO-8859-1").endsWith("\r\n\r\n")) {
                            val b = input.read()
                            if (b < 0) break
                            head.write(b)
                        }
                        val lines = head.toString("ISO-8859-1").split("\r\n")
                        val headers = lines.drop(1).filter { it.contains(':') }.associate { it.substringBefore(':').trim().lowercase() to it.substringAfter(':').trim() }
                        val length = headers["content-length"]?.toIntOrNull() ?: 0
                        val body = ByteArray(length)
                        var got = 0
                        while (got < length) {
                            val n = input.read(body, got, length - got)
                            if (n < 0) break
                            got += n
                        }
                        val (method, path) = lines[0].split(' ').let { it[0] to it[1] }
                        synchronized(seen) { seen.add(Seen(method, path, headers["range"], headers["x-cineharbor-device"], headers["cookie"], headers["content-type"], String(body))) }
                        val out = sock.getOutputStream()
                        val forced = status
                        if (forced != null) {
                            out.write("HTTP/1.1 $forced X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                        } else if (path.endsWith("/file")) {
                            val m = Regex("bytes=(\\d+)-(\\d+)").find(headers["range"] ?: "")!!
                            val a = m.groupValues[1].toInt()
                            if (a >= file.size) {
                                out.write("HTTP/1.1 416 X\r\nContent-Range: bytes */${file.size}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                            } else {
                                // At most 32 MB a piece, as Core.
                                val b = minOf(m.groupValues[2].toInt(), file.size - 1, a + (32 shl 20) - 1)
                                val n = b - a + 1
                                out.write("HTTP/1.1 206 Partial\r\nContent-Range: bytes $a-$b/${file.size}\r\nContent-Length: $n\r\nETag: $etag\r\nConnection: close\r\n\r\n".toByteArray())
                                val cut = cutAfter
                                if (cut != null) {
                                    cutAfter = null
                                    out.write(file, a, minOf(cut, n))
                                } else {
                                    out.write(file, a, n)
                                }
                            }
                        } else {
                            val text = "1\r\n2\r\nשלום\r\n".toByteArray(charset("windows-1255"))
                            out.write("HTTP/1.1 200 OK\r\nContent-Length: ${text.size}\r\nConnection: close\r\n\r\n".toByteArray())
                            out.write(text)
                        }
                        out.flush()
                    }
                }
            } catch (e: Exception) {
                // closed
            }
        }

        override fun close() {
            server.close()
            t.join(2_000)
        }
    }

    private val who = OfflineHttp.Who("CF_Authorization=made-up", "0123456789abcdef0123456789abcdef")

    private fun tempDir(): File = Files.createTempDirectory("offline-http").toFile()

    /** Copies the whole file as the worker does: piece after piece from the part's end. */
    private fun copyAll(core: FakeCore, part: File, maxPieces: Int = 20): List<OfflineHttp.PieceDone> {
        val done = ArrayList<OfflineHttp.PieceDone>()
        var known: String? = null
        var total: Long? = null
        repeat(maxPieces) {
            val d = OfflineHttp.fetchPiece("${core.base}/api/offline/a1/file", who, part, known, total, { false }) {}
            done += d
            val p = d.piece
            if (p is Offline.Piece.Write) {
                known = p.etag
                total = p.total
                if (Offline.complete(part.length(), total)) return done
            }
        }
        return done
    }

    @Test
    fun `a film is copied in pieces, each with the phone's id and the sign-in`() {
        val film = ByteArray((32 shl 20) + 1234) { (it % 251).toByte() }
        FakeCore(film).use { core ->
            val part = File(tempDir(), "a1/video.ts.part")
            copyAll(core, part)
            assertArrayEquals(film, part.readBytes())
            val ranges = core.seen.map { it.range }
            assertEquals(listOf("bytes=0-33554431", "bytes=33554432-33555665"), ranges)
            assertTrue(core.seen.all { it.device == who.device && it.cookie == who.cookie })
        }
    }

    @Test
    fun `a copy cut off in the middle of a piece goes on from the last byte that came`() {
        val film = ByteArray(5_000_000) { (it % 253).toByte() }
        FakeCore(film, cutAfter = 1_000_000).use { core ->
            val part = File(tempDir(), "a1/video.ts.part")
            val done = copyAll(core, part)
            // The first piece came short (the cut): what came stays, and the next piece asks for the rest only.
            assertTrue(done[0].written < 5_000_000)
            assertEquals("bytes=${done[0].written}-4999999", core.seen[1].range)
            assertArrayEquals(film, part.readBytes())
        }
    }

    @Test
    fun `a part of a copy the Mac made again is begun again, not continued`() {
        val film = ByteArray(1_000) { it.toByte() }
        FakeCore(film, etag = "\"e2\"").use { core ->
            val part = File(tempDir(), "a1/video.ts.part")
            part.parentFile!!.mkdirs()
            part.writeBytes(ByteArray(300))
            val d = OfflineHttp.fetchPiece("${core.base}/api/offline/a1/file", who, part, "\"e1\"", null, { false }) {}
            assertTrue(d.piece is Offline.Piece.StartAgain)
            // Nothing of the new file was added to the old part.
            assertEquals(300L, part.length())
        }
    }

    @Test
    fun `a sign-in page or no answer writes nothing`() {
        FakeCore(ByteArray(10), status = 302).use { core ->
            val part = File(tempDir(), "a1/video.ts.part")
            val d = OfflineHttp.fetchPiece("${core.base}/api/offline/a1/file", who, part, null, null, { false }) {}
            assertEquals(302, (d.piece as Offline.Piece.Fail).status)
            assertTrue(!part.exists() || part.length() == 0L)
        }
        val part = File(tempDir(), "x.part")
        val d = OfflineHttp.fetchPiece("http://127.0.0.1:1/api/offline/a1/file", who, part, null, null, { false }) {}
        assertEquals(0, (d.piece as Offline.Piece.Fail).status)
    }

    @Test
    fun `subtitles land as UTF-8 and whole`() {
        FakeCore(ByteArray(0)).use { core ->
            val f = File(tempDir(), "a1/sub-he.srt")
            assertEquals(200, OfflineHttp.fetchFile("${core.base}/api/offline/a1/sub/he.srt", who, f, transform = Offline::srtUtf8))
            assertEquals("1\r\n2\r\nשלום\r\n", f.readText(Charsets.UTF_8))
            assertEquals(who.device, core.seen.single().device)
        }
    }

    @Test
    fun `the phone's reports are JSON with the phone's id`() {
        FakeCore(ByteArray(0), status = 200).use { core ->
            assertEquals(200, OfflineHttp.send("POST", "${core.base}/api/offline/a1/state", Offline.stateBody(positionMs = 5, watched = true), who))
            assertEquals(200, OfflineHttp.send("DELETE", "${core.base}/api/offline/a1", null, who))
            val (post, delete) = core.seen
            assertEquals("POST", post.method)
            assertEquals("/api/offline/a1/state", post.path)
            assertTrue(post.type!!.startsWith("application/json"))
            assertEquals("{\"positionMs\":5,\"watched\":true}", post.body)
            assertEquals(who.device, post.device)
            assertEquals("DELETE", delete.method)
            assertEquals(who.device, delete.device)
        }
        assertEquals(0, OfflineHttp.send("POST", "http://127.0.0.1:1/x", "{}", who))
    }

    @Test
    fun `the list is read with the phone's id`() {
        FakeCore(ByteArray(0), status = 404).use { core ->
            assertEquals(404, OfflineHttp.getText("${core.base}/api/offline", who).status)
            assertEquals(who.device, core.seen.single().device)
        }
    }

    @Test
    fun `an item watched and deleted on the phone first tells Core it was watched, then deletes it`() {
        val store = OfflineStore(tempDir())
        val item = OfflineItem(id = "a1", kind = "episode", title = "Episode 1", watched = true, positionMs = 0, changed = 2, sent = 0, copied = true, onDeviceSent = true, removed = true)
        store.update { listOf(item) }
        // No answer: nothing is deleted, so the watched mark is not lost; both wait for the next try.
        assertFalse(OfflineHttp.sendReports(store, "http://127.0.0.1:1", who))
        assertEquals(listOf(item), store.read())
        FakeCore(ByteArray(0), status = 200).use { core ->
            assertTrue(OfflineHttp.sendReports(store, core.base, who))
            assertEquals(listOf("POST /api/offline/a1/state", "DELETE /api/offline/a1"), core.seen.map { "${it.method} ${it.path}" })
            assertEquals("{\"positionMs\":0,\"watched\":true}", core.seen[0].body)
            assertTrue(store.read().isEmpty())
        }
    }

    @Test
    fun `a copy's requests go only through the network the copying was allowed on`() {
        val film = ByteArray(2_000) { it.toByte() }
        FakeCore(film).use { core ->
            val through = mutableListOf<String>()
            val wifi = who.copy(via = { u: java.net.URL -> through += u.path; u.openConnection() })
            val part = File(tempDir(), "a1/video.ts.part")
            OfflineHttp.getText("${core.base}/api/offline", wifi)
            OfflineHttp.fetchPiece("${core.base}/api/offline/a1/file", wifi, part, null, null, { false }) {}
            OfflineHttp.fetchFile("${core.base}/api/offline/a1/sub/he.srt", wifi, File(tempDir(), "s.srt"))
            OfflineHttp.wholePart("${core.base}/api/offline/a1/file", wifi, part.length(), "\"e1\"")
            assertEquals(listOf("/api/offline", "/api/offline/a1/file", "/api/offline/a1/sub/he.srt", "/api/offline/a1/file"), through)
            assertEquals(4, core.seen.size)
        }
    }

    @Test
    fun `a part already whole is checked by its last byte and nothing is written`() {
        val film = ByteArray(5_000) { (it % 7).toByte() }
        FakeCore(film).use { core ->
            val part = File(tempDir(), "a1/video.ts.part")
            part.parentFile!!.mkdirs()
            part.writeBytes(film)
            val p = OfflineHttp.wholePart("${core.base}/api/offline/a1/file", who, part.length(), "\"e1\"")
            assertEquals(Offline.Piece.Write(4_999, 1, 5_000, "\"e1\""), p)
            assertEquals("bytes=4999-4999", core.seen.single().range)
            assertArrayEquals(film, part.readBytes())
        }
    }
}
