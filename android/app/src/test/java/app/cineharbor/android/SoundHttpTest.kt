package app.cineharbor.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread

/**
 * Sound on the phone: the requests the phone sends to Core (SoundHttp), sent for real to a small server on this machine.
 * Nov 23: the phone's stop was an empty POST with no type, which Android labels as a form and Core answered 415, so Core
 * never heard the phone end the sound.
 */
class SoundHttpTest {
    private class Seen(val method: String, val type: String?, val length: String?, val cookie: String?, val body: String)

    /** A small HTTP server on this machine (plain sockets: the app's tests compile against Android's classes). */
    private fun serve(status: Int, block: (url: String) -> Unit): List<Seen> {
        val seen = mutableListOf<Seen>()
        val server = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
        val t = thread {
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
                        synchronized(seen) {
                            seen.add(Seen(lines[0].substringBefore(' '), headers["content-type"], headers["content-length"], headers["cookie"], body.toString(Charsets.UTF_8)))
                        }
                        sock.getOutputStream().write("HTTP/1.1 $status X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                        sock.getOutputStream().flush()
                    }
                }
            } catch (e: Exception) {
                // closed
            }
        }
        try {
            block("http://127.0.0.1:${server.localPort}/api/phone-sound/${"a".repeat(32)}/stop")
        } finally {
            server.close()
            t.join(2_000)
        }
        return synchronized(seen) { seen.toList() }
    }

    @Test
    fun `the phone's plain stop is JSON with a body of two characters, never an empty form`() {
        var code = 0
        val seen = serve(200) { url -> code = SoundHttp.postJson(url, SoundHttp.stopBody(null), "session=made-up") }
        assertEquals(200, code)
        assertEquals(1, seen.size)
        assertEquals("POST", seen[0].method)
        assertTrue(seen[0].type!!.startsWith("application/json"))
        assertEquals("{}", seen[0].body)
        assertEquals("2", seen[0].length)
        assertEquals("session=made-up", seen[0].cookie)
    }

    @Test
    fun `a stop the phone made itself says why, in one of Core's words`() {
        val seen = serve(200) { url -> SoundHttp.postJson(url, SoundHttp.stopBody("phone_failed"), null) }
        assertEquals("{\"why\":\"phone_failed\"}", seen[0].body)
        assertEquals(null, seen[0].cookie)
        // A word that is not one of Core's is never sent as a reason (Core would take it as the owner's off anyway).
        assertEquals("{}", SoundHttp.stopBody("Bad \"word\""))
    }

    @Test
    fun `Core's answer is told as it is, and no answer is 0`() {
        var code = -1
        serve(415) { url -> code = SoundHttp.postJson(url, "{}", null) }
        assertEquals(415, code)
        assertEquals(0, SoundHttp.postJson("http://127.0.0.1:1/x", "{}", null, 500))
    }

    @Test
    fun `the app's log goes to Core as the page sends it, every character kept`() {
        val log = "[{\"at\":\"2026-11-23T15:00:00\",\"kind\":\"sound\",\"msg\":\"off: another app is playing sound\"}]"
        val body = SoundHttp.logBody("Made-Up Phone · Android 99", "1.8.1", log)
        val seen = serve(200) { url -> SoundHttp.postJson(url, body, null) }
        assertEquals(body, seen[0].body)
        assertEquals("{\"device\":\"Made-Up Phone · Android 99\",\"version\":\"1.8.1\",\"log\":\"[{\\\"at\\\":\\\"2026-11-23T15:00:00\\\",\\\"kind\\\":\\\"sound\\\",\\\"msg\\\":\\\"off: another app is playing sound\\\"}]\"}", body)
        assertEquals("\"a\\\\b\\nc\\u0001\"", SoundHttp.jsonString("a\\b\nc\u0001"))
        assertFalse(body.contains('\n'))
    }
}
