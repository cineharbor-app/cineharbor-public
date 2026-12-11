package app.cineharbor.android

import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.charset.Charset

/**
 * One film or episode of this phone's offline list ("Offline copies for a flight"): what Core says about it
 * (GET /api/offline) and what the phone keeps about it on its own (the copy, where the owner stopped watching).
 */
data class OfflineItem(
    val id: String,
    /** "movie" or "episode". */
    val kind: String,
    val title: String,
    val showTitle: String? = null,
    val season: Int? = null,
    val episode: Int? = null,
    val durationSec: Long = 0,
    /** A path on the Mac's address (/api/offline/<id>/poster.jpg), or null. */
    val posterUrl: String? = null,
    /** Core's phase, as last heard: asked, preparing, prepared, on_device, watched, failed. */
    val phase: String = "asked",
    /** 0..1 while Core prepares it. */
    val progress: Double = 0.0,
    val sizeBytes: Long? = null,
    /** Core's time of the ask, as Core wrote it (only compared, to copy what was asked first, first). */
    val askedAt: String = "",
    val subtitles: List<OfflineSub> = emptyList(),
    // ---- the phone's own ----
    /** The film and its subtitles are on the phone, whole (the poster is a nicety: copied when it can be). */
    val copied: Boolean = false,
    /** The Mac's mark (ETag) of the file being copied, or copied: a part of another file is never continued. */
    val etag: String? = null,
    val positionMs: Long = 0,
    val watched: Boolean = false,
    /** Counts the phone's changes of position or watched; [sent] is the count Core has heard. */
    val changed: Long = 0,
    val sent: Long = 0,
    /** Core was told the copy is on the phone. */
    val onDeviceSent: Boolean = false,
    /** Deleted on the phone (the files are gone or going); Core is told, then the record goes. */
    val removed: Boolean = false,
    /** The version of each subtitle file on the phone, by language ("" when it came before versions existed). */
    val subsHeld: Map<String, String> = emptyMap(),
    /**
     * The owner tapped "Copy on mobile data" for this item: it may be copied on mobile data (never while roaming). Kept
     * until it is on the phone or the owner stops it.
     */
    val mobileOk: Boolean = false,
    /**
     * The subtitles the owner chose for this item with the player's subtitles button: a language ("he", "en") or "off";
     * null while he chose none for it (then the last choice on this phone, [Offline.subtitleChoice]).
     */
    val subChoice: String? = null,
)

/** A subtitle file of an item: [version] changes when Core's file does (Core 0.9.370+; null from an older Core). */
data class OfflineSub(val lang: String, val url: String, val version: String? = null)

/**
 * Core's list for this phone: the device Core read from the header (null when it read none), the items, and [deleted],
 * the ids of this phone's items Core says were deleted on the page (none from a Core that does not send them).
 */
data class OfflineListed(val deviceId: String?, val items: List<OfflineItem>, val deleted: Set<String> = emptySet())

/**
 * The plain decisions of offline copies, kept apart from the screens and the workers so they can be tested on a
 * computer. As in Rules: nothing from android.* or org.json here (in a plain JVM test they are stubs that throw).
 */
object Offline {
    /** Each request for the film is a piece of 32 MB: it ends well inside the 100 s cut away from home. */
    const val PIECE_BYTES = 32L shl 20
    /** Room the phone keeps free beyond a copy (the design: a margin of 2 GB), so a copy never fills the phone. */
    const val ROOM_MARGIN = 2L shl 30
    /** The share of a film that counts as watched (the credits are not watched). */
    const val WATCHED_SHARE = 0.9
    /** How long the "Undo" bar stays after a delete. */
    const val UNDO_MS = 10_000L
    /** A resume starts a little before the place it stopped, so the sentence cut off is heard again. */
    const val RESUME_BACK_MS = 5_000L
    /** The header that names this phone to Core: each phone has its own list. */
    const val DEVICE_HEADER = "X-CineHarbor-Device"

    // ---------- names that become paths ----------

    private val ID = Regex("^[A-Za-z0-9_-]{1,80}$")
    private val LANG = Regex("^[a-z]{2}$")
    private val DEVICE = Regex("^[0-9a-f]{32}$")
    private val VERSION = Regex("^[A-Za-z0-9]{1,40}$")

    /** A subtitle's version as Core wrote it, or null (anything else is not followed). */
    fun versionOf(v: Any?): String? = (v as? String)?.takeIf { VERSION.matches(it) }

    /** Core's id becomes a folder name on the phone: only plain letters, digits, - and _. */
    fun idOk(id: String?): Boolean = id != null && ID.matches(id)

    fun langOk(lang: String?): Boolean = lang != null && LANG.matches(lang)

    fun deviceIdOk(id: String?): Boolean = id != null && DEVICE.matches(id)

    /** A new id for this phone: 32 hex digits from [random] (16 bytes), made once and kept. */
    fun newDeviceId(random: ByteArray): String = random.take(16).joinToString("") { "%02x".format(it) }

    /**
     * A path Core gave (a subtitle, the poster) is only followed when it is a path on the same address under /api/:
     * the sign-in's cookie must never go to another host.
     */
    fun pathOk(p: String?): Boolean =
        p != null && p.startsWith("/api/") && !p.startsWith("//") && !p.contains("..") && p.none { it.isWhitespace() || it == '\\' }

    // ---------- Core's list ----------

    /** Core's list (GET /api/offline) read from its JSON text; null when it is not Core's list. Items that cannot be used are left out. */
    fun parseList(text: String): OfflineListed? {
        val root = try {
            MiniJson.parse(text)
        } catch (e: Exception) {
            return null
        } as? Map<*, *> ?: return null
        val rawItems = root["items"] as? List<*> ?: return null
        val device = (root["device"] as? Map<*, *>)?.get("id") as? String
        val items = rawItems.mapNotNull { it as? Map<*, *> }.mapNotNull { parseItem(it) }
        val deleted = (root["deleted"] as? List<*>).orEmpty().mapNotNull { (it as? String)?.takeIf { id -> idOk(id) } }.toSet()
        return OfflineListed(device, items, deleted)
    }

    private fun parseItem(m: Map<*, *>): OfflineItem? {
        val id = m["id"] as? String ?: return null
        if (!idOk(id)) return null
        val kind = m["kind"] as? String ?: return null
        if (kind != "movie" && kind != "episode") return null
        val subs = (m["subtitles"] as? List<*>).orEmpty().mapNotNull { s ->
            val sm = s as? Map<*, *> ?: return@mapNotNull null
            val lang = sm["lang"] as? String
            val url = sm["url"] as? String
            if (langOk(lang) && pathOk(url)) OfflineSub(lang!!, url!!, versionOf(sm["version"])) else null
        }
        val phase = m["phase"] as? String ?: "asked"
        return OfflineItem(
            id = id,
            kind = kind,
            title = m["title"] as? String ?: "",
            showTitle = m["showTitle"] as? String,
            season = (m["season"] as? Number)?.toInt(),
            episode = (m["episode"] as? Number)?.toInt(),
            durationSec = (m["durationSec"] as? Number)?.toLong() ?: 0,
            posterUrl = (m["posterUrl"] as? String)?.takeIf { pathOk(it) },
            phase = phase,
            progress = (m["progress"] as? Number)?.toDouble() ?: 0.0,
            sizeBytes = (m["sizeBytes"] as? Number)?.toLong()?.takeIf { it > 0 },
            askedAt = when (val a = m["askedAt"]) {
                is String -> a
                is Number -> a.toLong().toString()
                else -> ""
            },
            subtitles = subs,
            positionMs = (m["positionMs"] as? Number)?.toLong()?.coerceAtLeast(0) ?: 0,
            watched = phase == "watched",
        )
    }

    /** What a good list answer does to the phone's records: the records to keep, and the ids whose files go. */
    data class Merged(val items: List<OfflineItem>, val dropped: List<String>)

    /**
     * Core's list [listed] joined to the phone's [local] records. Core's words (title, phase, size, subtitles) are
     * taken; the phone's own (its copy, its position, its choice of subtitles, a delete Core has not heard yet) are
     * kept: Core's position is what this phone told it, so it is never newer than the phone's.
     *
     * What goes from the phone, and only when [deviceConfirmed] (Core's answer named this phone: it read the header; a
     * list that may be another's, or nobody's, deletes nothing, rule 5):
     *  - a record Core names in [deleted]: deleted on the page. Core keeps a deleted item (three days) to say so.
     *  - a record not copied yet that Core no longer lists: at most a part is on the phone, and with no item at Core it
     *    can never be copied.
     * A copy on the phone that Core merely does not list stays: "could not find out" means "do not". Core's record lost,
     * or begun anew, gives this phone an empty list, and every film taken for the flight was deleted with it (review
     * before release). Such a copy stays until the owner deletes it on the phone.
     */
    fun merge(local: List<OfflineItem>, listed: List<OfflineItem>, deleted: Set<String> = emptySet(), deviceConfirmed: Boolean): Merged {
        val byId = local.associateBy { it.id }
        val listedIds = listed.map { it.id }.toSet()
        val out = ArrayList<OfflineItem>()
        for (s in listed) {
            val l = byId[s.id]
            out += when {
                l == null -> s
                // Deleted on the phone: nothing comes back; Core is told (OfflineWork's report) and then it goes.
                l.removed -> l
                else -> l.copy(
                    kind = s.kind, title = s.title, showTitle = s.showTitle, season = s.season, episode = s.episode,
                    durationSec = s.durationSec, posterUrl = s.posterUrl, phase = s.phase, progress = s.progress,
                    sizeBytes = s.sizeBytes, askedAt = s.askedAt, subtitles = s.subtitles,
                    // Core counts it as on the phone already: nothing more to tell. Core saying "prepared" of a copy the
                    // phone has (deleted on the page and taken again before the phone heard of the delete): told again.
                    onDeviceSent = if (l.copied && s.phase == "prepared") false else l.onDeviceSent || (l.copied && (s.phase == "on_device" || s.phase == "watched")),
                    // Watched on the TV meanwhile: watched here too (nothing to tell Core, it told the phone).
                    watched = l.watched || s.phase == "watched",
                )
            }
        }
        val dropped = ArrayList<String>()
        for (l in local) {
            if (l.id in listedIds) continue
            when {
                // Deleted here, and Core has forgotten it too: nothing left to tell.
                l.removed -> {}
                !deviceConfirmed -> out += l
                l.id in deleted || !l.copied -> dropped += l.id
                else -> out += l
            }
        }
        return Merged(out, dropped)
    }

    /** What to copy now, in order: Core has it ready, it is not on the phone, not deleted; what was asked first, first. */
    fun toCopy(items: List<OfflineItem>, mobile: Boolean): List<OfflineItem> = toCopy(items).filter { !mobile || it.mobileOk }

    /** The offline player's media controls, in order: back 10 s, play or pause, on 30 s, the next episode when there is one. */
    fun controls(playing: Boolean, hasNext: Boolean): List<String> = listOfNotNull("rew", if (playing) "pause" else "play", "ffwd", if (hasNext) "next" else null)

    /** The largest subtitle file taken (a film's whole .srt is 50-150 KB): a larger answer is refused and said. */
    const val SUB_MAX_BYTES = 2 shl 20

    /**
     * The subtitles to fetch now, of the items on the phone: a language the phone does not have, or a newer version
     * than the one it holds (a Hebrew file downloaded or translated on the Mac after the film was copied). Small files:
     * fetched on any network (the owner), the film itself never for this.
     */
    fun subsToFetch(items: List<OfflineItem>, has: (String, String) -> Boolean): List<Pair<OfflineItem, OfflineSub>> =
        items.filter { it.copied && !it.removed }.flatMap { i ->
            i.subtitles.filter { s -> !has(i.id, s.lang) || (s.version != null && i.subsHeld[s.lang] != s.version) }.map { i to it }
        }

    fun toCopy(items: List<OfflineItem>): List<OfflineItem> =
        items.filter { it.phase == "prepared" && !it.copied && !it.removed }
            .sortedWith(compareBy<OfflineItem>({ it.askedAt.length }, { it.askedAt }, { it.showTitle ?: "" }, { it.season ?: 0 }, { it.episode ?: 0 }))

    // ---------- copying in pieces ----------

    /** The Range header of the piece that starts at [from] (the end capped at the file's end when known). */
    fun rangeHeader(from: Long, total: Long?): String {
        val end = from + PIECE_BYTES - 1
        return "bytes=$from-${if (total != null && total > 0) minOf(end, total - 1) else end}"
    }

    data class ContentRange(val start: Long, val end: Long, val total: Long)

    /** "bytes 0-33554431/1234567890" → its numbers; null for anything else (an unknown total, a star, included). */
    fun contentRange(h: String?): ContentRange? {
        val m = Regex("^bytes (\\d+)-(\\d+)/(\\d+)$").find(h?.trim() ?: return null) ?: return null
        val (a, b, t) = m.destructured
        val r = ContentRange(a.toLongOrNull() ?: return null, b.toLongOrNull() ?: return null, t.toLongOrNull() ?: return null)
        return if (r.start <= r.end && r.end < r.total) r else null
    }

    /** What the answer to one piece means. */
    sealed class Piece {
        /** Write [length] bytes from [start] (the place asked); the whole file is [total] bytes, marked [etag]. */
        data class Write(val start: Long, val length: Long, val total: Long, val etag: String?) : Piece()
        /** The part on the phone is not a part of the Mac's file now: begin the file again. */
        data class StartAgain(val why: String) : Piece()
        /** Not now: [status] 0 for no answer. The part stays for the next try. */
        data class Fail(val status: Int, val why: String) : Piece()
    }

    /**
     * The answer to a piece asked from [from]: its [status], Content-Range, Content-Length and ETag, and the ETag
     * the part was begun with ([knownEtag], null for a new file). Another ETag means the Mac made a new copy (the
     * library's file was replaced): the part belongs to the old one.
     */
    fun piece(from: Long, status: Int, range: String?, length: Long?, etag: String?, knownEtag: String?): Piece {
        if (status == 206 || status == 200) {
            if (knownEtag != null && etag != null && !sameEtag(etag, knownEtag)) return Piece.StartAgain("the Mac's copy changed")
        }
        return when (status) {
            206 -> {
                val r = contentRange(range) ?: return Piece.Fail(status, "no readable Content-Range")
                if (r.start != from) return if (from > 0) Piece.StartAgain("the Mac sent another place") else Piece.Fail(status, "the Mac sent another place")
                val n = r.end - r.start + 1
                if (length != null && length >= 0 && length != n) return Piece.Fail(status, "Content-Length does not match Content-Range")
                Piece.Write(from, n, r.total, etag)
            }
            // The whole file: fine for a new one (a small film), not as the rest of a part.
            200 -> when {
                from > 0 -> Piece.StartAgain("the Mac sent the whole file")
                length == null || length <= 0 -> Piece.Fail(status, "no Content-Length")
                else -> Piece.Write(0, length, length, etag)
            }
            // The part is longer than the Mac's file: not a part of it.
            416 -> Piece.StartAgain("the part on the phone is longer than the Mac's file")
            else -> Piece.Fail(status, if (status == 0) "no answer" else "status $status")
        }
    }

    /**
     * The same mark of the Mac's file: a proxy on the way (Cloudflare, away from home) may hand Core's ETag on as a weak
     * one (W/"…"), while at home it comes as Core wrote it. The same file either way: not a reason to begin again.
     */
    fun sameEtag(a: String, b: String): Boolean = a.removePrefix("W/") == b.removePrefix("W/")

    /**
     * Where a copy goes on from: the bytes already on the phone ([partBytes]), but only for a part whose ETag was
     * kept ([savedEtag]) and that is not longer than the file; otherwise from the start.
     */
    fun resumeFrom(partBytes: Long, savedEtag: String?, sizeBytes: Long?): Long = when {
        partBytes <= 0 -> 0
        savedEtag == null -> 0
        sizeBytes != null && partBytes > sizeBytes -> 0
        else -> partBytes
    }

    /** Room for the rest of a copy ([needBytes]) on a phone with [freeBytes] free, keeping the margin. */
    fun hasRoom(needBytes: Long, freeBytes: Long): Boolean = freeBytes - maxOf(0, needBytes) >= ROOM_MARGIN

    /**
     * A part as long as the Mac's file (the run was stopped between its last piece and the rename): Core is asked for
     * the file's last byte only ([OfflineHttp.wholePart]), and its answer here says whether the part is that file. A
     * [Piece.Write] of that byte, of a file of [partBytes] bytes: whole, finish it. The part used to be asked for its
     * next piece, past the end: 416, and it began again from zero.
     */
    fun wholePart(partBytes: Long, status: Int, range: String?, length: Long?, etag: String?, knownEtag: String?): Piece {
        if (partBytes <= 0) return Piece.StartAgain("an empty part")
        // A server that sends the whole file for a range: whole when it is the same size and the same mark.
        if (status == 200 && length == partBytes && (etag == null || knownEtag == null || sameEtag(etag, knownEtag))) return Piece.Write(0, partBytes, partBytes, etag)
        return when (val p = piece(partBytes - 1, status, range, length, etag, knownEtag)) {
            is Piece.Write -> if (p.total == partBytes && p.length == 1L) p else Piece.StartAgain("the Mac's file is another size")
            else -> p
        }
    }

    /**
     * The owner's rule: never over mobile data. A network may carry a copy when Android says it is not metered and it
     * is not a mobile network (a 5G plan can be marked not metered: still mobile data, so never).
     */
    fun mayCopyOn(hasNetwork: Boolean, unmetered: Boolean, cellular: Boolean = false): Boolean = hasNetwork && unmetered && !cellular

    /**
     * One network as the copying sees it: [key] is Android's Network (any object in a test), [transport] wifi, ethernet,
     * cellular or other; [roaming]: Android does not say NOT_ROAMING of it.
     */
    data class NetLook(val key: Any, val transport: String, val unmetered: Boolean, val roaming: Boolean = false)

    /**
     * The one exception to "never on mobile data" (the owner, 2 December 2026): an item he tapped "Copy on mobile data"
     * for may be copied on any network that is not roaming. Never while roaming, even when allowed.
     */
    fun mayCopyOnMobile(n: NetLook?): Boolean = n != null && !n.roaming

    /** The network a run the owner allowed on mobile data uses: the one WorkManager named, else the active one; neither roaming. */
    fun pickMobileNetwork(fromWork: NetLook?, active: NetLook?): NetLook? = when {
        mayCopyOnMobile(fromWork) -> fromWork
        mayCopyOnMobile(active) -> active
        else -> null
    }

    private fun allowed(n: NetLook?): Boolean = n != null && mayCopyOn(true, n.unmetered, n.transport == "cellular")

    /**
     * The network a copying run uses: the one WorkManager met the Wi-Fi constraint on ([fromWork]); when it named none,
     * the phone's active network, if it may carry a copy; else any Wi-Fi or wired network that may.
     *
     * WorkManager names the network only when Android's job scheduler started the run. When the app is open, WorkManager
     * often starts the run itself, at once, and names none: that run used to find "no network", stop and wait for its
     * backoff (1, 2, 4 minutes...). That is how "Copy now" at 03:42 copied nothing until 03:49 (2 December 2026).
     */
    fun pickCopyNetwork(fromWork: NetLook?, active: NetLook?, others: List<NetLook>): NetLook? = when {
        allowed(fromWork) -> fromWork
        allowed(active) -> active
        else -> others.firstOrNull { allowed(it) && (it.transport == "wifi" || it.transport == "ethernet") }
    }

    /**
     * How a new run is put in WorkManager's line ("Copy now", a look again): one waiting (for its backoff, or for Wi-Fi)
     * is replaced, so the new one starts now; one running is not stopped in the middle of a film, the new one runs right
     * after it (APPEND_OR_REPLACE). KEEP used to drop "Copy now" while a run waited for its backoff.
     */
    fun queuePolicy(states: List<String>): String = if ("RUNNING" in states) "APPEND_OR_REPLACE" else "REPLACE"

    /** While the Mac prepares what was asked, the phone looks again every minute, for 2 hours after the ask at most. */
    const val LOOK_AGAIN_MS = 60_000L
    const val LOOK_AGAIN_FOR_MS = 2 * 60 * 60_000L

    /**
     * When to look at the Mac's list again ([LOOK_AGAIN_MS]), or null: something asked is still being prepared (not
     * copied, not deleted) and the last ask ([askedAt]) is less than 2 hours old. Each item is copied as soon as it is
     * ready, not when the whole ask is. After the 2 hours, the 6-hour look (or the next ask) takes over.
     */
    fun lookAgainIn(items: List<OfflineItem>, askedAt: Long?, now: Long): Long? {
        if (askedAt == null || now - askedAt >= LOOK_AGAIN_FOR_MS || now < askedAt - 60_000) return null
        val onTheWay = items.any { !it.removed && !it.copied && (it.phase == "asked" || it.phase == "preparing") }
        return if (onTheWay) LOOK_AGAIN_MS else null
    }

    /** The items whose poster is not on the phone yet (fetched as soon as an item is listed, not when its film is). */
    fun postersWanted(items: List<OfflineItem>, has: (String) -> Boolean): List<OfflineItem> =
        items.filter { !it.removed && pathOk(it.posterUrl) && !has(it.id) }

    // ---------- the copy runs, for the screens and for Core's report ----------

    /** One step of a run: [step] list, network, poster, copy, subtitles, report; [item] Core's id; [error] a plain message. */
    data class RunStep(val step: String, val ok: Boolean, val status: Int? = null, val ms: Long? = null, val item: String? = null, val error: String? = null)

    /**
     * One copying run: when it began, what started it, the network (wifi, ethernet, cellular, none), the address (home,
     * outside, none), each step, and why it stopped ([end], one of [ENDS]). Never a title, an address or a path.
     */
    data class RunLog(val at: Long, val ms: Long, val trigger: String, val net: String, val via: String, val end: String, val copied: Int, val steps: List<RunStep>)

    /** Why a run stopped. The first four are no failure. */
    val ENDS_OK = setOf("copied", "nothing_to_copy", "busy", "paused")
    val ENDS = ENDS_OK + setOf("no_wifi", "no_address", "old_core", "sign_in", "list_failed", "no_room", "copy_failed", "stopped", "error", "roaming")

    /** The runs kept on the phone (and sent to Core). */
    const val RUNS_KEPT = 20

    fun keepRuns(runs: List<RunLog>, add: RunLog): List<RunLog> = (runs + add).takeLast(RUNS_KEPT)

    /** An exception in plain words for the log: its class and message, with no address, host, quoted word or path. */
    fun plainError(e: Throwable): String = plainText("${e.javaClass.simpleName}${e.message?.let { ": $it" } ?: ""}")

    fun plainText(s: String): String = s
        .replace(Regex("[a-zA-Z][a-zA-Z0-9+.-]*://\\S+"), "<address>")
        .replace(Regex("\"[^\"]*\""), "\"…\"")
        .replace(Regex("(^|\\s)/\\S.*$"), "$1<path>")
        .replace(Regex("\\b(?:[a-z0-9-]+\\.)+[a-z]{2,}\\b")) { m -> if (Regex("^(java|javax|android|kotlin)\\b").containsMatchIn(m.value)) m.value else "<host>" }
        .replace(Regex("\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b"), "<ip>")
        .take(160)

    private fun js(s: String?) = if (s == null) "null" else SoundHttp.jsonString(s)

    fun runJson(r: RunLog): String = buildString {
        append("{\"at\":").append(r.at).append(",\"ms\":").append(r.ms)
        append(",\"trigger\":").append(js(r.trigger)).append(",\"net\":").append(js(r.net)).append(",\"via\":").append(js(r.via))
        append(",\"end\":").append(js(r.end)).append(",\"copied\":").append(r.copied)
        append(",\"steps\":").append(r.steps.joinToString(",", "[", "]") { st ->
            buildString {
                append("{\"step\":").append(js(st.step)).append(",\"ok\":").append(st.ok)
                st.status?.let { append(",\"status\":").append(it) }
                st.ms?.let { append(",\"ms\":").append(it) }
                st.item?.let { append(",\"item\":").append(js(it)) }
                st.error?.let { append(",\"error\":").append(js(it)) }
                append("}")
            }
        })
        append("}")
    }

    fun runsJson(runs: List<RunLog>): String = runs.joinToString(",", "[", "]") { runJson(it) }

    /** The runs read back (the phone's file); a broken one is left out. */
    fun parseRuns(text: String): List<RunLog> {
        val list = try { MiniJson.parse(text) as? List<*> } catch (e: Exception) { null } ?: return emptyList()
        return list.mapNotNull { x ->
            val m = x as? Map<*, *> ?: return@mapNotNull null
            RunLog(
                at = (m["at"] as? Number)?.toLong() ?: return@mapNotNull null,
                ms = (m["ms"] as? Number)?.toLong() ?: 0,
                trigger = m["trigger"] as? String ?: "unknown",
                net = m["net"] as? String ?: "unknown",
                via = m["via"] as? String ?: "unknown",
                end = m["end"] as? String ?: "unknown",
                copied = (m["copied"] as? Number)?.toInt() ?: 0,
                steps = (m["steps"] as? List<*>).orEmpty().mapNotNull { y ->
                    val sm = y as? Map<*, *> ?: return@mapNotNull null
                    RunStep(
                        step = sm["step"] as? String ?: "unknown", ok = sm["ok"] == true,
                        status = (sm["status"] as? Number)?.toInt(), ms = (sm["ms"] as? Number)?.toLong(),
                        item = sm["item"] as? String, error = sm["error"] as? String,
                    )
                },
            )
        }
    }

    /** What Core is sent (POST /api/offline/phone-log): the whole list each time, so a repeated send is no harm. */
    fun phoneLogBody(runs: List<RunLog>, app: String): String = "{\"app\":${js(app)},\"runs\":${runsJson(runs)}}"

    /**
     * The page's look at the copying now (the app's offlineStatus): a run under way and its item and share, and the
     * last run. JSON, read by web/src/flight.ts.
     */
    fun statusJson(running: Boolean, item: String?, share: Double?, last: RunLog?, net: String? = null): String = buildString {
        append("{\"running\":").append(running)
        // The phone's network now (wifi, cellular, roaming, none, other): the page offers "Copy on mobile data" on cellular.
        if (net != null) append(",\"net\":").append(js(net))
        append(",\"item\":").append(js(item))
        append(",\"share\":").append(share?.takeIf { it.isFinite() }?.let { String.format(java.util.Locale.US, "%.3f", it) } ?: "null")
        append(",\"last\":").append(last?.let { "{\"at\":${it.at},\"end\":${js(it.end)},\"copied\":${it.copied}}" } ?: "null")
        append("}")
    }

    /** "Copied 3 just now": a run that copied, ended within [JUST_NOW_MS]. */
    const val JUST_NOW_MS = 2 * 60_000L

    fun copiedJustNow(last: RunLog?, now: Long): Int = if (last != null && last.end == "copied" && last.copied > 0 && now - (last.at + last.ms) in 0..JUST_NOW_MS) last.copied else 0

    /** A part of [partBytes] is the whole file of [total] bytes. */
    fun complete(partBytes: Long, total: Long?): Boolean = total != null && total > 0 && partBytes == total

    /**
     * A subtitle file as UTF-8. Bazarr writes UTF-8, but an older Hebrew .srt is often Windows-1255, which the player
     * would show as signs: such a file is read as Windows-1255 and written back as UTF-8. A UTF-8 mark at the start goes.
     */
    fun srtUtf8(bytes: ByteArray): ByteArray {
        var b = bytes
        if (b.size >= 3 && b[0] == 0xEF.toByte() && b[1] == 0xBB.toByte() && b[2] == 0xBF.toByte()) b = b.copyOfRange(3, b.size)
        val utf8 = Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
        return try {
            utf8.decode(ByteBuffer.wrap(b))
            b
        } catch (e: Exception) {
            val cs = try { Charset.forName("windows-1255") } catch (x: Exception) { Charsets.ISO_8859_1 }
            String(b, cs).toByteArray(Charsets.UTF_8)
        }
    }

    // ---------- watching ----------

    /** Watched: 90 % of the film or more (the credits are rarely watched). */
    fun isWatched(positionMs: Long, durationMs: Long): Boolean = durationMs > 0 && positionMs >= durationMs * WATCHED_SHARE

    /**
     * Where play starts: where it stopped (a few seconds before), or the start when it stopped at the end (the credits,
     * or the film ended: [withPosition] keeps 0 then) or had barely begun. Only the place decides: "watched" is for the
     * list and for Core. It used to send every viewing after the first whole one back to the start, for ever (watched
     * once stays watched), though the new place was kept (the owner, 9 December 2026).
     */
    fun startAt(positionMs: Long, durationMs: Long): Long = when {
        isWatched(positionMs, durationMs) -> 0
        positionMs <= RESUME_BACK_MS * 2 -> 0
        else -> positionMs - RESUME_BACK_MS
    }

    /**
     * What plays after a tap on [current]: it, then the episodes of the same show that are on the phone and come after
     * it (season, then episode), so the player goes on to the next episode at the end (its Next button too).
     */
    fun playlist(current: OfflineItem, items: List<OfflineItem>): List<OfflineItem> {
        if (current.kind != "episode" || current.showTitle == null) return listOf(current)
        val after = items.filter {
            it.id != current.id && it.kind == "episode" && it.copied && !it.removed && it.showTitle == current.showTitle &&
                compareValuesBy(it, current, { e -> e.season ?: 0 }, { e -> e.episode ?: 0 }) > 0
        }.sortedWith(compareBy({ it.season ?: 0 }, { it.episode ?: 0 }))
        return listOf(current) + after
    }

    /** The next episode on the phone after [current], or null. */
    fun nextEpisode(current: OfflineItem, items: List<OfflineItem>): OfflineItem? = playlist(current, items).getOrNull(1)

    /**
     * The phone's new position for an item: it changes the count Core has not heard ([OfflineItem.changed]) only when
     * something changed. Watched once stays watched (a look back at a scene does not undo it).
     */
    fun withPosition(item: OfflineItem, positionMs: Long, durationMs: Long, ended: Boolean = false): OfflineItem {
        val watched = item.watched || ended || isWatched(positionMs, durationMs)
        val pos = if (ended) 0 else positionMs.coerceAtLeast(0)
        if (pos == item.positionMs && watched == item.watched) return item
        return item.copy(positionMs = pos, watched = watched, changed = item.changed + 1)
    }

    // ---------- the subtitles the owner chose ----------

    /** The choice "no subtitles". */
    const val SUBS_OFF = "off"

    private val SUB_LANG = Regex("^[a-z]{2,3}$")

    /** A choice of subtitles as the phone keeps it: "off" or a language's short code. Anything else is no choice. */
    fun subChoiceOk(c: String?): Boolean = c != null && (c == SUBS_OFF || SUB_LANG.matches(c))

    /**
     * The language of a subtitle track as the phone keeps it: the short code, without a region ("en-US"), Hebrew by its
     * one name ("iw" is its old code), the two languages of the copies also by their three letters. Null for a track
     * that names no language.
     */
    private fun subLang(language: String?): String? {
        val l = language?.trim()?.lowercase(java.util.Locale.US)?.substringBefore('-')?.substringBefore('_') ?: return null
        return when {
            l == "iw" || l == "heb" -> "he"
            l == "eng" -> "en"
            l == "und" || l == SUBS_OFF || !SUB_LANG.matches(l) -> null
            else -> l
        }
    }

    /**
     * What a tap in the player's subtitles menu chose. [off]: the text is turned off; [picked]: one track is chosen, and
     * [language] is its language. The menu has only "None" and the tracks, so a change with no track chosen is "None".
     * Null: a track with no language, which cannot be asked for again by language, so it is not remembered.
     */
    fun subtitlePicked(off: Boolean, picked: Boolean, language: String?): String? = when {
        off || !picked -> SUBS_OFF
        else -> subLang(language)
    }

    /**
     * The subtitles an item starts with: its own choice, else the last choice made on this phone ([last]), else null:
     * nothing was ever chosen (Hebrew when there is some, else English).
     */
    fun subtitleChoice(item: OfflineItem?, last: String?): String? =
        item?.subChoice?.takeIf { subChoiceOk(it) } ?: last?.takeIf { subChoiceOk(it) }

    /**
     * The languages the player is asked for, in order, for a [choice]; null for "off". The chosen one first, then
     * Hebrew and English: an episode that has no subtitles in the chosen language shows what it has.
     */
    fun subtitleLanguages(choice: String?): List<String>? = when {
        choice == SUBS_OFF -> null
        choice != null && subChoiceOk(choice) -> (listOf(choice) + listOf("he", "en")).distinct()
        else -> listOf("he", "en")
    }

    /** The item with the owner's choice of subtitles. The phone's own: nothing is owed to Core for it. */
    fun withSubChoice(item: OfflineItem, choice: String): OfflineItem =
        if (!subChoiceOk(choice) || item.subChoice == choice) item else item.copy(subChoice = choice)

    /** The phone's report to Core (POST /api/offline/:id/state). */
    fun stateBody(onDevice: Boolean = false, positionMs: Long? = null, watched: Boolean = false): String {
        val parts = ArrayList<String>()
        if (onDevice) parts += "\"onDevice\":true"
        if (positionMs != null) parts += "\"positionMs\":${positionMs.coerceAtLeast(0)}"
        if (watched) parts += "\"watched\":true"
        return parts.joinToString(",", "{", "}")
    }

    // ---------- the "On the phone" screen ----------

    /** The ids "Delete what was watched" takes. */
    fun watchedIds(items: List<OfflineItem>): Set<String> = items.filter { !it.removed && it.watched }.map { it.id }.toSet()

    /** The ids "Delete all" takes. */
    fun allIds(items: List<OfflineItem>): Set<String> = items.filter { !it.removed }.map { it.id }.toSet()

    /** A delete that waits for its 10 s of Undo: [ids], done at [dueAt] unless undone. */
    data class PendingDelete(val ids: Set<String>, val dueAt: Long)

    /** A new delete while one waits: the one waiting is done now ([doNow]), the new one waits its own 10 s. */
    data class DeleteStep(val doNow: Set<String>, val pending: PendingDelete?)

    fun deleteTapped(waiting: PendingDelete?, ids: Set<String>, now: Long): DeleteStep {
        if (ids.isEmpty()) return DeleteStep(emptySet(), waiting)
        return DeleteStep(waiting?.ids.orEmpty(), PendingDelete(ids, now + UNDO_MS))
    }

    /** The list as the screen shows it: what was deleted (also while its Undo waits) is not shown. */
    fun shown(items: List<OfflineItem>, waiting: PendingDelete?): List<OfflineItem> =
        items.filter { !it.removed && (waiting == null || it.id !in waiting.ids) }

    /** What a line of the screen says about an item. */
    enum class RowState { ON_PHONE, WATCHED, COPYING, WAITING_WIFI, PREPARING, FAILED }

    /** [partBytes]: the part of it on the phone now (a copy that has begun). */
    fun rowState(item: OfflineItem, partBytes: Long): RowState = when {
        item.copied && item.watched -> RowState.WATCHED
        item.copied -> RowState.ON_PHONE
        item.phase == "failed" -> RowState.FAILED
        item.phase == "prepared" && partBytes > 0 -> RowState.COPYING
        item.phase == "prepared" -> RowState.WAITING_WIFI
        else -> RowState.PREPARING
    }

    /** The share of a copy on the phone (0..1), or null when the size is not known. */
    fun copiedShare(partBytes: Long, sizeBytes: Long?): Double? =
        if (sizeBytes == null || sizeBytes <= 0) null else (partBytes.toDouble() / sizeBytes).coerceIn(0.0, 1.0)

    /** The share watched (0..1) for the bar under a title. */
    fun watchedShare(item: OfflineItem): Double = when {
        item.watched -> 1.0
        item.durationSec <= 0 -> 0.0
        else -> (item.positionMs.toDouble() / (item.durationSec * 1000)).coerceIn(0.0, 1.0)
    }

    /** "S1 E2" for an episode, "" for a film; kept left to right inside Hebrew (marks around it). */
    fun episodeCode(season: Int?, episode: Int?): String = when {
        season != null && episode != null -> "‎S$season E$episode‎"
        episode != null -> "‎E$episode‎"
        else -> ""
    }

    /** A size in plain words: "2.4 GB", "350 MB" (left to right inside Hebrew). */
    fun sizeText(bytes: Long): String {
        val gb = bytes / 1_073_741_824.0
        val s = if (gb >= 1) String.format(java.util.Locale.US, "%.1f GB", gb) else String.format(java.util.Locale.US, "%d MB", Math.round(bytes / 1_048_576.0))
        return "‎$s‎"
    }

    // ---------- the start with no connection ----------

    /**
     * The app starts and the phone has no working connection (none, or one that does not reach the internet, as on a
     * plane): with copies on the phone it opens straight to them, since the page cannot load.
     */
    fun openAtStart(connected: Boolean, copiesOnPhone: Int): Boolean = !connected && copiesOnPhone > 0

    /** The Mac does not answer: the copies open by themselves once a run (then the "On the phone" button stays). */
    fun openWhenNotAnswering(openedBefore: Boolean, copiesOnPhone: Int): Boolean = !openedBefore && copiesOnPhone > 0
}

/**
 * A small JSON reader (objects, arrays, strings, numbers, true, false, null) for Core's offline list and the phone's own
 * index: org.json is an empty stub in plain JVM tests, and these must be tested. Objects become Maps, arrays Lists,
 * numbers Long (or Double with a point or an exponent).
 */
object MiniJson {
    fun parse(text: String): Any? {
        val p = P(text)
        p.space()
        val v = p.value()
        p.space()
        if (p.i != text.length) throw IllegalArgumentException("text after the value at ${p.i}")
        return v
    }

    private class P(val s: String) {
        var i = 0

        fun space() {
            while (i < s.length && s[i].isWhitespace()) i++
        }

        fun value(): Any? {
            if (i >= s.length) throw IllegalArgumentException("end of text")
            return when (val c = s[i]) {
                '{' -> obj()
                '[' -> arr()
                '"' -> str()
                't' -> word("true", true)
                'f' -> word("false", false)
                'n' -> word("null", null)
                else -> if (c == '-' || c.isDigit()) num() else throw IllegalArgumentException("unexpected '$c' at $i")
            }
        }

        fun word(w: String, v: Any?): Any? {
            if (!s.startsWith(w, i)) throw IllegalArgumentException("unexpected word at $i")
            i += w.length
            return v
        }

        fun obj(): Map<String, Any?> {
            val m = LinkedHashMap<String, Any?>()
            i++
            space()
            if (i < s.length && s[i] == '}') {
                i++
                return m
            }
            while (true) {
                space()
                if (i >= s.length || s[i] != '"') throw IllegalArgumentException("a name expected at $i")
                val k = str()
                space()
                if (i >= s.length || s[i] != ':') throw IllegalArgumentException("':' expected at $i")
                i++
                space()
                m[k] = value()
                space()
                if (i >= s.length) throw IllegalArgumentException("end of text in an object")
                if (s[i] == ',') { i++; continue }
                if (s[i] == '}') { i++; return m }
                throw IllegalArgumentException("',' or '}' expected at $i")
            }
        }

        fun arr(): List<Any?> {
            val a = ArrayList<Any?>()
            i++
            space()
            if (i < s.length && s[i] == ']') {
                i++
                return a
            }
            while (true) {
                space()
                a += value()
                space()
                if (i >= s.length) throw IllegalArgumentException("end of text in a list")
                if (s[i] == ',') { i++; continue }
                if (s[i] == ']') { i++; return a }
                throw IllegalArgumentException("',' or ']' expected at $i")
            }
        }

        fun str(): String {
            val b = StringBuilder()
            i++
            while (true) {
                if (i >= s.length) throw IllegalArgumentException("end of text in a string")
                val c = s[i++]
                when {
                    c == '"' -> return b.toString()
                    c == '\\' -> {
                        if (i >= s.length) throw IllegalArgumentException("end of text in a string")
                        when (val e = s[i++]) {
                            '"' -> b.append('"')
                            '\\' -> b.append('\\')
                            '/' -> b.append('/')
                            'b' -> b.append('\b')
                            'f' -> b.append('\u000C')
                            'n' -> b.append('\n')
                            'r' -> b.append('\r')
                            't' -> b.append('\t')
                            'u' -> {
                                if (i + 4 > s.length) throw IllegalArgumentException("short \\u at $i")
                                b.append(s.substring(i, i + 4).toInt(16).toChar())
                                i += 4
                            }
                            else -> throw IllegalArgumentException("unknown escape \\$e")
                        }
                    }
                    else -> b.append(c)
                }
            }
        }

        fun num(): Any {
            val start = i
            if (s[i] == '-') i++
            while (i < s.length && (s[i].isDigit() || s[i] in ".eE+-")) i++
            val t = s.substring(start, i)
            return if (t.any { it == '.' || it == 'e' || it == 'E' }) t.toDouble() else t.toLongOrNull() ?: t.toDouble()
        }
    }
}
