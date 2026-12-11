package app.cineharbor.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.webkit.CookieManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Offline copies, the work in the background (Android's WorkManager, which carries on after the app is closed or the
 * phone restarts):
 *  - copying (OfflineCopyWorker): only on Wi-Fi that is not metered, never on mobile data, and not while the phone is
 *    short of storage. Every 6 hours by itself, at once when the page asks (offlineSync: "Copy now", an ask), and every
 *    minute while the Mac still prepares what was asked (for 2 hours after the ask), so each film is copied as soon as
 *    it is ready.
 *  - reporting (OfflineReportWorker): where the owner stopped, what was watched, what was deleted: a few bytes, sent
 *    on any network as soon as there is one.
 */
object OfflineWork {
    private const val COPY_NOW = "offline-copy"
    private const val COPY_SOON = "offline-copy-soon"
    private const val COPY_PERIODIC = "offline-copy-6h"
    /** The run the owner allowed on mobile data ("Copy on mobile data"): any network that is not roaming. */
    private const val COPY_MOBILE = "offline-copy-mobile"
    const val TRIGGER_MOBILE = "mobile_tap"
    private const val PREF_ASKED = "offlineAskedAt"
    private const val LOG_SENT = "offlineLogSent"
    /** What started a run (its input): copy_now, look_again, six_hours. */
    const val TRIGGER = "trigger"
    private const val REPORT = "offline-report"
    const val CHANNEL = "offline"
    private const val NOTE_COPYING = 7101
    private const val NOTE_READY = 7102
    private const val NOTE_ROOM = 7103
    /** The prefs key of this phone's id (made once, kept). */
    private const val PREF_DEVICE = "offlineDevice"

    /** One copying run at a time in the process (the periodic one and one asked now could otherwise overlap: rule 4). */
    val copying = AtomicBoolean(false)

    /** A run was turned away while another ran: the running one reads the list once more before it ends. */
    val askedAgain = AtomicBoolean(false)

    /** The copy under way, for the screens (the item's id and its share), or null. Set by the copying run only. */
    @Volatile
    var copyingNow: Pair<String, Double?>? = null

    fun store(ctx: Context) = OfflineStore(java.io.File(ctx.filesDir, "offline"))

    fun prefs(ctx: Context) = ctx.getSharedPreferences("cineharbor", Context.MODE_PRIVATE)

    /** This phone's id for Core: random, made once and kept in the app's prefs (gone with the app). */
    @Synchronized
    fun deviceId(ctx: Context): String {
        val p = prefs(ctx)
        p.getString(PREF_DEVICE, null)?.takeIf { Offline.deviceIdOk(it) }?.let { return it }
        val bytes = ByteArray(16)
        java.security.SecureRandom().nextBytes(bytes)
        val id = Offline.newDeviceId(bytes)
        // commit, not apply: the id must be the same in every request from now on, also after a crash right after.
        p.edit().putString(PREF_DEVICE, id).commit()
        return id
    }

    /** The phone's free room where the copies go. */
    fun freeBytes(ctx: Context): Long = try { ctx.filesDir.usableSpace } catch (e: Exception) { 0L }

    private val wifiOnly = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.UNMETERED)
        .setRequiresStorageNotLow(true)
        .build()

    /**
     * The page asked (offlineSync: an ask, or "Copy now"): copy now, if on Wi-Fi; else as soon as it is. A run waiting
     * (for its backoff, or for Wi-Fi) is replaced so this one starts at once; a run under way is followed by this one
     * (Offline.queuePolicy). The ask's time starts the minute's looks while the Mac prepares (Offline.lookAgainIn).
     */
    fun copyNow(ctx: Context) {
        try {
            prefs(ctx).edit().putLong(PREF_ASKED, System.currentTimeMillis()).apply()
            val w = OneTimeWorkRequestBuilder<OfflineCopyWorker>().setConstraints(wifiOnly)
                .setInputData(workDataOf(TRIGGER to "copy_now"))
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES).build()
            enqueue(ctx, COPY_NOW, w)
            AppLog.add("offline", "copying asked")
        } catch (e: Exception) {
            AppLog.add("offline", "copying not scheduled: ${e.javaClass.simpleName}")
        }
        everySixHours(ctx)
    }

    /**
     * The owner tapped "Copy on mobile data" for [id] (the page or the native screen): the allowance is saved on the
     * phone first (rule 1: it survives a restart of the app), then a run is asked on any network that is not roaming
     * (WorkManager's NOT_ROAMING). False when the phone does not know the item yet (its list not read).
     */
    fun copyOnMobile(ctx: Context, id: String): Boolean {
        if (!Offline.idOk(id)) return false
        val item = store(ctx).change(id) { if (it.copied || it.removed) it else it.copy(mobileOk = true) } ?: return false
        if (!item.mobileOk) return false
        try {
            val w = OneTimeWorkRequestBuilder<OfflineCopyWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.NOT_ROAMING).setRequiresStorageNotLow(true).build())
                .setInputData(workDataOf(TRIGGER to TRIGGER_MOBILE))
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES).build()
            enqueue(ctx, COPY_MOBILE, w)
            AppLog.add("offline", "$id may be copied on mobile data (the owner's tap)")
        } catch (e: Exception) {
            AppLog.add("offline", "copying on mobile data not scheduled: ${e.javaClass.simpleName}")
        }
        return true
    }

    /** The owner stopped a copy on mobile data: the allowance goes, and the copy under way of that item stops (its part stays). */
    fun stopMobile(ctx: Context, id: String) {
        if (!Offline.idOk(id)) return
        store(ctx).change(id) { it.copy(mobileOk = false) }
        if (copyingNow?.first == id) OfflinePause.ask()
        AppLog.add("offline", "$id: copying on mobile data stopped by the owner")
    }

    /** A look at the Mac's list again in [ms], on Wi-Fi: something asked is still being prepared there. */
    fun lookAgain(ctx: Context, ms: Long) {
        try {
            val w = OneTimeWorkRequestBuilder<OfflineCopyWorker>().setConstraints(wifiOnly)
                .setInputData(workDataOf(TRIGGER to "look_again"))
                .setInitialDelay(ms, TimeUnit.MILLISECONDS)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES).build()
            enqueue(ctx, COPY_SOON, w)
        } catch (e: Exception) {
            AppLog.add("offline", "the next look not scheduled: ${e.javaClass.simpleName}")
        }
    }

    private fun enqueue(ctx: Context, name: String, w: androidx.work.OneTimeWorkRequest) {
        val wm = WorkManager.getInstance(ctx)
        val states = try {
            wm.getWorkInfosForUniqueWork(name).get(2, TimeUnit.SECONDS).map { it.state.name }
        } catch (e: Exception) {
            emptyList()
        }
        val policy = if (Offline.queuePolicy(states) == "APPEND_OR_REPLACE") ExistingWorkPolicy.APPEND_OR_REPLACE else ExistingWorkPolicy.REPLACE
        wm.enqueueUniqueWork(name, policy, w)
    }

    /** When the page last asked (the minute's looks stop 2 hours after it), or null. */
    fun askedAt(ctx: Context): Long? = prefs(ctx).getLong(PREF_ASKED, 0L).takeIf { it > 0 }

    /** A small look every 6 hours on Wi-Fi: what the Mac prepared meanwhile is copied without opening the app. */
    fun everySixHours(ctx: Context) {
        try {
            val w = PeriodicWorkRequestBuilder<OfflineCopyWorker>(6, TimeUnit.HOURS).setConstraints(wifiOnly)
                .setInputData(workDataOf(TRIGGER to "six_hours")).build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(COPY_PERIODIC, ExistingPeriodicWorkPolicy.KEEP, w)
        } catch (e: Exception) {
            AppLog.add("offline", "the 6-hour look not scheduled: ${e.javaClass.simpleName}")
        }
    }

    /** Something to tell Core (a position, watched, a delete): sent on any network, as soon as there is one. */
    fun report(ctx: Context) {
        try {
            val w = OneTimeWorkRequestBuilder<OfflineReportWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
            // KEEP: one waiting reads the records when it runs, so it sends the newest; a running one reads them again
            // at its end.
            WorkManager.getInstance(ctx).enqueueUniqueWork(REPORT, ExistingWorkPolicy.KEEP, w)
        } catch (e: Exception) {
            AppLog.add("offline", "report not scheduled: ${e.javaClass.simpleName}")
        }
    }

    // ---------- reaching the Mac from a worker ----------

    /** The Mac's address to use now, and who the requests are from. */
    class Reach(val base: String, val who: OfflineHttp.Who)

    /**
     * The address, as the app chooses it: home when CineHarbor answers there (faster, no tunnel), else the outside
     * address. The cookie is the WebView's, as the page's requests send it. Null when no address is saved.
     * [net]: the network every request goes on (the copying's unmetered Wi-Fi, also for the look at home); null: the
     * phone's default network (reports).
     */
    fun reach(ctx: Context, net: Network? = null): Reach? {
        val p = prefs(ctx)
        val lan = p.getString("lan", null)?.takeIf { it.isNotBlank() }?.trimEnd('/')
        val remote = p.getString("remote", null)?.takeIf { it.isNotBlank() }?.trimEnd('/')
        val via: ((URL) -> java.net.URLConnection)? = net?.let { n -> { u: URL -> n.openConnection(u) } }
        val base = when {
            lan != null && homeAnswers(lan, via) -> lan
            remote != null -> remote
            else -> lan
        } ?: return null
        return Reach(base, OfflineHttp.Who(cookieFor(base), deviceId(ctx), via))
    }

    /** Android's network as the copying sees it (Offline.NetLook), or null. */
    private fun look(cm: ConnectivityManager, n: Network?): Offline.NetLook? {
        n ?: return null
        val c = cm.getNetworkCapabilities(n) ?: return null
        val transport = when {
            c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
        val roaming = Build.VERSION.SDK_INT >= 28 && !c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_ROAMING)
        return Offline.NetLook(n, transport, c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED), roaming)
    }

    /**
     * The network a run the owner allowed on mobile data may use (Offline.pickMobileNetwork), or null with why:
     * roaming (never, even when allowed) or none.
     */
    fun mobileNetwork(ctx: Context, fromWork: Network?): CopyNet = try {
        val cm = ctx.getSystemService(ConnectivityManager::class.java) ?: return CopyNet(null, "none")
        val work = if (Build.VERSION.SDK_INT >= 28) look(cm, fromWork) else null
        val active = look(cm, cm.activeNetwork)
        val pick = Offline.pickMobileNetwork(work, active)
        if (pick != null) CopyNet(pick.key as Network, pick.transport)
        else CopyNet(null, if (active?.roaming == true || work?.roaming == true) "roaming" else "none")
    } catch (e: Exception) {
        CopyNet(null, "none")
    }

    /** The phone's network now, for the page: wifi, ethernet, cellular, roaming, other or none. */
    fun phoneNet(ctx: Context): String = try {
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        val a = cm?.let { look(it, it.activeNetwork) }
        when {
            a == null -> "none"
            a.roaming && a.transport == "cellular" -> "roaming"
            else -> a.transport
        }
    } catch (e: Exception) {
        "none"
    }

    /** The network a copying run may use and its transport, or null with why (cellular, metered, none). */
    data class CopyNet(val net: Network?, val why: String)

    /**
     * The network a copying run may use (Offline.pickCopyNetwork): the one WorkManager met its constraint on, else the
     * active one, else any Wi-Fi, each only when not metered and not mobile data. WorkManager names none when it starts
     * the run itself while the app is open; that run used to copy nothing and wait for its backoff.
     */
    fun copyNetwork(ctx: Context, fromWork: Network?): CopyNet = try {
        val cm = ctx.getSystemService(ConnectivityManager::class.java) ?: return CopyNet(null, "none")
        val work = if (Build.VERSION.SDK_INT >= 28) look(cm, fromWork) else null
        val active = look(cm, cm.activeNetwork)
        @Suppress("DEPRECATION")
        val others = cm.allNetworks.mapNotNull { look(cm, it) }
        val pick = Offline.pickCopyNetwork(work, active, others)
        if (pick != null) CopyNet(pick.key as Network, pick.transport)
        else CopyNet(null, when {
            active == null -> "none"
            active.transport == "cellular" -> "cellular"
            else -> "metered"
        })
    } catch (e: Exception) {
        CopyNet(null, "none")
    }

    /** Through which address a [Reach] goes, for the run's log: home or outside (never the address itself). */
    fun viaOf(ctx: Context, r: Reach): String = if (r.base == prefs(ctx).getString("lan", null)?.trimEnd('/')) "home" else "outside"

    /** One quick look at home's /api/health (1.5 s, as the app's own start): only CineHarbor's own answer counts. */
    private fun homeAnswers(lan: String, via: ((URL) -> java.net.URLConnection)?): Boolean {
        var c: HttpURLConnection? = null
        return try {
            val u = URL("$lan/api/health")
            val conn = (via?.invoke(u) ?: u.openConnection()) as HttpURLConnection
            c = conn
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 1500
            conn.readTimeout = 1500
            val status = conn.responseCode
            val body = if (status == 200) conn.inputStream.use { input ->
                val buf = ByteArray(Rules.HEALTH_BODY_MAX + 1)
                var n = 0
                while (n < buf.size) {
                    val k = input.read(buf, n, buf.size - n)
                    if (k < 0) break
                    n += k
                }
                String(buf, 0, n, Charsets.UTF_8)
            } else null
            Rules.probeResult(status, true, null, body) == Rules.Probe.UP
        } catch (e: Exception) {
            false
        } finally {
            c?.disconnect()
        }
    }

    /**
     * The sign-in's cookie for [url], read on the main thread: the cookie store is made there (MainActivity's comment:
     * a first use on another thread was trouble). A worker may run with no activity, so it hands the read over, for 5 s
     * at most (rule 7); no cookie then, and an answer that asks for a sign-in is tried again later.
     */
    private fun cookieFor(url: String): String? {
        if (Looper.myLooper() == Looper.getMainLooper()) return try { CookieManager.getInstance().getCookie(url) } catch (e: Exception) { null }
        var cookie: String? = null
        val done = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            try {
                cookie = CookieManager.getInstance().getCookie(url)
            } catch (e: Exception) {
                AppLog.add("offline", "the cookie store is not ready: ${e.javaClass.simpleName}")
            } finally {
                done.countDown()
            }
        }
        done.await(5, TimeUnit.SECONDS)
        return cookie
    }

    // ---------- telling Core ----------

    /** Sends what Core has not heard (OfflineHttp.sendReports). True when nothing is left unsent. */
    fun sendReports(store: OfflineStore, r: Reach): Boolean = OfflineHttp.sendReports(store, r.base, r.who)

    /**
     * The phone's last copying runs to Core (POST /api/offline/phone-log), when there is a run Core has not heard: the
     * whole list each time. Core keeps it for its report and State now. A failure is nothing: the next run sends it.
     */
    fun sendRunLog(ctx: Context, store: OfflineStore, r: Reach) {
        val runs = store.runs()
        val last = runs.lastOrNull() ?: return
        val p = prefs(ctx)
        if (p.getLong(LOG_SENT, 0L) >= last.at) return
        val st = OfflineHttp.send("POST", "${r.base}/api/offline/phone-log", Offline.phoneLogBody(runs, appVersion(ctx)), r.who)
        if (st in 200..299 || st == 404) p.edit().putLong(LOG_SENT, last.at).apply()
    }

    private fun appVersion(ctx: Context): String = try { ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "?" } catch (e: Exception) { "?" }

    /** A run's end kept on the phone (for both screens), and in the app's log. */
    fun keepRun(store: OfflineStore, log: Offline.RunLog) {
        store.addRun(log)
        AppLog.add("offline", "copying run (${log.trigger}) ended: ${log.end}, copied ${log.copied}, ${log.ms} ms, ${log.net}/${log.via}" +
            (log.steps.firstOrNull { !it.ok }?.let { " · ${it.step} ${it.status ?: ""} ${it.error ?: ""}".trimEnd() } ?: ""))
    }

    /** The page's look at the copying (the app's offlineStatus). */
    fun statusJson(ctx: Context): String {
        val now = copyingNow
        return Offline.statusJson(copying.get(), now?.first, now?.second, try { store(ctx).lastRun() } catch (e: Exception) { null }, phoneNet(ctx))
    }

    private val refreshing = AtomicBoolean(false)

    /**
     * The "On the phone" screen opened: Core's list read now (on any network: a few bytes, as the reports), so a copy
     * ready on the Mac is not shown as "being prepared"; on Wi-Fi the posters too. What is ready and not on the phone
     * starts a copying run (which waits for Wi-Fi itself). In the background; [done] on that thread when it ends.
     */
    fun refreshList(ctx: Context, done: () -> Unit) {
        if (!refreshing.compareAndSet(false, true)) return
        val app = ctx.applicationContext
        Thread {
            try {
                val wifi = copyNetwork(app, null).net
                val r = reach(app, wifi) ?: return@Thread
                val store = store(app)
                val answer = OfflineHttp.getText("${r.base}/api/offline", r.who)
                val listed = answer.text?.takeIf { answer.status == 200 }?.let { Offline.parseList(it) } ?: return@Thread
                OfflineRun.keep(store, listed, r.who.device)
                // Posters and subtitles are small: on any network (the owner, 2 December 2026); the film only on Wi-Fi.
                smallFiles(app, store, r, "screen")
                if (Offline.toCopy(store.read()).isNotEmpty() && !copying.get()) copyNow(app)
            } catch (e: Exception) {
                AppLog.add("offline", "the list was not read: ${e.javaClass.simpleName}")
            } finally {
                refreshing.set(false)
                try { done() } catch (e: Exception) {}
            }
        }.start()
    }

    /**
     * The small files on any network (the owner: subtitles and posters may come over mobile data; the film never, unless
     * he taps "Copy on mobile data"): the posters missing, and each subtitle new or changed on the Mac (2 MB at most a
     * file). Kept as a run of its own in the log, its steps named apart on mobile data, when it fetched or failed.
     */
    fun smallFiles(ctx: Context, store: OfflineStore, r: Reach, trigger: String) {
        val start = System.currentTimeMillis()
        val transport = phoneNet(ctx)
        val steps = ArrayList<Offline.RunStep>()
        for (item in Offline.postersWanted(store.read()) { store.poster(it).exists() }) {
            val st = OfflineHttp.fetchFile(r.base + item.posterUrl, r.who, store.poster(item.id), max = 4 shl 20)
            if (st != 200) steps += Offline.RunStep(if (transport == "cellular") "poster_mobile" else "poster", false, if (st >= 0) st else null, item = item.id)
        }
        steps += OfflineRun.fetchSubs(store, transport) { item, sub ->
            OfflineHttp.fetchFile(r.base + sub.url, r.who, store.sub(item.id, sub.lang), max = Offline.SUB_MAX_BYTES, transform = Offline::srtUtf8)
        }
        if (steps.isEmpty()) return
        val via = viaOf(ctx, r)
        val ok = steps.all { it.ok }
        keepRun(store, Offline.RunLog(start, maxOf(0, System.currentTimeMillis() - start), trigger, transport, via, if (ok) "copied" else "copy_failed", 0, steps))
    }

    // ---------- notifications ----------

    fun channel(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL) == null) {
            val ch = NotificationChannel(CHANNEL, ctx.getString(R.string.offline_channel), NotificationManager.IMPORTANCE_LOW)
            ch.setShowBadge(false)
            nm.createNotificationChannel(ch)
        }
    }

    private fun builder(ctx: Context): Notification.Builder {
        channel(ctx)
        @Suppress("DEPRECATION")
        val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(ctx, CHANNEL) else Notification.Builder(ctx)
        val open = PendingIntent.getActivity(ctx, 0, Intent(ctx, OfflineActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return b.setSmallIcon(R.drawable.ic_stat_download).setContentIntent(open).setShowWhen(false)
    }

    fun copyingInfo(ctx: Context, workId: java.util.UUID, title: String, share: Double?): ForegroundInfo {
        val b = builder(ctx).setOngoing(true).setOnlyAlertOnce(true)
            .setContentTitle(ctx.getString(R.string.offline_copying_title))
            .setContentText(title)
            .setProgress(100, ((share ?: 0.0) * 100).toInt(), share == null)
        // Pause: this run stops (OfflinePause); the part stays, and the next run (6 hours, or the page's ask) goes on
        // from it. Not WorkManager's cancel: on the 6-hour run that cancelled the 6-hour look for good.
        val pause = PendingIntent.getBroadcast(ctx, 0, Intent(ctx, OfflinePauseReceiver::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        @Suppress("DEPRECATION")
        b.addAction(Notification.Action.Builder(null as android.graphics.drawable.Icon?, ctx.getString(R.string.offline_pause), pause).build())
        val n = b.build()
        return if (Build.VERSION.SDK_INT >= 29) ForegroundInfo(NOTE_COPYING, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else ForegroundInfo(NOTE_COPYING, n)
    }

    /** Everything asked is on the phone: one line, so the owner knows before the flight. */
    fun notifyReady(ctx: Context, count: Int) {
        try {
            val n = builder(ctx).setAutoCancel(true)
                .setContentTitle(ctx.resources.getQuantityString(R.plurals.offline_ready, count, count))
                .setContentText(ctx.getString(R.string.offline_ready_text)).build()
            ctx.getSystemService(NotificationManager::class.java)?.notify(NOTE_READY, n)
        } catch (e: Exception) {
            AppLog.add("offline", "ready note not shown: ${e.javaClass.simpleName}")
        }
    }

    /** No room on the phone for the next copy: said once a run, with what to do. */
    fun notifyNoRoom(ctx: Context, title: String) {
        try {
            val n = builder(ctx).setAutoCancel(true)
                .setContentTitle(ctx.getString(R.string.offline_no_room_title))
                .setContentText(ctx.getString(R.string.offline_no_room_text, title)).build()
            ctx.getSystemService(NotificationManager::class.java)?.notify(NOTE_ROOM, n)
        } catch (e: Exception) {
            AppLog.add("offline", "no-room note not shown: ${e.javaClass.simpleName}")
        }
    }
}

/**
 * Copies every film Core has ready for this phone (`prepared`), one after another, in pieces of 32 MB, into the app's
 * own folder; then its subtitles and poster; then tells Core it is on the phone. Stopped at any moment (Wi-Fi gone,
 * Pause, the phone restarting): the part stays, and the next run goes on from its end.
 */
class OfflineCopyWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    private val store = OfflineWork.store(ctx)
    private var lastNote = 0L
    private var foreground = false
    private val pauseMark = OfflinePause.mark()
    private var net: Network? = null
    /** This run copies on mobile data, by the owner's tap (only the items he allowed). */
    private var onMobile = false
    private var step: (Offline.RunStep) -> Unit = {}

    /** The network this run was allowed on (WorkManager's, Android 9+; null when WorkManager started the run itself). */
    private fun workNetwork(): Network? = if (Build.VERSION.SDK_INT >= 28) network else null

    /** Paused from the notification (this run only), or stopped by WorkManager. */
    private fun paused() = OfflinePause.askedSince(pauseMark)

    private fun halted() = isStopped || paused()

    /**
     * Still on the network this run copies on (a phone's hotspot can turn metered); on mobile data, still not roaming
     * (never while roaming, even when the owner allowed it).
     */
    private fun stillOnWifi(): Boolean = net != null && if (onMobile) OfflineWork.mobileNetwork(applicationContext, workNetwork()).net == net else OfflineWork.copyNetwork(applicationContext, workNetwork()).net == net

    override fun doWork(): Result {
        val trigger = inputData.getString(OfflineWork.TRIGGER)?.let { if (runAttemptCount > 0) "${it}_again" else it } ?: "unknown"
        if (!OfflineWork.copying.compareAndSet(false, true)) {
            // Another run is under way: it reads the list once more before it ends (nothing asked is lost).
            OfflineWork.askedAgain.set(true)
            return Result.success()
        }
        var reach: OfflineWork.Reach? = null
        try {
            OfflineWork.askedAgain.set(false)
            val io = object : OfflineRun.Io {
                override fun network(): OfflineRun.Net {
                    val n = OfflineWork.copyNetwork(applicationContext, workNetwork())
                    net = n.net
                    // The owner's tap allows mobile data for his items: Wi-Fi first all the same, then any network not roaming.
                    if (n.net != null || trigger.removeSuffix("_again") != OfflineWork.TRIGGER_MOBILE) return OfflineRun.Net(n.net != null, n.why)
                    val m = OfflineWork.mobileNetwork(applicationContext, workNetwork())
                    net = m.net
                    onMobile = m.net != null
                    return OfflineRun.Net(m.net != null, m.why, mobile = m.net != null)
                }
                override fun subtitle(item: OfflineItem, sub: OfflineSub): Int = reach!!.let {
                    OfflineHttp.fetchFile(it.base + sub.url, it.who, store.sub(item.id, sub.lang), max = Offline.SUB_MAX_BYTES, transform = Offline::srtUtf8)
                }
                override fun roaming(): Boolean = onMobile && OfflineWork.mobileNetwork(applicationContext, workNetwork()).net == null
                override fun reach(): OfflineRun.Reached? {
                    val r = OfflineWork.reach(applicationContext, net) ?: return null
                    reach = r
                    return OfflineRun.Reached(OfflineWork.viaOf(applicationContext, r), r.who.device)
                }
                override fun list() = reach!!.let { OfflineHttp.getText("${it.base}/api/offline", it.who) }
                override fun sendReports() = OfflineWork.sendReports(store, reach!!)
                override fun poster(item: OfflineItem): Int = reach!!.let { OfflineHttp.fetchFile(it.base + item.posterUrl, it.who, store.poster(item.id)) }
                override fun copy(item: OfflineItem, step: (Offline.RunStep) -> Unit): OfflineRun.Done {
                    this@OfflineCopyWorker.step = step
                    return try { copyOne(item, reach!!) } finally { OfflineWork.copyingNow = null }
                }
                override fun paused() = this@OfflineCopyWorker.paused()
                override fun stopped() = isStopped
                override fun askedAgain() = OfflineWork.askedAgain.getAndSet(false)
                override fun ready(count: Int) = OfflineWork.notifyReady(applicationContext, count)
                override fun noRoom(item: OfflineItem) = OfflineWork.notifyNoRoom(applicationContext, label(item))
            }
            val out = OfflineRun(store, io, System::currentTimeMillis).run(trigger, OfflineWork.askedAt(applicationContext))
            OfflineWork.keepRun(store, out.log)
            reach?.let { r -> try { OfflineWork.sendRunLog(applicationContext, store, r) } catch (e: Exception) {} }
            out.lookAgainMs?.let { OfflineWork.lookAgain(applicationContext, it) }
            return if (out.retry) Result.retry() else Result.success()
        } catch (e: Exception) {
            AppLog.add("offline", "copying stopped: ${Offline.plainError(e)}")
            return if (paused()) Result.success() else Result.retry()
        } finally {
            OfflineWork.copyingNow = null
            OfflineWork.copying.set(false)
        }
    }

    private fun label(i: OfflineItem): String =
        if (i.kind == "episode" && i.showTitle != null) "${i.showTitle} ${Offline.episodeCode(i.season, i.episode)}" else i.title

    /** Still wanted: not deleted on the phone meanwhile (re-read, rule 3). */
    private fun wanted(id: String): Boolean = store.get(id)?.let { !it.removed } ?: false

    private fun copyOne(item: OfflineItem, r: OfflineWork.Reach): OfflineRun.Done {
        val id = item.id
        val part = store.part(id)
        val video = store.video(id)
        if (!video.exists()) {
            var from = Offline.resumeFrom(part.length(), item.etag, item.sizeBytes)
            var whole = false
            if (from > 0 && Offline.complete(from, item.sizeBytes)) {
                // Stopped between the last piece and the rename: the part may be the whole file. Its last byte is asked
                // (the mark and the size), and a whole one is finished without asking for a piece past its end.
                when (val p = OfflineHttp.wholePart("${r.base}/api/offline/$id/file", r.who, from, item.etag)) {
                    is Offline.Piece.Write -> whole = true
                    is Offline.Piece.StartAgain -> {
                        AppLog.add("offline", "$id begins again: ${p.why}")
                        from = 0
                        store.change(id) { it.copy(etag = null) }
                    }
                    is Offline.Piece.Fail -> {
                        AppLog.add("offline", "$id: the whole part could not be checked (${p.why})")
                        step(Offline.RunStep("copy", false, p.status, item = id, error = Offline.plainText(p.why)))
                        return if (p.status == 404 || p.status == 410 || p.status == 409) OfflineRun.Done.SKIPPED else OfflineRun.Done.LATER
                    }
                }
            }
            if (from == 0L && part.exists()) part.delete()
            val need = (item.sizeBytes ?: 0L) - from
            if (!Offline.hasRoom(need, OfflineWork.freeBytes(applicationContext))) {
                AppLog.add("offline", "no room on the phone for $id (${Offline.sizeText(maxOf(0, need))} more needed)")
                step(Offline.RunStep("copy", false, item = id, error = "no room on the phone"))
                return OfflineRun.Done.NO_ROOM
            }
            var known = if (from > 0) item.etag else null
            var total: Long? = item.sizeBytes
            var startedAgain = 0
            var drops = 0
            AppLog.add("offline", if (whole) "$id was whole already; finished" else "copying $id from ${Offline.sizeText(from)}")
            while (!whole) {
                if (halted()) return OfflineRun.Done.LATER
                if (!stillOnWifi()) {
                    AppLog.add("offline", if (onMobile) "$id: the phone is roaming, or off mobile data — stopped" else "$id: the network is not Wi-Fi that is not metered any more — later")
                    step(Offline.RunStep("copy", false, item = id, error = if (onMobile) "roaming or no network: stopped" else "not on Wi-Fi any more"))
                    return OfflineRun.Done.LATER
                }
                if (!wanted(id)) {
                    store.deleteFiles(id)
                    return OfflineRun.Done.SKIPPED
                }
                note(item, Offline.copiedShare(part.length(), total))
                val done = OfflineHttp.fetchPiece("${r.base}/api/offline/$id/file", r.who, part, known, total, { halted() }) { _ ->
                    note(item, Offline.copiedShare(part.length(), total))
                }
                when (val p = done.piece) {
                    is Offline.Piece.Write -> {
                        if (known == null) {
                            // The mark of the file this part belongs to, kept before more of it is written (rule 1).
                            known = p.etag
                            store.change(id) { it.copy(etag = p.etag) }
                        }
                        total = p.total
                        if (done.written < p.length) {
                            if (halted()) return OfflineRun.Done.LATER
                            // A drop in the middle: the part keeps what came; a few tries, then a later run.
                            if (++drops > 3) return OfflineRun.Done.LATER
                            SystemClock.sleep(2_000L * drops)
                        } else {
                            drops = 0
                        }
                        if (Offline.complete(part.length(), total)) break
                    }
                    is Offline.Piece.StartAgain -> {
                        AppLog.add("offline", "$id begins again: ${p.why}")
                        step(Offline.RunStep("piece", false, item = id, error = Offline.plainText(p.why)))
                        part.delete()
                        known = null
                        total = item.sizeBytes
                        store.change(id) { it.copy(etag = null) }
                        if (++startedAgain > 2) return OfflineRun.Done.LATER
                    }
                    is Offline.Piece.Fail -> {
                        AppLog.add("offline", "$id: piece failed (${p.why})")
                        step(Offline.RunStep("piece", false, p.status, item = id, error = Offline.plainText(p.why)))
                        // The Mac no longer has it (deleted, or not ready after all): the list says what next time.
                        if (p.status == 404 || p.status == 410 || p.status == 409) return OfflineRun.Done.SKIPPED
                        if (p.status == 0 && ++drops <= 3) {
                            SystemClock.sleep(2_000L * drops)
                            continue
                        }
                        return OfflineRun.Done.LATER
                    }
                }
            }
            if (item.sizeBytes != null && item.sizeBytes != total) {
                AppLog.add("offline", "$id: the Mac's file is ${total} bytes, its list said ${item.sizeBytes} — the file's own size is kept")
            }
            if (!wanted(id)) {
                store.deleteFiles(id)
                return OfflineRun.Done.SKIPPED
            }
            if (!part.renameTo(video)) return OfflineRun.Done.LATER
        }
        // The subtitles: a film with Hebrew subtitles must not land without them. Core's 404 means it has none.
        for (s in item.subtitles) {
            val f = store.sub(id, s.lang)
            if (f.exists()) continue
            val st = OfflineHttp.fetchFile(r.base + s.url, r.who, f, max = Offline.SUB_MAX_BYTES, transform = Offline::srtUtf8)
            if (st == 200) store.change(id) { it.copy(subsHeld = it.subsHeld + (s.lang to (s.version ?: ""))) }
            if (st == OfflineHttp.TOO_BIG) {
                // Not a reason to keep the film from the phone: said, and the film lands without it.
                step(Offline.RunStep("subtitles", false, item = id, error = "larger than 2 MB: not taken"))
                continue
            }
            if (st != 200 && st != 404) {
                AppLog.add("offline", "$id: subtitles ${s.lang} not copied ($st) — later")
                step(Offline.RunStep("subtitles", false, st, item = id))
                return OfflineRun.Done.LATER
            }
        }
        // The poster: fetched when the item was listed (OfflineRun); once more here if that failed. A nicety.
        item.posterUrl?.takeIf { Offline.pathOk(it) && !store.poster(id).exists() }?.let { OfflineHttp.fetchFile(r.base + it, r.who, store.poster(id)) }
        if (!wanted(id)) {
            store.deleteFiles(id)
            return OfflineRun.Done.SKIPPED
        }
        store.change(id) { it.copy(copied = true) }
        AppLog.add("offline", "$id is on the phone (${Offline.sizeText(video.length())})")
        val st = OfflineHttp.send("POST", "${r.base}/api/offline/$id/state", Offline.stateBody(onDevice = true), r.who)
        step(Offline.RunStep("copy", true, st, item = id))
        if (st in 200..299) store.change(id) { it.copy(onDeviceSent = true) } else OfflineWork.report(applicationContext)
        return OfflineRun.Done.COPIED
    }

    /** The progress notification, at most every 2 s (a foreground service: Android keeps the copy going). */
    private fun note(item: OfflineItem, share: Double?) {
        OfflineWork.copyingNow = item.id to share
        val now = SystemClock.elapsedRealtime()
        if (foreground && now - lastNote < 2_000) return
        lastNote = now
        try {
            setForegroundAsync(OfflineWork.copyingInfo(applicationContext, id, label(item), share)).get(5, TimeUnit.SECONDS)
            foreground = true
        } catch (e: Exception) {
            // Android 12+ may refuse a foreground start while the app is away: the copy goes on as plain work (about
            // 10 minutes a run), and the next run continues from the part.
            if (!foreground) {
                AppLog.add("offline", "copying without the notification: ${e.javaClass.simpleName}")
                step(Offline.RunStep("notification", false, item = item.id, error = Offline.plainError(e)))
            }
            foreground = true
        }
    }
}

/** Tells Core what changed on the phone (positions, watched, deletes, copies on the phone). Any network will do. */
class OfflineReportWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        val store = OfflineWork.store(applicationContext)
        val r = OfflineWork.reach(applicationContext) ?: return Result.success()
        // A few rounds: what was saved while this one sent goes too.
        try { OfflineWork.sendRunLog(applicationContext, store, r) } catch (e: Exception) {}
        // New or changed subtitles (and missing posters) on any network: small files (the owner). Core's list read first.
        try {
            val answer = OfflineHttp.getText("${r.base}/api/offline", r.who)
            answer.text?.takeIf { answer.status == 200 }?.let { Offline.parseList(it) }?.let { listed ->
                OfflineRun.keep(store, listed, r.who.device)
                OfflineWork.smallFiles(applicationContext, store, r, "small_files")
            }
        } catch (e: Exception) {
            AppLog.add("offline", "small files not fetched: ${Offline.plainError(e)}")
        }
        repeat(3) {
            if (OfflineWork.sendReports(store, r)) return Result.success()
        }
        // Not all sent (the Mac away, the sign-in ended): later, with a growing wait. Not for ever (rule 7): the next
        // change, or the next copying run, sends it again.
        return if (runAttemptCount < 20) Result.retry() else Result.success()
    }
}
