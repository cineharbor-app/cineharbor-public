package app.cineharbor.android

import java.net.HttpURLConnection
import java.net.URL

/**
 * The requests the phone sends to Core for sound on the phone (PhoneSoundPlayer), kept apart so a plain JVM test sends
 * them for real. No Android class here: the caller gives the sign-in's cookie.
 */
object SoundHttp {
    /** Core's words for an end the phone made itself (core/src/tv/phonesound.ts PhoneEnd). */
    private val WHY = Regex("^[a-z_]{1,30}$")

    /**
     * The body of the phone's stop: "{}" for a plain one, {"why":…} when the phone ended it itself. Never empty: an
     * empty POST is labelled by Android as a form, and Core answered it 415 (Nov 23), so it never heard the end.
     */
    fun stopBody(why: String?): String = if (why != null && WHY.matches(why)) "{\"why\":\"$why\"}" else "{}"

    /** The app's log as the page sends it to Core (`/api/app/log`): the log itself is one JSON text inside. */
    fun logBody(device: String, version: String, logJson: String): String =
        "{\"device\":${jsonString(device)},\"version\":${jsonString(version)},\"log\":${jsonString(logJson)}}"

    /** A text as a JSON string. */
    fun jsonString(s: String): String {
        val b = StringBuilder("\"")
        for (ch in s) {
            when {
                ch == '"' -> b.append("\\\"")
                ch == '\\' -> b.append("\\\\")
                ch == '\n' -> b.append("\\n")
                ch == '\r' -> b.append("\\r")
                ch == '\t' -> b.append("\\t")
                ch < ' ' -> b.append(String.format("\\u%04x", ch.code))
                else -> b.append(ch)
            }
        }
        return b.append('"').toString()
    }

    /** POSTs [body] as JSON with the sign-in's [cookie]: Core's status, or 0 for no answer. Redirects are not followed. */
    fun postJson(url: String, body: String, cookie: String?, timeoutMs: Int = 8_000): Int {
        var c: HttpURLConnection? = null
        return try {
            val conn = URL(url).openConnection() as HttpURLConnection
            c = conn
            val bytes = body.toByteArray(Charsets.UTF_8)
            conn.requestMethod = "POST"
            conn.instanceFollowRedirects = false
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            conn.setFixedLengthStreamingMode(bytes.size)
            cookie?.let { conn.setRequestProperty("Cookie", it) }
            conn.outputStream.use { it.write(bytes) }
            conn.responseCode
        } catch (e: Exception) {
            0
        } finally {
            c?.disconnect()
        }
    }
}
