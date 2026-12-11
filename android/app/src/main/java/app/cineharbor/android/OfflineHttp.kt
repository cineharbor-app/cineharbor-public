package app.cineharbor.android

import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLConnection

/**
 * The phone's requests to Core for offline copies, kept apart so a plain JVM test sends them for real (as SoundHttp).
 * Every one carries the sign-in's cookie, as the page's own requests do (the caller reads it from the WebView's
 * cookie store), and the phone's id ([Offline.DEVICE_HEADER]): each phone has its own list. Redirects are never
 * followed: away from home a redirect is Cloudflare's sign-in, and the cookie must not follow it anywhere.
 */
object OfflineHttp {
    /** A look at the Mac must not hang a worker: every connection and every read has a limit (rule 7). */
    const val CONNECT_MS = 10_000
    const val READ_MS = 30_000

    /**
     * Who the requests are from: the sign-in's [cookie] (null at home, where none is asked) and the phone's [device] id.
     * [via]: how a connection is opened; the copying worker opens every one on the unmetered network it was allowed on
     * (`Network.openConnection`), never on the phone's default network, which may be mobile data. Null: the default
     * network (reports, a few bytes, go on any network).
     */
    data class Who(val cookie: String?, val device: String, val via: ((URL) -> URLConnection)? = null)

    /** An answer: [status] 0 for none, and its text; [error] the exception of no answer, in plain words (Offline.plainError). */
    data class Answer(val status: Int, val text: String?, val error: String? = null)

    private fun open(url: String, who: Who, method: String = "GET"): HttpURLConnection {
        val u = URL(url)
        val c = (who.via?.invoke(u) ?: u.openConnection()) as HttpURLConnection
        c.requestMethod = method
        c.instanceFollowRedirects = false
        c.connectTimeout = CONNECT_MS
        c.readTimeout = READ_MS
        c.useCaches = false
        who.cookie?.let { c.setRequestProperty("Cookie", it) }
        c.setRequestProperty(Offline.DEVICE_HEADER, who.device)
        return c
    }

    /** GET of a small text (the list). At most [max] characters are read. */
    fun getText(url: String, who: Who, max: Int = 4 shl 20): Answer {
        var c: HttpURLConnection? = null
        return try {
            val conn = open(url, who)
            c = conn
            conn.setRequestProperty("Accept", "application/json")
            val status = conn.responseCode
            val text = if (status in 200..299) conn.inputStream.bufferedReader(Charsets.UTF_8).use { r ->
                val b = CharArray(max + 1)
                var n = 0
                while (n < b.size) {
                    val k = r.read(b, n, b.size - n)
                    if (k < 0) break
                    n += k
                }
                if (n > max) return Answer(status, null)
                String(b, 0, n)
            } else null
            Answer(status, text)
        } catch (e: Exception) {
            Answer(0, null, Offline.plainError(e))
        } finally {
            c?.disconnect()
        }
    }

    /** POST of JSON (the phone's reports), or DELETE with no body ([body] null). Core's status, 0 for no answer. */
    fun send(method: String, url: String, body: String?, who: Who): Int {
        var c: HttpURLConnection? = null
        return try {
            val conn = open(url, who, method)
            c = conn
            if (body != null) {
                val bytes = body.toByteArray(Charsets.UTF_8)
                conn.doOutput = true
                // A JSON type always: Core answers an untyped POST 415 (SoundHttp.stopBody's lesson).
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.outputStream.use { it.write(bytes) }
            }
            conn.responseCode
        } catch (e: Exception) {
            0
        } finally {
            c?.disconnect()
        }
    }

    /**
     * Sends what Core has not heard: positions and watched, "it is on the phone", deletes. True when nothing is left
     * unsent. Each record is read again after its request (rule 3): a position saved meanwhile stays to be sent.
     * An item deleted on the phone first tells what was watched, then is deleted: after the delete Core knows the item
     * no more (404), and the episodes watched on a plane and deleted there would never be marked watched in Plex.
     */
    fun sendReports(store: OfflineStore, base: String, who: Who): Boolean {
        var allSent = true
        for (item in store.read()) {
            val url = "$base/api/offline/${item.id}"
            if (item.changed > item.sent) {
                val v = item.changed
                val s = send("POST", "$url/state", Offline.stateBody(positionMs = item.positionMs, watched = item.watched), who)
                // Only up to the change that was sent: a later one is still owed.
                if (s in 200..299 || s == 404) store.change(item.id) { it.copy(sent = maxOf(it.sent, v)) }
                else {
                    allSent = false
                    // Not heard: a delete now would lose it for good. Both go at the next try.
                    if (item.removed) continue
                }
            }
            if (item.removed) {
                val s = send("DELETE", url, null, who)
                // 404: Core has forgotten it already. Either way the record's work is done.
                if (s in 200..299 || s == 404) store.update { all -> all.filterNot { it.id == item.id && it.removed } }
                else allSent = false
                continue
            }
            if (item.copied && !item.onDeviceSent) {
                val s = send("POST", "$url/state", Offline.stateBody(onDevice = true), who)
                if (s in 200..299 || s == 404) store.change(item.id) { it.copy(onDeviceSent = true) } else allSent = false
            }
        }
        return allSent && store.read().none { it.removed || it.changed > it.sent || (it.copied && !it.onDeviceSent) }
    }

    /** What one piece did: what Core's answer meant, and the bytes written to the part (fewer than asked: a drop). */
    data class PieceDone(val piece: Offline.Piece, val written: Long)

    /**
     * Asks Core for the piece of [url] that starts where the part [part] ends, and adds it to the part. [knownEtag]:
     * the ETag the part was begun with. [total]: the file's size when known. The bytes written stay even when the
     * connection drops in the middle: the next piece goes on from the part's new end. [stop] is asked between reads
     * (WorkManager stopped the work); [onBytes] hears each read.
     */
    fun fetchPiece(url: String, who: Who, part: File, knownEtag: String?, total: Long?, stop: () -> Boolean, onBytes: (Long) -> Unit): PieceDone {
        val from = if (part.exists()) part.length() else 0L
        var c: HttpURLConnection? = null
        var written = 0L
        return try {
            val conn = open(url, who)
            c = conn
            conn.setRequestProperty("Range", Offline.rangeHeader(from, total))
            // The bytes as they are: no compression, so Content-Length is the bytes written.
            conn.setRequestProperty("Accept-Encoding", "identity")
            val status = conn.responseCode
            val length = conn.getHeaderField("Content-Length")?.trim()?.toLongOrNull()
            val p = Offline.piece(from, status, conn.getHeaderField("Content-Range"), length, conn.getHeaderField("ETag"), knownEtag)
            if (p !is Offline.Piece.Write) return PieceDone(p, 0)
            part.parentFile?.mkdirs()
            try {
                conn.inputStream.use { input ->
                    FileOutputStream(part, true).use { out ->
                        val buf = ByteArray(256 * 1024)
                        while (written < p.length) {
                            if (stop()) break
                            val k = input.read(buf, 0, minOf(buf.size.toLong(), p.length - written).toInt())
                            if (k < 0) break
                            out.write(buf, 0, k)
                            written += k
                            onBytes(written)
                        }
                        out.fd.sync()
                    }
                }
            } catch (e: Exception) {
                // A drop in the middle of the piece: what came stays in the part (fewer bytes than asked tells the caller).
            }
            PieceDone(p, written)
        } catch (e: Exception) {
            // No answer before the piece began: nothing was written.
            PieceDone(Offline.Piece.Fail(0, "no answer: ${e.javaClass.simpleName}"), written)
        } finally {
            c?.disconnect()
        }
    }

    /**
     * Whether the part of [partBytes] bytes is already the whole file ([Offline.wholePart]): only the file's last byte
     * is asked, and nothing is written. [knownEtag]: the mark the part was begun with.
     */
    fun wholePart(url: String, who: Who, partBytes: Long, knownEtag: String?): Offline.Piece {
        if (partBytes <= 0) return Offline.Piece.StartAgain("an empty part")
        var c: HttpURLConnection? = null
        return try {
            val conn = open(url, who)
            c = conn
            conn.setRequestProperty("Range", "bytes=${partBytes - 1}-${partBytes - 1}")
            conn.setRequestProperty("Accept-Encoding", "identity")
            val status = conn.responseCode
            val length = conn.getHeaderField("Content-Length")?.trim()?.toLongOrNull()
            Offline.wholePart(partBytes, status, conn.getHeaderField("Content-Range"), length, conn.getHeaderField("ETag"), knownEtag)
        } catch (e: Exception) {
            Offline.Piece.Fail(0, "no answer: ${e.javaClass.simpleName}")
        } finally {
            c?.disconnect()
        }
    }

    /**
     * A small whole file (a subtitle, the poster) into [dest]: written to a new file first and put in place only when
     * whole, through [transform] (the subtitles become UTF-8). Core's status, 0 for no answer.
     */
    /** [fetchFile]'s answer for a file larger than its cap (nothing written). */
    const val TOO_BIG = -2

    fun fetchFile(url: String, who: Who, dest: File, max: Int = 16 shl 20, transform: (ByteArray) -> ByteArray = { it }): Int {
        var c: HttpURLConnection? = null
        return try {
            val conn = open(url, who)
            c = conn
            val status = conn.responseCode
            if (status != 200) return status
            val bytes = conn.inputStream.use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val k = input.read(buf)
                    if (k < 0) break
                    out.write(buf, 0, k)
                    if (out.size() > max) return TOO_BIG
                }
                out.toByteArray()
            }
            val length = conn.getHeaderField("Content-Length")?.trim()?.toLongOrNull()
            if (length != null && length != bytes.size.toLong()) return 0
            dest.parentFile?.mkdirs()
            val tmp = File(dest.path + ".new")
            tmp.writeBytes(transform(bytes))
            if (!tmp.renameTo(dest)) {
                dest.delete()
                if (!tmp.renameTo(dest)) return 0
            }
            status
        } catch (e: Exception) {
            0
        } finally {
            c?.disconnect()
        }
    }
}
