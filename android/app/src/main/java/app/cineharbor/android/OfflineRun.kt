package app.cineharbor.android

import app.cineharbor.android.Offline.RunLog
import app.cineharbor.android.Offline.RunStep

/**
 * One copying run, the decisions only (OfflineCopyWorker gives it the phone: the network, the requests, the copy of
 * one film), so a plain JVM test plays a whole evening of it. Reads Core's list, keeps it (with the posters, fetched as
 * soon as an item is listed), sends what Core has not heard, and copies every item Core has ready, one after another,
 * reading the list again after each round: what the Mac finished meanwhile is copied in the same run. It says how it
 * ended ([Outcome.log], kept on the phone and sent to Core), whether WorkManager should try again with its backoff
 * ([Outcome.retry]: a failure), and when to look again while the Mac still prepares what was asked
 * ([Outcome.lookAgainMs], Offline.lookAgainIn).
 */
class OfflineRun(private val store: OfflineStore, private val io: Io, private val clock: () -> Long) {
    enum class Done { COPIED, SKIPPED, NO_ROOM, LATER }

    /**
     * The network a run may copy on, as found: [ok] false says why in [transport] (cellular, none, metered, roaming).
     * [mobile]: mobile data the owner allowed by his tap: only the items he allowed are copied on it.
     */
    data class Net(val ok: Boolean, val transport: String, val mobile: Boolean = false)

    /** The Mac's address chosen: [via] home or outside; [device] this phone's id (a list naming another deletes nothing). */
    data class Reached(val via: String, val device: String)

    interface Io {
        fun network(): Net
        fun reach(): Reached?
        fun list(): OfflineHttp.Answer
        fun sendReports(): Boolean
        /** The poster of [item] fetched into its place; Core's status (0: no answer). */
        fun poster(item: OfflineItem): Int
        /** Copies [item] (the film, its subtitles), telling each step; tells Core it is on the phone. */
        fun copy(item: OfflineItem, step: (RunStep) -> Unit): Done
        /** Paused from the notification (this run only). */
        fun paused(): Boolean
        /** Stopped by Android (Wi-Fi gone, the phone short of room...). */
        fun stopped(): Boolean
        /** Another run was asked while this one ran (and was turned away): look at the list once more before ending. */
        fun askedAgain(): Boolean = false
        fun ready(count: Int) {}
        fun noRoom(item: OfflineItem) {}
        /** One subtitle file of [item] into its place on the phone; Core's status (0: no answer, OfflineHttp.TOO_BIG). */
        fun subtitle(item: OfflineItem, sub: OfflineSub): Int = 0
        /** The network went roaming under a run on mobile data (it stops there, and says so). */
        fun roaming(): Boolean = false
    }

    data class Outcome(val retry: Boolean, val lookAgainMs: Long?, val log: RunLog)

    private val steps = ArrayList<RunStep>()
    private var net = "none"
    private var via = "none"
    private var copied = 0

    fun run(trigger: String, askedAt: Long?): Outcome {
        val start = clock()
        fun end(why: String, retry: Boolean, lookAgain: Long? = null) =
            Outcome(retry, if (retry) null else lookAgain, RunLog(start, maxOf(0, clock() - start), trigger, net, via, why, copied, steps.toList()))
        fun halt(): Outcome? = when {
            io.paused() -> end("paused", false)
            io.stopped() -> end("stopped", true)
            else -> null
        }
        try {
            val n = io.network()
            net = n.transport
            steps += RunStep("network", n.ok, error = if (n.ok) null else n.transport)
            // Never over mobile data: later, when the phone is on Wi-Fi (WorkManager's constraint and backoff).
            if (!n.ok) return end(if (n.transport == "roaming") "roaming" else "no_wifi", true)
            val r = io.reach() ?: return end("no_address", false)
            via = r.via
            var noRoom = false
            // A few rounds: what the Mac finished while a copy ran is copied in the same run. Never for ever (rule 7).
            for (round in 1..10) {
                halt()?.let { return it }
                val t = clock()
                val answer = io.list()
                val listed = answer.text?.takeIf { answer.status == 200 }?.let { Offline.parseList(it) }
                steps += RunStep("list", listed != null, answer.status, clock() - t, error = answer.error ?: if (answer.status == 200 && listed == null) "not the list" else null)
                // An older Core has no offline list: nothing to do (and nothing to try again).
                if (answer.status == 404) return end("old_core", false)
                // A redirect (away from home: the sign-in page) or a refusal: the sign-in is needed again.
                if (answer.status in 300..399 || answer.status == 401 || answer.status == 403) return end("sign_in", true)
                // No answer, or an answer that is not the list, tells nothing (rule 6): try again later.
                if (listed == null) return end("list_failed", true)
                keep(store, listed, r.device)
                posters()
                steps += fetchSubs(store, n.transport) { item, sub -> io.subtitle(item, sub) }
                io.sendReports()
                val next = Offline.toCopy(store.read(), n.mobile)
                if (next.isEmpty()) {
                    if (io.askedAgain()) continue
                    if (copied > 0) io.ready(store.read().count { it.copied && !it.removed })
                    return end(if (copied > 0) "copied" else if (noRoom) "no_room" else "nothing_to_copy", false, Offline.lookAgainIn(store.read(), askedAt, clock()))
                }
                var copiedThisRound = 0
                for (item in next) {
                    halt()?.let { return it }
                    when (io.copy(item) { steps += it }) {
                        Done.COPIED -> {
                            copied++
                            copiedThisRound++
                            // On the phone: the owner's allowance has done its work (rule 2: his, cleared once used).
                            if (n.mobile) steps += RunStep("copy_on_mobile", true, item = item.id, error = "copied on mobile data by the owner's tap")
                            store.change(item.id) { it.copy(mobileOk = false) }
                        }
                        Done.SKIPPED -> {}
                        Done.NO_ROOM -> if (!noRoom) {
                            noRoom = true
                            io.noRoom(item)
                        }
                        Done.LATER -> return halt() ?: end(if (n.mobile && io.roaming()) "roaming" else "copy_failed", true)
                    }
                }
                if (copiedThisRound == 0 && !io.askedAgain()) {
                    return end(if (noRoom) "no_room" else if (copied > 0) "copied" else "nothing_to_copy", false, Offline.lookAgainIn(store.read(), askedAt, clock()))
                }
            }
            return end("copied", false, Offline.lookAgainIn(store.read(), askedAt, clock()))
        } catch (e: Exception) {
            steps += RunStep("run", false, error = Offline.plainError(e))
            return end("error", true)
        }
    }

    /** Each poster as soon as its item is listed (the owner: pictures must be there on a plane too). A nicety: a failure stops nothing. */
    private fun posters() {
        for (item in Offline.postersWanted(store.read()) { store.poster(it).exists() }) {
            val t = clock()
            val st = io.poster(item)
            if (st != 200) steps += RunStep("poster", false, st, clock() - t, item.id)
        }
    }

    companion object {
        /**
         * The subtitles the phone does not have, or holds an older version of (Offline.subsToFetch), each fetched by
         * [fetch] into its place; the version held is kept only once the file is whole. Small files: on any network
         * (the owner), each step named apart on mobile data ("subtitles_mobile").
         */
        fun fetchSubs(store: OfflineStore, transport: String, fetch: (OfflineItem, OfflineSub) -> Int): List<RunStep> {
            val steps = ArrayList<RunStep>()
            val name = if (transport == "cellular") "subtitles_mobile" else "subtitles"
            for ((item, sub) in Offline.subsToFetch(store.read()) { id, lang -> store.sub(id, lang).exists() }) {
                val st = fetch(item, sub)
                if (st == 200) {
                    store.change(item.id) { it.copy(subsHeld = it.subsHeld + (sub.lang to (sub.version ?: ""))) }
                    // An open player of this item adds it now, not the next time the film is opened.
                    OfflineStore.subtitleFetched(item.id, sub.lang)
                }
                steps += RunStep(
                    name, st == 200, if (st >= 0) st else null, item = item.id,
                    error = when (st) {
                        200 -> null
                        OfflineHttp.TOO_BIG -> "larger than 2 MB: not taken"
                        404 -> "the Mac has it no more"
                        else -> null
                    },
                )
            }
            return steps
        }

        /**
         * Core's good list joined to the phone's records (Offline.merge), and the files of what goes from the phone
         * deleted. Shared by the copying run and the "On the phone" screen's look when it opens.
         */
        fun keep(store: OfflineStore, listed: OfflineListed, device: String): List<String> {
            val dropped = ArrayList<String>()
            store.update { local ->
                val m = Offline.merge(local, listed.items, deleted = listed.deleted, deviceConfirmed = listed.deviceId == device)
                dropped += m.dropped
                m.items
            }
            // Deleted on the page (Core names it), or never copied and unknown to Core: its files go from the phone too.
            for (id in dropped) store.deleteFiles(id)
            return dropped
        }
    }
}
