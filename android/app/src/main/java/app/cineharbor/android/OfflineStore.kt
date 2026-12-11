package app.cineharbor.android

import java.io.File

/**
 * The phone's offline copies, in the app's own folder (no storage permission; gone with the app):
 *
 *     <dir>/index.json          the records (OfflineItem), the one place the phone keeps what it knows
 *     <dir>/runs.json           the last copying runs (Offline.RunLog), for the screens and Core's report
 *     <dir>/subtitles.txt       the last choice of subtitles made in the player ("he", "en", "off"), for the next film
 *     <dir>/<id>/video.ts.part  a copy on its way (its length is how far it got: a copy goes on from there)
 *     <dir>/<id>/video.ts       the whole film, once its size matched the Mac's
 *     <dir>/<id>/sub-he.srt     subtitles (UTF-8), sub-en.srt
 *     <dir>/<id>/poster.jpg
 *
 * The screen (main thread) and the workers (their own threads) share it: every change is read, changed and written
 * under one lock (rule 3: a change is made to what is there now, not to what was read before a wait), and written to a
 * new file first, then put in place, so a phone that dies in the middle keeps the old index whole.
 * Plain java.io only, so it is tested on a computer.
 */
class OfflineStore(val dir: File) {
    private val index = File(dir, "index.json")
    private val runsFile = File(dir, "runs.json")
    private val subsFile = File(dir, "subtitles.txt")

    /** The last copying runs, oldest first (none when the file is missing or broken: they are only a log). */
    fun runs(): List<Offline.RunLog> = synchronized(LOCK) {
        try { if (runsFile.exists()) Offline.parseRuns(runsFile.readText()) else emptyList() } catch (e: Exception) { emptyList() }
    }

    /** Adds a run (the last [Offline.RUNS_KEPT] are kept). */
    fun addRun(r: Offline.RunLog): List<Offline.RunLog> = synchronized(LOCK) {
        val next = Offline.keepRuns(runs(), r)
        try {
            dir.mkdirs()
            val tmp = File(dir, "runs.json.new")
            tmp.writeText(Offline.runsJson(next))
            if (!tmp.renameTo(runsFile)) {
                runsFile.delete()
                tmp.renameTo(runsFile)
            }
        } catch (e: Exception) {
            // Only a log: a phone short of room still copies (or says it has no room).
        }
        next
    }

    fun lastRun(): Offline.RunLog? = runs().lastOrNull()

    /**
     * The last choice of subtitles the owner made in the player on this phone, or null (none yet; a missing or broken
     * file): what an item with no choice of its own starts with ([Offline.subtitleChoice]).
     */
    fun lastSubChoice(): String? = synchronized(LOCK) {
        try { if (subsFile.exists()) subsFile.readText().trim().takeIf { Offline.subChoiceOk(it) } else null } catch (e: Exception) { null }
    }

    /** Keeps the choice just made (only a real choice: [Offline.subChoiceOk]). */
    fun setLastSubChoice(choice: String) = synchronized(LOCK) {
        if (!Offline.subChoiceOk(choice)) return@synchronized
        try {
            dir.mkdirs()
            val tmp = File(dir, "subtitles.txt.new")
            tmp.writeText(choice)
            if (!tmp.renameTo(subsFile)) {
                subsFile.delete()
                tmp.renameTo(subsFile)
            }
        } catch (e: Exception) {
            // Not kept (a phone with no room): this film still has its own choice in its record.
        }
    }

    fun read(): List<OfflineItem> = synchronized(LOCK) { load() }

    fun get(id: String): OfflineItem? = read().firstOrNull { it.id == id }

    /** Changes the records with [change] under the lock, and writes them. Returns what was written. */
    fun update(change: (List<OfflineItem>) -> List<OfflineItem>): List<OfflineItem> = synchronized(LOCK) {
        val now = load()
        val next = change(now)
        if (next != now) save(next)
        next
    }

    /** Changes the one record [id], if it is there. */
    fun change(id: String, f: (OfflineItem) -> OfflineItem): OfflineItem? {
        var out: OfflineItem? = null
        update { all -> all.map { if (it.id == id) f(it).also { n -> out = n } else it } }
        return out
    }

    fun folder(id: String): File {
        // Core's id becomes a folder name: never one that is not plain (Offline.idOk), so never a path elsewhere.
        require(Offline.idOk(id)) { "not a plain id" }
        return File(dir, id)
    }

    fun video(id: String) = File(folder(id), "video.ts")
    fun part(id: String) = File(folder(id), "video.ts.part")
    fun sub(id: String, lang: String): File {
        require(Offline.langOk(lang)) { "not a language" }
        return File(folder(id), "sub-$lang.srt")
    }
    fun poster(id: String) = File(folder(id), "poster.jpg")

    /** The bytes of a copy on its way (0 for none). */
    fun partBytes(id: String): Long = if (Offline.idOk(id)) part(id).length() else 0L

    /** The space the copies take on the phone. */
    fun bytesUsed(): Long = dir.walkBottomUp().filter { it.isFile }.sumOf { it.length() }

    /** The files of one item go (its folder, named by its plain id only). */
    fun deleteFiles(id: String) {
        if (!Offline.idOk(id)) return
        folder(id).deleteRecursively()
    }

    private fun load(): List<OfflineItem> {
        if (!index.exists()) return emptyList()
        val list = try {
            MiniJson.parse(index.readText()) as? List<*>
        } catch (e: Exception) {
            null
        } ?: return emptyList()
        return list.mapNotNull { (it as? Map<*, *>)?.let(::fromMap) }
    }

    private fun save(items: List<OfflineItem>) {
        dir.mkdirs()
        val tmp = File(dir, "index.json.new")
        tmp.writeText(items.joinToString(",\n", "[\n", "\n]") { toJson(it) })
        if (!tmp.renameTo(index)) {
            index.delete()
            if (!tmp.renameTo(index)) throw java.io.IOException("the offline index could not be written")
        }
    }

    /** Told that a subtitle of an item was just fetched onto the phone, new or changed (OfflinePlayerActivity listens). */
    fun interface SubtitleListener {
        fun fetched(id: String, lang: String)
    }

    companion object {
        /** One lock for every store of the process: the screen and the workers each make their own OfflineStore. */
        private val LOCK = Any()

        /**
         * Who wants to know at once that a subtitle was fetched: the open player (3 December 2026: a subtitle that came
         * while a film played showed only the next time it was opened). In this process only, nothing on the disk is
         * watched; told from the worker's thread that fetched it, once the file is in place and held.
         */
        private val subListeners = java.util.concurrent.CopyOnWriteArrayList<SubtitleListener>()

        fun listen(l: SubtitleListener) {
            subListeners.addIfAbsent(l)
        }

        fun unlisten(l: SubtitleListener) {
            subListeners.remove(l)
        }

        /** Tells every listener; one that fails (a player that is closing) stops neither the others nor the fetch. */
        fun subtitleFetched(id: String, lang: String) {
            for (l in subListeners) {
                try {
                    l.fetched(id, lang)
                } catch (e: Exception) {
                    // Only the open player's news: the subtitle is on the phone all the same.
                }
            }
        }

        private fun s(v: String?) = if (v == null) "null" else SoundHttp.jsonString(v)

        fun toJson(i: OfflineItem): String = buildString {
            append("{\"id\":").append(s(i.id))
            append(",\"kind\":").append(s(i.kind))
            append(",\"title\":").append(s(i.title))
            append(",\"showTitle\":").append(s(i.showTitle))
            append(",\"season\":").append(i.season?.toString() ?: "null")
            append(",\"episode\":").append(i.episode?.toString() ?: "null")
            append(",\"durationSec\":").append(i.durationSec)
            append(",\"posterUrl\":").append(s(i.posterUrl))
            append(",\"phase\":").append(s(i.phase))
            append(",\"progress\":").append(if (i.progress.isFinite()) i.progress.toString() else "0")
            append(",\"sizeBytes\":").append(i.sizeBytes?.toString() ?: "null")
            append(",\"askedAt\":").append(s(i.askedAt))
            append(",\"subtitles\":").append(i.subtitles.joinToString(",", "[", "]") { "{\"lang\":${s(it.lang)},\"url\":${s(it.url)},\"version\":${s(it.version)}}" })
            append(",\"copied\":").append(i.copied)
            append(",\"etag\":").append(s(i.etag))
            append(",\"positionMs\":").append(i.positionMs)
            append(",\"watched\":").append(i.watched)
            append(",\"changed\":").append(i.changed)
            append(",\"sent\":").append(i.sent)
            append(",\"onDeviceSent\":").append(i.onDeviceSent)
            append(",\"removed\":").append(i.removed)
            append(",\"subsHeld\":").append(i.subsHeld.entries.joinToString(",", "{", "}") { "${s(it.key)}:${s(it.value)}" })
            append(",\"mobileOk\":").append(i.mobileOk)
            append(",\"subChoice\":").append(s(i.subChoice))
            append("}")
        }

        fun fromMap(m: Map<*, *>): OfflineItem? {
            val id = m["id"] as? String ?: return null
            if (!Offline.idOk(id)) return null
            return OfflineItem(
                id = id,
                kind = m["kind"] as? String ?: "movie",
                title = m["title"] as? String ?: "",
                showTitle = m["showTitle"] as? String,
                season = (m["season"] as? Number)?.toInt(),
                episode = (m["episode"] as? Number)?.toInt(),
                durationSec = (m["durationSec"] as? Number)?.toLong() ?: 0,
                posterUrl = m["posterUrl"] as? String,
                phase = m["phase"] as? String ?: "asked",
                progress = (m["progress"] as? Number)?.toDouble() ?: 0.0,
                sizeBytes = (m["sizeBytes"] as? Number)?.toLong(),
                askedAt = m["askedAt"] as? String ?: "",
                subtitles = (m["subtitles"] as? List<*>).orEmpty().mapNotNull { x ->
                    val sm = x as? Map<*, *> ?: return@mapNotNull null
                    val lang = sm["lang"] as? String
                    val url = sm["url"] as? String
                    if (Offline.langOk(lang) && Offline.pathOk(url)) OfflineSub(lang!!, url!!, Offline.versionOf(sm["version"])) else null
                },
                copied = m["copied"] == true,
                etag = m["etag"] as? String,
                positionMs = (m["positionMs"] as? Number)?.toLong() ?: 0,
                watched = m["watched"] == true,
                changed = (m["changed"] as? Number)?.toLong() ?: 0,
                sent = (m["sent"] as? Number)?.toLong() ?: 0,
                onDeviceSent = m["onDeviceSent"] == true,
                removed = m["removed"] == true,
                subsHeld = (m["subsHeld"] as? Map<*, *>)?.entries?.mapNotNull { e ->
                    val k = e.key
                    val v = e.value
                    if (k is String && Offline.langOk(k) && v is String && (v.isEmpty() || Offline.versionOf(v) != null)) k to v else null
                }?.toMap() ?: emptyMap(),
                mobileOk = m["mobileOk"] == true,
                // None in a record an older app wrote: no choice yet.
                subChoice = (m["subChoice"] as? String)?.takeIf { Offline.subChoiceOk(it) },
            )
        }
    }
}
