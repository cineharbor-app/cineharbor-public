package app.cineharbor.android

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.app.PendingIntent
import android.content.pm.PackageInstaller
import android.provider.Settings
import java.security.MessageDigest
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.concurrent.thread

/**
 * CineHarbor for Android: a window onto CineHarbor on the Mac. At home it talks to the Mac directly
 * (fast); outside through the home address (Cloudflare). The screens come from CineHarbor itself, so
 * they update with every CineHarbor release; this shell only updates when it changes (it checks).
 */
class MainActivity : Activity() {
    /** The WebView of the page, or null when there is none (not made yet, or thrown away). */
    private var web: WebView? = null
    /** WebViews taken out of the screen, to be destroyed on the next turn of the main thread. */
    private val dropped = ArrayList<WebView>()
    /** When the shown page's renderer crashed lately (main thread only; real crashes only, Rules.countsAsCrash). */
    private val rendererCrashes = ArrayList<Long>()
    /**
     * The path of the page thrown away while the app was out of sight (its renderer was lost), opened again when
     * the app comes back (reopenDropped); null when none waits. Main thread only.
     */
    private var reopenPath: String? = null
    /** Between onStart and onStop: the app is on the screen (main thread only). */
    private var visible = false
    private var chrome: WebChromeClient? = null
    private lateinit var root: FrameLayout
    private var fullscreen: View? = null
    private val main = Handler(Looper.getMainLooper())
    private val prefs by lazy { getSharedPreferences("cineharbor", MODE_PRIVATE) }
    private var base: String? = null
    /** Which screen is up (the page, or one of the small native screens). Main thread only. */
    private var screen = Rules.Screen.BLANK

    private val version: String
        get() = packageManager.getPackageInfo(packageName, 0).versionName ?: "?"

    @Suppress("DEPRECATION")
    private val versionCode: Long
        get() {
            val p = packageManager.getPackageInfo(packageName, 0)
            return if (Build.VERSION.SDK_INT >= 28) p.longVersionCode else p.versionCode.toLong()
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.parseColor("#0B0F19")
        window.navigationBarColor = Color.parseColor("#0B0F19")
        root = FrameLayout(this)
        root.setBackgroundColor(Color.parseColor("#0B0F19"))
        // Keep the page between the status bar, the navigation bar / gesture area, the camera cut-out
        // and the keyboard (Android 15 draws apps edge to edge).
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                v.setPadding(i.left, i.top, i.right, i.bottom)
            } else {
                @Suppress("DEPRECATION")
                v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            }
            insets
        }
        setContentView(root)
        AppLog.add("start", "version $version on Android ${Build.VERSION.RELEASE} (${Build.MANUFACTURER} ${Build.MODEL})")
        // Before anything reads them (the start's looks, the sign-in check, the bridge, the card): each saved address that
        // is a plain address is written back once in the app's one form (Rules.savedAddressFixed): host in small letters,
        // no slash at the end, as the WebView reports pages and as the app compares them. An outside address saved with
        // http:// on a public name, with no port of its own (or port 80, or 443, which speaks https), becomes https://;
        // with another port of its own it keeps its http (Rules.savedRemoteFixed). apply changes the value every reader
        // in the process sees at once (the card's service reads the same preferences).
        for ((key, outside) in listOf("lan" to false, "remote" to true)) {
            val saved = prefs.getString(key, null)
            Rules.savedAddressFixed(saved, outside)?.let { fixed ->
                prefs.edit().putString(key, fixed).apply()
                val toHttps = saved?.trim()?.startsWith("http://", ignoreCase = true) == true && fixed.startsWith("https://")
                AppLog.add("start", "the saved ${if (outside) "outside" else "home"} address was written back in the app's one form" +
                    if (toHttps) " (http:// made https://)" else " (small letters, no slash at the end)")
            }
        }
        // The cookie store is made here, on the main thread, before any thread asks it: connect's look at the
        // outside address, the sign-in check and the card's polls all ask it on threads of their own, and the
        // first of them used to make it there, before any WebView existed.
        try {
            CookieManager.getInstance()
        } catch (e: Exception) {
            AppLog.add("start", "the cookie store is not ready: ${e.message}")
        }
        // Android's answer to an install can arrive when the activity that installed is gone: it starts this one.
        // Handled here (onNewIntent only sees it while an activity lives), then the app starts as usual.
        if (savedInstanceState == null && intent?.action == ACTION_INSTALL_STATUS) onInstallStatus(intent, newActivity = true)
        // Recreated by Android (font or display size, language, or the process came back): the intent was
        // handled by the activity before this one, so it is not handled again; the page it showed comes back.
        if (savedInstanceState != null) restore(savedInstanceState) else handleIntent(intent, starting = true)
        watchNetwork()
        checkForUpdate()
        // Offline copies: on a plane the page cannot load; the copies on the phone open at once (the page still tries
        // behind them, and Back shows it).
        if (savedInstanceState == null) offlineAtStart()
        offlineWorkAtStart()
    }

    override fun onSaveInstanceState(out: Bundle) {
        super.onSaveInstanceState(out)
        out.putString(SAVED_BASE, base)
        // Also a page thrown away while the app was away (it has no WebView to ask): the new activity opens it.
        out.putString(SAVED_URL, Rules.pageToSave(screen, web?.url, base, reopenPath))
        out.putString(SAVED_SHARE, pendingShare)
        out.putBoolean(SAVED_LOGIN_HERE, loginHere)
        out.putLong(SAVED_LOGIN_AT, loginAt)
        // The setup link's question, if it is up: it comes back on the new activity (nothing was saved yet).
        pendingSetup?.let {
            out.putBoolean(SAVED_SETUP, true)
            out.putString(SAVED_SETUP_LAN, it.lan)
            out.putString(SAVED_SETUP_REMOTE, it.remote)
        }
    }

    /** The state the activity before this one saved: the same page on the same address, if still valid. */
    private fun restore(state: Bundle) {
        pendingShare = state.getString(SAVED_SHARE)
        loginHere = state.getBoolean(SAVED_LOGIN_HERE)
        loginAt = state.getLong(SAVED_LOGIN_AT)
        val savedBase = state.getString(SAVED_BASE)
        val path = Rules.restorePage(savedBase, state.getString(SAVED_URL), prefs.getString("lan", null), prefs.getString("remote", null))
        if (savedBase != null && path != null) {
            AppLog.add("start", "screen recreated by Android — the same page again")
            // The address is checked again in onResume (recheckRoute), in case the network changed meanwhile.
            openWeb(savedBase.trimEnd('/'), path)
        } else {
            connect()
        }
        // The setup question that was up: asked again, against the addresses saved now.
        if (state.getBoolean(SAVED_SETUP)) {
            val change = Rules.setupChange(prefs.getString("lan", null), prefs.getString("remote", null), state.getString(SAVED_SETUP_LAN), state.getString(SAVED_SETUP_REMOTE))
            if (change is Rules.SetupChange.Ask) askSetup(change)
        }
    }

    override fun onDestroy() {
        // Nothing of this activity may run after it is gone: the network watch, the posted work, the pages.
        netCallback?.let { cb ->
            try {
                getSystemService(android.net.ConnectivityManager::class.java)?.unregisterNetworkCallback(cb)
            } catch (e: Exception) {
                AppLog.add("connect", "cannot stop watching the network: ${e.message}")
            }
        }
        netCallback = null
        // Its window goes with this activity; not an answer (dismiss runs no cancel), and it was saved if up.
        setupDialog?.let { d ->
            setupDialog = null
            d.dismiss()
        }
        main.removeCallbacksAndMessages(null)
        web?.let { dropWeb(it) }
        // Destroyed now, not on the next turn: that turn would come after the activity is gone.
        main.removeCallbacks(destroyDropped)
        destroyDropped.run()
        super.onDestroy()
    }

    /**
     * Work handed back to the main thread by a network thread or a bridge call: dropped when the activity
     * has been destroyed meanwhile (a recreated activity has its own).
     */
    private fun onMain(work: () -> Unit) {
        main.post { if (!isDestroyed) work() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == ACTION_INSTALL_STATUS) {
            onInstallStatus(intent)
            return
        }
        handleIntent(intent, starting = false)
    }

    override fun onResume() {
        super.onResume()
        inFront = true
        // Coming back from "allow installing apps": carry on with the update the user asked for.
        if (askedPermission && ready != null && Build.VERSION.SDK_INT >= 26 && packageManager.canRequestPackageInstalls()) {
            askedPermission = false
            install(userAsked = true)
        }
        // Coming back to the app: look for a newer app again (at most every 10 minutes) — an app that
        // stays open for days must not miss its updates.
        if (System.currentTimeMillis() - lastCheck > 10 * 60_000L) checkForUpdate()
        // A card that kept running while the app was away polls the page's address (the recheck below tells
        // it again if the address changes).
        tellService()
        // What was held back while the app was away: the waiting screen's step, and the browser sign-in.
        if (screen == Rules.Screen.WAITING) takeWaitingStep()
        if (Rules.browserAtReturn(browserAsked, screen)) {
            AppLog.add("login", "back in the app — opening the sign-in in the browser now")
            prefs.getString("remote", null)?.let { openSignInBrowser(it) }
        }
        browserAsked = false
        // Left home (or came back) while the app was in the background: use the address that works now.
        recheckRoute("resume")
    }

    override fun onPause() {
        inFront = false
        super.onPause()
    }

    override fun onStart() {
        super.onStart()
        visible = true
        // The page Android ended while the app was out of sight comes back now, on the same path.
        reopenDropped()
        // The app's own look, which onStop removed, while home's refusing is still noted (Rules.selfLookAtReturn): the
        // return's look (onResume) is held back within 3 s of the last one, and a look that does run replaces this one
        // at its end. After reopenDropped, which forgets the note when it opens the page anew.
        Rules.selfLookAtReturn(refusingSince, screen, visible)?.let {
            stopSelfLook()
            main.postDelayed(selfLook, it)
        }
    }

    /**
     * Main thread: opens again the page thrown away while the app was away (Rules.reopenAtReturn), true when it
     * did. Nothing when a start chose meanwhile: its own screen or page is up.
     */
    private fun reopenDropped(): Boolean {
        val path = Rules.reopenAtReturn(screen, web != null, reopenPath) ?: return false
        val b = base ?: return false
        AppLog.add("web", "back in the app — the page Android ended meanwhile opens again")
        openWeb(b, path)
        return true
    }

    // ---------- home network or outside ----------

    /** A check runs (set on the main thread, cleared by its thread). */
    @Volatile private var rechecking = false
    /** Main thread only. */
    private var lastRecheck = 0L
    /** Between onResume and onPause (main thread only): only then may a check bring the browser up. */
    private var inFront = false
    /** When the page last asked to look again (SystemClock.elapsedRealtime), 0 for never. Main thread only. */
    private var lastPageRecheck = 0L
    /** One sign-in check at a time (they run on the recheck threads). */
    private val checkingSignIn = java.util.concurrent.atomic.AtomicBoolean(false)
    private var netCallback: android.net.ConnectivityManager.NetworkCallback? = null

    /**
     * Wi-Fi ↔ mobile data: check again which address to use. Android calls these on its own network thread:
     * handed to the main thread, where onResume and the page's lookAgain start a check too, so `rechecking`
     * and `lastRecheck` are read and set there (one check at a time; the check's own thread only clears
     * `rechecking` when it ends), and a call that comes after onDestroy does nothing (onMain).
     */
    private fun watchNetwork() {
        if (Build.VERSION.SDK_INT < 24 || netCallback != null) return
        val cm = getSystemService(android.net.ConnectivityManager::class.java) ?: return
        val cb = object : android.net.ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: android.net.Network) = onMain { recheckRoute("network changed") }
            override fun onLost(network: android.net.Network) = onMain { recheckRoute("network lost") }
        }
        try {
            cm.registerDefaultNetworkCallback(cb)
            netCallback = cb
        } catch (e: Exception) {
            AppLog.add("connect", "cannot watch the network: ${e.message}")
        }
    }

    /**
     * At home the app talks to the Mac directly; outside, through the home address. Chosen at start,
     * and again whenever the network changes, the app comes back, or the page says its requests keep
     * failing ("page"): the page that is open moves to the other address (same screen), so it never keeps
     * trying the home address from outside. Outside, the sign-in is checked too (checkSignIn). Main thread.
     */
    private fun recheckRoute(why: String) {
        val current = base ?: return
        val lan = prefs.getString("lan", null)?.takeIf { it.isNotBlank() }
        // A blank value counts as not saved, as in connect (an old setup link could save one).
        val remote = prefs.getString("remote", null)?.takeIf { it.isNotBlank() } ?: return
        if (rechecking) return
        val now = System.currentTimeMillis()
        if (why == "resume" && now - lastRecheck < 3000) return
        lastRecheck = now
        rechecking = true
        // What the re-checks before this one noted about home refusing the page, and the page they looked for.
        val since0 = refusingSince
        val last0 = refusingLast
        val pageAt = web
        thread {
            var outside = false
            try {
                // A moment for the new network to settle (only after a change of network).
                if (why != "resume" && why != "page" && why != SELF_LOOK) Thread.sleep(1500)
                // Home silent means outside; home refusing is CineHarbor restarting there (and home slow, busy), unless
                // CineHarbor answers at the outside address, or home has refused (or been slow to answer) the page on
                // it for a minute (Rules.recheck).
                // With no home address saved there is nothing to look at: outside. A look the page asked for
                // decides the same way.
                val choice = lan?.let {
                    val onLan = current.trimEnd('/') == it.trimEnd('/')
                    val l = probe("$it/api/health", LAN_PROBE_MS, withCookie = false)
                    val p = Rules.probeResult(l.status, l.connected, l.error, l.body)
                    val outsideLook = if (Rules.recheckAsksRemote(p, onLan)) probe("$remote/api/health", REMOTE_PROBE_MS, withCookie = true) else null
                    // Before the page moves outside because home refused (or was slow) and the outside address answered
                    // 200, home is looked at once more, here on this thread, before anything is posted: CineHarbor at
                    // home may have come back while the outside look was on its way (that 200 is then home's own answer),
                    // and the page in use would be reloaded outside for nothing (Rules.recheck). It costs one more look
                    // at home (the same limits as the first one: LAN_PROBE_MS to connect and again to read), only in
                    // that case; `rechecking` stays set meanwhile, so a look already running still turns others away.
                    val homeAgain = if (Rules.recheckLooksHomeAgain(p, onLan, outsideLook?.status)) {
                        probe("$it/api/health", LAN_PROBE_MS, withCookie = false).let { a -> Rules.probeResult(a.status, a.connected, a.error, a.body) }
                    } else null
                    val r = Rules.recheck(p, onLan, outsideLook?.status, homeAgain, since0, last0, SystemClock.elapsedRealtime())
                    val c = r.move
                    homeAgain?.let { a ->
                        AppLog.add("connect", "home address looked at again before moving outside ($why): ${a.name.lowercase()}" +
                            if (c == Rules.Recheck.STAY) " — CineHarbor is back at home: staying" else " — moving outside")
                    }
                    if (p == Rules.Probe.SLOW) {
                        AppLog.add("connect", "home address slow to answer ($why)" +
                            (outsideLook?.let { o -> " · outside ${o.status ?: "no answer"}" } ?: "") +
                            when (c) {
                                Rules.Recheck.STAY -> " — staying"
                                Rules.Recheck.WAIT -> " — for a minute now: waiting screen"
                                else -> " — CineHarbor answers outside"
                            })
                    }
                    if (p == Rules.Probe.REFUSED) {
                        AppLog.add("connect", "home address refused ($why): ${l.status ?: l.error?.take(160)}" +
                            (outsideLook?.let { o -> " · outside ${o.status ?: "no answer"}" } ?: "") +
                            when (c) {
                                Rules.Recheck.STAY -> " — staying"
                                Rules.Recheck.WAIT -> " — for a minute now: waiting screen"
                                else -> " — CineHarbor answers outside"
                            })
                    }
                    val auth = outsideLook?.let { o -> Rules.authCheck(o.status, o.location) }
                    onMain {
                        // Kept for the next re-check only while the page is the one this look was for (a move or a
                        // page opened anew meanwhile has forgotten it).
                        if (base == current && web === pageAt) {
                            refusingSince = r.refusingSince
                            refusingLast = r.refusingLast
                            // The app's own look 10 s after this one, while home refuses (or is slow for) the page:
                            // it replaces any one pending, and a look that found anything else removes it
                            // (Rules.selfLookAfter). The screen and `visible` are read here, when the look ended.
                            stopSelfLook()
                            Rules.selfLookAfter(r, screen, visible)?.let { main.postDelayed(selfLook, it) }
                        }
                        // The words follow this look: home slow, or refusing (CineHarbor starting again).
                        if (c == Rules.Recheck.WAIT) waitAfterRefusing(current, pageAt, r.refusingSince, auth, Rules.waitReason(p, hasRemote = true))
                    }
                    c
                } ?: Rules.Recheck.TO_REMOTE
                val want = when (choice) {
                    Rules.Recheck.TO_LAN -> lan ?: current
                    Rules.Recheck.TO_REMOTE -> remote
                    Rules.Recheck.STAY, Rules.Recheck.WAIT -> current
                }
                val toLan = choice == Rules.Recheck.TO_LAN
                val moves = want.trimEnd('/') != current.trimEnd('/')
                if (moves) {
                    AppLog.add("connect", "${if (toLan) "home network" else "outside"} ($why) — switching to $want")
                    // A move home follows a look that found CineHarbor there (Rules.recheckChoice: TO_LAN only on UP).
                    onMain { switchTo(want, homeAnswered = toLan) }
                }
                outside = (if (moves) want else current).trimEnd('/') == remote.trimEnd('/')
            } finally {
                rechecking = false
            }
            // Outside home (staying there or moving there): is the sign-in still good? Also after the probe's
            // flag is cleared, so a network change meanwhile is not turned away.
            if (outside) checkSignIn(remote, why)
        }
    }

    /**
     * When re-checks began to find home refusing (or slow to answer) the page on it with no 200 outside, and when one
     * last found it (SystemClock.elapsedRealtime; 0: not refusing). Main thread only. Forgotten when a re-check finds
     * anything else (Rules.recheck), when the page moves (switchTo) and when a page is opened anew (openWeb).
     */
    private var refusingSince = 0L
    private var refusingLast = 0L

    private fun forgetRefusing() {
        refusingSince = 0L
        refusingLast = 0L
        // Nothing noted, nothing to look at again by itself.
        stopSelfLook()
    }

    /**
     * The app's own look (Rules.selfLookAfter): posted on the main thread at the end of a look (recheckRoute's onMain)
     * that noted home refusing or slow for the page on it, 10 s after it ended; one at a time (each look's end removes
     * the one pending first). Removed on the main thread when the note is forgotten (a look that found anything else,
     * a move, a page opened anew: forgetRefusing), when any other screen takes the page's place (column), when the app
     * leaves the screen (onStop) and in onDestroy (with everything posted). When it fires it is an ordinary re-check
     * with no settling delay; while another look runs, `rechecking` turns it away, and that look's end decides whether
     * another follows.
     */
    private val selfLook = Runnable {
        if (isDestroyed) return@Runnable
        if (Rules.selfLookNow(refusingSince, screen, visible)) recheckRoute(SELF_LOOK)
    }

    private fun stopSelfLook() = main.removeCallbacks(selfLook)

    /**
     * Main thread: home has refused (or been slow to answer) the page on it for a minute ([since]), and CineHarbor
     * does not answer 200 outside. The waiting screen takes the page's place, its two minutes counted from [since],
     * with the words of the last look ([reason]); from there its own rules decide (the page again as soon as home
     * answers, outside when CineHarbor answers there, the sign-in or "not answering" at the end). [outside]: what
     * the look at the outside address said about the sign-in, for the waiting screen's "Sign in" button. Nothing
     * when the page moved or was opened anew while the look ran, when another screen is up, or while a start is
     * choosing (Rules.recheckWaitNow).
     */
    private fun waitAfterRefusing(lookedAt: String, page: WebView?, since: Long, outside: Rules.Auth?, reason: Rules.WaitReason) {
        if (base != lookedAt || web !== page || !Rules.recheckWaitNow(screen, connecting)) return
        AppLog.add("connect", "home has not answered the page for a minute and CineHarbor does not answer outside — waiting")
        if (outside != null) waitingOutside = outside
        showWaiting(Rules.pageToSave(screen, web?.url, base, reopenPath), reason, from = since)
    }

    /**
     * Recheck thread. A Cloudflare sign-in that ends while the page stays open was never noticed: the page
     * only fetches, and each fetch just fails. One plain request to the outside address, with the app's
     * cookie and without following redirects, tells: a redirect to Cloudflare's sign-in (or a 401) means
     * signed out (Rules.authCheck). Anything else, an error page while Core restarts or no answer, says
     * nothing, and nothing is done.
     */
    private fun checkSignIn(remote: String, why: String) {
        if (!checkingSignIn.compareAndSet(false, true)) return
        try {
            var status: Int? = null
            var location: String? = null
            var c: HttpURLConnection? = null
            try {
                val conn = URL("$remote/api/health").openConnection() as HttpURLConnection
                c = conn
                conn.instanceFollowRedirects = false
                conn.connectTimeout = 5000
                conn.readTimeout = 5000
                CookieManager.getInstance().getCookie(remote)?.let { conn.setRequestProperty("Cookie", it) }
                status = conn.responseCode
                location = conn.getHeaderField("Location")
            } catch (e: Exception) {
                // No answer: it says nothing about the sign-in.
            } finally {
                c?.disconnect()
            }
            val auth = Rules.authCheck(status, location)
            // Only the status: the redirect's address names the Cloudflare team.
            if (status != null && status != 200) AppLog.add("login", "sign-in check ($why): $status — ${auth.name.lowercase()}")
            if (auth == Rules.Auth.SIGNED_OUT) onMain { signedOut(remote) }
        } finally {
            checkingSignIn.set(false)
        }
    }

    /** Main thread: the sign-in check found the sign-in ended. Rules.openSignIn decides whether to ask now. */
    private fun signedOut(remote: String) {
        val onRemote = base?.trimEnd('/') == remote.trimEnd('/')
        // Cloudflare's own sign-in in the WebView ("Sign in here", the owner in the middle of it): not ours to reload.
        val pageOnBase = Rules.pageOnBase(web?.url, base)
        when (Rules.openSignIn(inFront, Rules.Auth.SIGNED_OUT, screen, onRemote, pageOnBase, loginHere, System.currentTimeMillis(), loginAt)) {
            Rules.SignIn.NOTHING -> {}
            Rules.SignIn.BROWSER -> {
                AppLog.add("login", "the sign-in has ended — signing in again")
                browserLogin()
            }
            Rules.SignIn.IN_APP -> {
                // "Sign in here" was chosen: the page again, so Cloudflare's sign-in comes up inside the app.
                val w = web ?: return
                AppLog.add("login", "the sign-in has ended — the page again, to sign in here")
                w.reload()
            }
        }
    }

    /**
     * The page on the other address (main thread). What that means depends on the screen that is up
     * (Rules.onMove): the page in place; the page again instead of "not answering"; or, behind the sign-in
     * screen, the page only when the move is home. Never a load into a WebView hidden behind a native screen.
     */
    private fun switchTo(target: String, homeAnswered: Boolean = false) {
        val toLan = target.trimEnd('/') == prefs.getString("lan", null)?.trimEnd('/')
        val w = web
        // The page's place, kept only when it is on the address in use (else the start page).
        val path = Rules.pathOf(w?.url, base)
        val move = Rules.onMove(screen, toLan, connecting)
        when (move) {
            Rules.Move.LOAD_HERE -> {
                base = target
                // The slow home's limit was for the page that leaves now, not for the one loaded in its place.
                clearSlowLoad()
                // No page to move (thrown away while the app was away): the return opens it on the new address.
                w?.loadUrl(target.trimEnd('/') + path)
            }
            Rules.Move.OPEN_PAGE -> {
                AppLog.add("connect", "the page comes back on the other address (it was not shown)")
                openWeb(target, path, homeAnswered)
            }
            Rules.Move.BASE_ONLY -> base = target
            // A connect is choosing (it opens what it chose), or the owner is on the address form.
            Rules.Move.NOTHING -> {}
        }
        // The page moved: home refusing it is no longer counted (Rules.recheck).
        if (move != Rules.Move.NOTHING) forgetRefusing()
        tellService()
    }

    /** Setup links, shared text, or a plain start. */
    private fun handleIntent(intent: Intent?, starting: Boolean) {
        val data = intent?.data
        if (data != null && data.scheme == "cineharbor" && data.host == "setup") {
            // Any page or chat can send this link: it only offers new addresses, and the owner says yes first.
            val change = try {
                Rules.setupChange(prefs.getString("lan", null), prefs.getString("remote", null), data.getQueryParameter("lan"), data.getQueryParameter("remote"))
            } catch (e: Exception) {
                Rules.SetupChange.Refused // a link Android cannot read (getQueryParameter throws on some)
            }
            when (change) {
                is Rules.SetupChange.Ask -> {
                    askSetup(change)
                    return
                }
                Rules.SetupChange.Refused -> AppLog.add("setup", "setup link refused: not a plain web address")
                null -> AppLog.add("setup", "setup link: these addresses are already saved")
            }
            // Nothing to ask: what a plain start does (below).
        }
        // A sign-in link that is not taken (none was asked for) goes on as a plain start, so a start by it is
        // never left on an empty screen.
        if (data != null && data.scheme == "cineharbor" && data.host == "auth" && receiveLogin(data)) return
        // The one read of an incoming Intent's extras here, inside a try (Rules.readShared): any app can share to the
        // app, and a share whose extras cannot be read is one log line, never the end of the app. (The install answer's
        // reads are in Rules.readInstallAnswer; `action` and `data` read no extras; the service is not exported.)
        if (intent?.action == Intent.ACTION_SEND) {
            when (val shared = Rules.readShared { intent.getStringExtra(Intent.EXTRA_TEXT) }) {
                is Rules.Shared.Text -> {
                    pendingShare = shared.text
                    if (!starting && web != null && base != null) openShared()
                }
                is Rules.Shared.Unreadable -> AppLog.add("share", "a shared text that could not be read (${shared.why}) — ignored")
                Rules.Shared.None -> {}
            }
        }
        // No page: a start, unless the page Android ended while the app was away can simply come back.
        if (starting || (web == null && !reopenDropped())) connect()
    }

    /** The setup link's question while it is up, and what it offers (main thread only). */
    private var setupDialog: AlertDialog? = null
    private var pendingSetup: Rules.SetupChange.Ask? = null

    /**
     * Asks before a setup link changes the saved addresses, showing only the addresses that change. One
     * question at a time: a newer link replaces the open question. Nothing is saved without "Change" (or
     * "Set", on a phone with nothing saved); Cancel, Back and a tap outside change nothing.
     */
    private fun askSetup(change: Rules.SetupChange.Ask) {
        // dismiss() does not run the cancel listener, so the question replaced is not counted as a "no".
        setupDialog?.let { old ->
            setupDialog = null
            old.dismiss()
        }
        pendingSetup = change
        val q = Rules.setupQuestion(change)
        val d = AlertDialog.Builder(this).setTitle(q.title).setMessage(q.message).setCancelable(true).create()
        // Each answer acts only for the question still up (a replaced one, or a second tap, does nothing).
        d.setButton(android.content.DialogInterface.BUTTON_POSITIVE, q.yes) { _, _ -> if (setupDialog === d) acceptSetup(change) }
        d.setButton(android.content.DialogInterface.BUTTON_NEGATIVE, Rules.SETUP_CANCEL) { _, _ -> if (setupDialog === d) refuseSetup() }
        d.setOnCancelListener { if (setupDialog === d) refuseSetup() }
        d.setCanceledOnTouchOutside(true)
        setupDialog = d
        d.show()
        AppLog.add("setup", "setup link: asking before the home addresses change")
    }

    /** Main thread: the page's word on the home's addresses (Bridge.setServers). */
    private fun pageServers(lan: String?, remote: String?) {
        val step = Rules.pageServers(prefs.getString("lan", null), prefs.getString("remote", null), lan, remote, cancelledSetups, pendingSetup)
        when (step) {
            Rules.PageServers.Same, Rules.PageServers.AskingAlready -> {}
            Rules.PageServers.NotAddress -> AppLog.add("setup", "the page sent a home address that is not a plain web address — not used")
            Rules.PageServers.CancelledBefore -> AppLog.add("setup", "the page sent home addresses the owner refused already — not asked again")
            is Rules.PageServers.Ask -> {
                AppLog.add("setup", "the page sent new home addresses — asking the owner")
                askSetup(step.change)
            }
        }
    }

    private fun acceptSetup(change: Rules.SetupChange.Ask) {
        setupDialog = null
        pendingSetup = null
        val e = prefs.edit()
        change.lan?.let { e.putString("lan", it) }
        change.remote?.let { e.putString("remote", it) }
        e.apply()
        AppLog.add("setup", "home addresses changed from the setup link (the owner said yes)")
        connect(again = true)
    }

    private fun refuseSetup() {
        setupDialog = null
        // Not asked again by the page for these addresses until the app starts again (Rules.pageServers).
        pendingSetup?.let { cancelledSetups.add(it) }
        pendingSetup = null
        AppLog.add("setup", "setup link refused by the owner — nothing changed")
        // The link started the app and nothing is shown yet: start as usual, with the addresses as they were.
        if (screen == Rules.Screen.BLANK) connect()
    }

    private var pendingShare: String? = null

    /**
     * A shared IMDb link or title: search for it in CineHarbor. Only while the page is the screen
     * (Rules.shareNow); behind a native screen it waits for the next page that opens (onPageFinished).
     */
    private fun openShared() {
        val text = pendingShare ?: return
        if (!Rules.shareNow(screen)) return
        val w = web ?: return
        pendingShare = null
        val imdb = Regex("tt\\d{6,10}").find(text)?.value
        val q = imdb ?: text.replace(Regex("https?://\\S+"), "").trim().ifEmpty { text }
        val kind = if (Regex("/tv/|series", RegexOption.IGNORE_CASE).containsMatchIn(text)) "tv" else "movies"
        w.loadUrl("$base/$kind?q=" + Uri.encode(q))
    }

    /** Home (Mac on this network) if it answers quickly, else the home address. */
    @Volatile private var connecting = false
    private var browserLoginAt = 0L

    /** A connect asked for while one was choosing, with addresses that changed meanwhile (main thread only). */
    private var connectAgain = false

    /**
     * [again]: the saved addresses just changed, so a connect already choosing must not open the old one.
     * Home is looked at first; what its answer means is Rules.probeResult, and the choice Rules.startChoice:
     * home answering opens home; home silent opens the outside address; home refusing (CineHarbor restarting
     * there) opens the outside address only when CineHarbor answers there, and otherwise waits.
     */
    private fun connect(again: Boolean = false) {
        val lan = prefs.getString("lan", null)?.takeIf { it.isNotBlank() }
        val remote = prefs.getString("remote", null)?.takeIf { it.isNotBlank() }
        if (Rules.setupFirst(lan, remote)) {
            showSetup()
            return
        }
        // Once at a time (a second call while choosing would open the page — and the sign-in — twice).
        if (connecting) {
            if (again) connectAgain = true
            return
        }
        connecting = true
        // A retry of the waiting screen keeps that screen up while it looks (no flash of another one).
        val waiting = waitingSince != 0L
        if (screen != Rules.Screen.WAITING) showMessage("CineHarbor…")
        thread {
            val home = lan?.let { probe("$it/api/health", LAN_PROBE_MS, withCookie = false) }
            val lanProbe = home?.let { Rules.probeResult(it.status, it.connected, it.error, it.body) }
            val outside = if (remote != null && Rules.askRemote(lanProbe, hasRemote = true, waiting = waiting)) {
                probe("$remote/api/health", REMOTE_PROBE_MS, withCookie = true)
            } else {
                null
            }
            val choice = Rules.startChoice(lanProbe, outside?.status, remote != null, waiting)
            val chosen = when (choice) {
                Rules.Start.LAN -> lan ?: remote
                Rules.Start.REMOTE -> remote ?: lan
                Rules.Start.WAIT -> null
            }
            // Only statuses and the error's own words: no cookie, and the outside address is in the prefs anyway.
            val seen = "home ${lanProbe?.name?.lowercase() ?: "not saved"}" +
                (if (lanProbe != null && lanProbe != Rules.Probe.UP) " (${home?.status ?: home?.error?.take(160)})" else "") +
                (outside?.let { " · outside ${it.status ?: "no answer"}" } ?: "")
            AppLog.add("connect", when (choice) {
                Rules.Start.LAN -> "home network ($chosen) — $seen"
                Rules.Start.REMOTE -> "remote ($chosen) — $seen"
                Rules.Start.WAIT -> "CineHarbor does not answer — waiting — $seen"
            })
            onMain {
                connecting = false
                // What the outside address said about the sign-in, for the end of a waiting (waitingGivesUp).
                if (outside != null) waitingOutside = Rules.authCheck(outside.status, outside.location)
                if (connectAgain) {
                    // Chosen from addresses that are no longer the saved ones: choose again.
                    connectAgain = false
                    connect()
                } else if (chosen == null) {
                    // Only in place of what the look left up: the waiting screen (a retry) or its own message.
                    if (Rules.lookEndWaits(screen)) showWaiting(null, Rules.waitReason(lanProbe, hasRemote = remote != null))
                    else AppLog.add("connect", "another screen took the place of the look's while it ran — left as it is")
                } else {
                    // A retry of the waiting screen opens the page that failed, not the start page. A page on home
                    // gets twenty seconds to finish loading unless this look found CineHarbor there (openWeb).
                    openWeb(chosen, if (waitingSince != 0L) waitingPath else "/", homeAnswered = Rules.startFoundHome(choice, lanProbe))
                }
            }
        }
    }

    /**
     * One look at an address: its status, whether the connection was made, why it failed, and the start of a
     * 200's body (Rules.healthOk: only CineHarbor's own answer counts as home answering).
     */
    private class Looked(val status: Int?, val connected: Boolean, val error: String?, val location: String? = null, val body: String? = null)

    /**
     * Network thread. Redirects are not followed (the outside address sends a signed-out look to Cloudflare's
     * sign-in). The connection is made first on its own, so a failure after it (a cut, no answer in time)
     * is known to come from a machine at that address: Rules.probeResult reads it as refused, not as silent.
     */
    private fun probe(url: String, timeoutMs: Int, withCookie: Boolean): Looked {
        var c: HttpURLConnection? = null
        var connected = false
        var status: Int? = null
        var location: String? = null
        return try {
            val conn = URL(url).openConnection() as HttpURLConnection
            c = conn
            conn.instanceFollowRedirects = false
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            if (withCookie) CookieManager.getInstance().getCookie(url)?.let { conn.setRequestProperty("Cookie", it) }
            conn.connect()
            connected = true
            status = conn.responseCode
            location = conn.getHeaderField("Location")
            // A 200's body, a few hundred bytes at most: is it CineHarbor's own answer?
            val body = if (status == 200) readStart(conn) else null
            Looked(status, true, null, location, body)
        } catch (e: Exception) {
            // The message of every cause: Android puts "ECONNREFUSED (Connection refused)" in the outer one or below.
            val why = generateSequence<Throwable>(e) { it.cause }.take(4).joinToString(" | ") { "${it.javaClass.simpleName}: ${it.message}" }
            // A status that came before the failure (the body did not) is kept: Rules.probeResult reads it.
            Looked(status, connected, why, location)
        } finally {
            c?.disconnect()
        }
    }

    /** The start of an answer's body: Rules.HEALTH_BODY_MAX bytes and one more, so a longer body shows as longer. */
    private fun readStart(conn: HttpURLConnection): String {
        val buf = ByteArray(Rules.HEALTH_BODY_MAX + 1)
        var n = 0
        conn.inputStream.use { input ->
            while (n < buf.size) {
                val r = input.read(buf, n, buf.size - n)
                if (r < 0) break
                n += r
            }
        }
        return String(buf, 0, n, Charsets.UTF_8)
    }

    private fun hostOf(url: String?): String? = try { Uri.parse(url).host } catch (e: Exception) { null }

    /** Pages that stay inside the app: CineHarbor itself and the Cloudflare login. */
    private fun ours(uri: Uri): Boolean {
        val h = uri.host ?: return false
        val mine = listOfNotNull(hostOf(prefs.getString("lan", null)), hostOf(prefs.getString("remote", null)))
        return h in mine || h.endsWith(".cloudflareaccess.com") || h == "cloudflareaccess.com" || loginHost(h)
    }

    /**
     * Pages of the login itself (Cloudflare Access sign-in with a Cloudflare account, its checks): they
     * stay inside the app, so the login ends in the app and not in the browser.
     */
    private fun loginHost(h: String): Boolean =
        h == "dash.cloudflare.com" || h == "challenges.cloudflare.com" || h == "cloudflare.com" || h.endsWith(".cloudflare.com")

    /**
     * A new WebView with [url] as the address in use, opened on [path] of it ("/" opens [url] itself). A page on
     * the home address gets twenty seconds to finish loading, then the waiting screen (Rules.slowLoadLimited),
     * unless [homeAnswered]: the opening was decided by a look that had just found CineHarbor up there (a start
     * that found home up, a move home found by a re-check). Every other opening on home has no look behind it
     * (a restore after a recreation or a process end, a page reopened after its renderer was lost) or a look that
     * did not find CineHarbor (home slow, or silent with only home saved).
     */
    @SuppressLint("SetJavaScriptEnabled")
    private fun openWeb(url: String, path: String = "/", homeAnswered: Boolean = false) {
        base = url
        screen = Rules.Screen.WEB
        // A page thrown away while the app was away is replaced by this one.
        reopenPath = null
        root.removeAllViews()
        // Only the timer: a waiting that ran ends when this page is up (onPageFinished), not before, so a page
        // that fails again goes on with the same two minutes.
        main.removeCallbacks(retryWaiting)
        // A limit was for the page before (this page gets its own below, when it is on home).
        clearSlowLoad()
        // A page opened anew: home refusing the one before is no longer counted (Rules.recheck).
        forgetRefusing()
        // The page before stops for good (its timers, its bridge), not only out of sight.
        web?.let { dropWeb(it) }
        val w = WebView(this)
        web = w
        w.setBackgroundColor(Color.parseColor("#0B0F19"))
        val s = w.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.mediaPlaybackRequiresUserGesture = false
        s.userAgentString = s.userAgentString + " CineHarborApp/" + version
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(w, true)
        w.addJavascriptInterface(Bridge(w), BRIDGE)
        // Every callback first asks whether its WebView is still the current one: a page that was replaced
        // may still finish a load or fail one before it is destroyed, and must not change the screen.
        w.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                if (view !== web) true else route(request.url)

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (view !== web) return
                if (request.isForMainFrame) {
                    AppLog.add("error", "${error.errorCode} ${error.description} — ${request.url}")
                    val remote = prefs.getString("remote", null)?.takeIf { it.isNotBlank() }
                    val failed = request.url.toString()
                    val onBase = hostOf(failed) == hostOf(base)
                    val baseIsRemote = remote != null && hostOf(base) == hostOf(remote)
                    when (Rules.loadError(onBase, baseIsRemote, remote != null, error.description?.toString())) {
                        // The Mac refused the page: CineHarbor is restarting at home (not "left home").
                        Rules.LoadError.WAIT -> {
                            AppLog.add("connect", "home address refused the page — waiting for CineHarbor")
                            showWaiting(failed, Rules.WaitReason.RESTARTING)
                        }
                        // The home address does not answer (left home): the remote one instead.
                        Rules.LoadError.TO_REMOTE -> {
                            AppLog.add("connect", "home address not answering — switching to $remote")
                            switchTo(remote ?: return)
                        }
                        Rules.LoadError.OFFLINE -> showOffline()
                    }
                }
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (response.statusCode >= 500 || request.isForMainFrame) AppLog.add("http", "${response.statusCode} ${request.url.path}")
                if (view !== web) return
                // Cloudflare's "cannot reach the Mac" page used to stay up for good: the waiting screen tries again.
                val ofBase = request.isForMainFrame && hostOf(request.url.toString()) == hostOf(base)
                if (Rules.httpErrorWaits(response.statusCode, ofBase, screen)) {
                    AppLog.add("connect", "the page got ${response.statusCode} — CineHarbor is not reachable now, waiting")
                    // The screen first: a stop may end the load at once, and that end must not count as the page up.
                    showWaiting(request.url.toString(), Rules.WaitReason.RESTARTING)
                    view.stopLoading()
                }
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                if (view !== web) return
                // The sign-in page (reached by a redirect): sign in in the browser instead.
                if (wantsBrowserLogin(Uri.parse(url))) {
                    view.stopLoading()
                    browserLogin()
                }
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (view !== web) return
                // The page is up on its address (an error page would have put the waiting or "not answering"
                // screen up before this): a waiting that ran is over.
                if (screen == Rules.Screen.WEB && hostOf(url) == hostOf(base)) {
                    endWaiting()
                    // A slow home answered in time: its page stays.
                    clearSlowLoad()
                }
                // openShared waits while a native screen is up (an error page finishing behind "not answering").
                if (pendingShare != null && hostOf(url) == hostOf(base)) openShared()
            }

            // The page's own process crashed, or Android ended it to free memory (Android 8+). Without this,
            // WebView ends the whole app, and the playback notification with it. Returning true keeps the app.
            // Main thread. While the app is out of sight the page is not loaded again: it waits for the return
            // (reopenDropped), and only real crashes count toward the stop on "not answering".
            @android.annotation.TargetApi(26)
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                val now = System.currentTimeMillis()
                val current = view === web
                val crashed = detail.didCrash()
                val what = Rules.rendererGone(current, screen, visible, crashed, rendererCrashes, now)
                val path = Rules.pathOf(view.url, base)
                AppLog.add("web", "page process ${if (crashed) "crashed" else "ended by Android"} (${if (current) "current page" else "old page"}): ${what.name.lowercase()}")
                dropWeb(view)
                if (Rules.countsAsCrash(what, crashed)) {
                    val kept = Rules.recentCrashes(rendererCrashes, now)
                    rendererCrashes.clear()
                    rendererCrashes.addAll(kept)
                    rendererCrashes.add(now)
                }
                when (what) {
                    Rules.RendererGone.RELOAD -> base?.let { openWeb(it, path) } ?: connect()
                    // The screen stays the page's (`screen` is WEB, with no WebView) until the app comes back.
                    Rules.RendererGone.RELOAD_AT_RETURN -> reopenPath = path
                    Rules.RendererGone.SHOW_OFFLINE -> showOffline()
                    Rules.RendererGone.DROP_OLD -> {}
                }
                return true
            }
        }
        chrome = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) AppLog.add("js", "${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }

            // Trailers in full screen.
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (w !== web) {
                    callback.onCustomViewHidden()
                    return
                }
                fullscreen = view
                root.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            }

            override fun onHideCustomView() {
                fullscreen?.let { root.removeView(it) }
                fullscreen = null
            }
        }
        w.webChromeClient = chrome
        // APK and other downloads: let the browser handle them.
        w.setDownloadListener { dl, _, _, _, _ -> openExternal(dl) }
        root.addView(w)
        w.loadUrl(if (path == "/") url else url.trimEnd('/') + path)
        if (Rules.slowLoadLimited(url, prefs.getString("lan", null), homeAnswered)) armSlowLoad()
        tellService()
    }

    /**
     * Takes a WebView out for good: its page stops, loses the bridge, and the WebView is destroyed on the
     * next turn of the main thread (never inside one of its own callbacks, which may be running now).
     * Only for the WebView being replaced or thrown away, never for one that should stay on screen.
     */
    private fun dropWeb(old: WebView) {
        if (old === web) {
            web = null
            // A full-screen video belongs to that page.
            fullscreen?.let { root.removeView(it) }
            fullscreen = null
        }
        old.stopLoading()
        root.removeView(old)
        old.removeJavascriptInterface(BRIDGE)
        if (dropped.none { it === old }) dropped.add(old)
        main.post(destroyDropped)
    }

    private val destroyDropped = Runnable {
        val all = dropped.toList()
        dropped.clear()
        for (w in all) {
            try {
                w.destroy()
            } catch (e: Exception) {
                AppLog.add("web", "an old page could not be destroyed: ${e.message}")
            }
        }
    }

    /** True when the link was handled outside the web view. */
    private fun route(uri: Uri): Boolean {
        val scheme = uri.scheme ?: return false
        if (wantsBrowserLogin(uri)) {
            browserLogin()
            return true
        }
        if ((scheme == "http" || scheme == "https") && ours(uri)) return false
        if (scheme == "cineharbor") {
            handleIntent(Intent(Intent.ACTION_VIEW, uri), starting = false)
            return true
        }
        if (scheme == "intent") {
            try {
                val i = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                try {
                    startActivity(i)
                } catch (e: ActivityNotFoundException) {
                    i.getStringExtra("browser_fallback_url")?.let { openExternal(it) }
                }
            } catch (e: Exception) {
                AppLog.add("link", "could not open ${uri.toString().take(120)}: ${e.message}")
            }
            return true
        }
        openExternal(uri.toString())
        return true
    }

    private fun shareText(title: String, text: String) {
        try {
            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text).putExtra(Intent.EXTRA_SUBJECT, title)
            startActivity(Intent.createChooser(send, title.ifBlank { null }))
        } catch (e: Exception) {
            AppLog.add("share", "no share sheet: ${e.javaClass.simpleName}")
        }
    }

    private fun openExternal(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
            AppLog.add("link", "no app for ${url.take(120)}")
        }
    }

    @Deprecated("Back button")
    override fun onBackPressed() {
        if (fullscreen != null) {
            chrome?.onHideCustomView()
            return
        }
        val w = web
        if (w != null && w.canGoBack()) w.goBack() else @Suppress("DEPRECATION") super.onBackPressed()
    }

    // ---------- small native screens ----------

    private fun column(): LinearLayout {
        // A native screen takes the page's place: the app's own look waits for the page (Rules.selfLookNow).
        stopSelfLook()
        root.removeAllViews()
        val col = LinearLayout(this)
        col.orientation = LinearLayout.VERTICAL
        col.gravity = Gravity.CENTER
        col.setPadding(64, 64, 64, 64)
        root.addView(col, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        return col
    }

    private fun text(col: LinearLayout, s: String, size: Float = 16f, color: String = "#E5E7EB"): TextView {
        val t = TextView(this)
        t.text = s
        t.textSize = size
        t.setTextColor(Color.parseColor(color))
        t.gravity = Gravity.CENTER
        t.setPadding(0, 16, 0, 16)
        col.addView(t)
        return t
    }

    // ---------- signing in outside home ----------
    //
    // Outside home, Cloudflare asks who you are. Google (and Apple) refuse to sign in inside an app,
    // so the sign-in happens in the browser: CineHarbor's /app-login page there hands the sign-in back
    // to the app (cineharbor://auth), which keeps it like the browser does.

    private var loginAt = 0L
    /** A browser sign-in was asked for while the app was in the background: opened at the return. Main thread. */
    private var browserAsked = false
    /** "Sign in here" was chosen (or a sign-in just came back): let the page sign in inside the app. */
    private var loginHere = false

    private fun wantsBrowserLogin(uri: Uri): Boolean {
        val h = uri.host ?: return false
        if (!h.endsWith(".cloudflareaccess.com") || loginHere) return false
        // The same minute of grace as a signed-out check (Rules.openSignIn), from the same constant.
        return prefs.getString("remote", null) != null && System.currentTimeMillis() - loginAt > Rules.LOGIN_GRACE_MS
    }

    private fun browserLogin() {
        val remote = prefs.getString("remote", null) ?: return
        // The sign-in page can be reached twice in a row (redirect + page start): open the browser once.
        if (System.currentTimeMillis() - browserLoginAt < 5000) return
        browserLoginAt = System.currentTimeMillis()
        endWaiting()
        val col = column()
        screen = Rules.Screen.SIGNIN
        text(col, "התחברות", 20f)
        text(col, "ההתחברות נפתחת בדפדפן (גוגל לא מאפשרת להתחבר מתוך אפליקציות). בסוף היא חוזרת לכאן לבד.\nSigning in opens in the browser and comes back here by itself.", 14f, "#9CA3AF")
        val again = Button(this)
        again.text = "פתח שוב בדפדפן · Open the browser again"
        again.setOnClickListener { openSignInBrowser(remote) }
        col.addView(again)
        val here = Button(this)
        here.text = "התחבר כאן (מייל וקוד) · Sign in here"
        here.setOnClickListener {
            loginHere = true
            openWeb(remote)
        }
        col.addView(here)
        when (Rules.browserSignIn(inFront)) {
            Rules.BrowserSignIn.OPEN -> {
                AppLog.add("login", "signing in in the browser")
                openSignInBrowser(remote)
            }
            // The sign-in screen is up, and the browser waits for the owner's return (onResume).
            Rules.BrowserSignIn.AT_RETURN -> {
                browserAsked = true
                AppLog.add("login", "the sign-in is needed while the app is in the background — the browser opens when it comes back")
            }
        }
    }

    /**
     * The browser sign-in (CineHarbor's /app-login there hands the sign-in back to the app). The one place it
     * opens: when, is noted in the saved settings (the app may be ended while the browser is in front), and only
     * a link that comes back within 15 minutes of it is taken (Rules.authLinkAccepted).
     */
    private fun openSignInBrowser(remote: String) {
        prefs.edit().putLong(PREF_SIGN_IN_ASKED, SystemClock.elapsedRealtime()).apply()
        openExternal("$remote/app-login")
    }

    /**
     * cineharbor://auth?t=… from the browser: the sign-in, kept for the home address. True when it was taken.
     * Any page or chat can send such a link: it is taken only for a sign-in the app opened the browser for.
     */
    private fun receiveLogin(data: Uri): Boolean {
        if (!Rules.authLinkAccepted(prefs.getLong(PREF_SIGN_IN_ASKED, Rules.SIGN_IN_NOT_ASKED), SystemClock.elapsedRealtime())) {
            AppLog.add("login", "a sign-in link came that no sign-in in the browser asked for — ignored")
            return false
        }
        val t = try { data.getQueryParameter("t") } catch (e: Exception) { null }
        val remote = prefs.getString("remote", null)
        if (t == null || remote == null || t.length !in 20..8000 || !Regex("^[A-Za-z0-9._-]+$").matches(t)) {
            AppLog.add("login", "sign-in from the browser was not usable")
            return false
        }
        // Once: the next link needs a new sign-in in the browser.
        prefs.edit().remove(PREF_SIGN_IN_ASKED).apply()
        val cm = CookieManager.getInstance()
        cm.setCookie(remote, "CF_Authorization=$t; Path=/; Secure; HttpOnly")
        cm.flush()
        loginAt = System.currentTimeMillis()
        AppLog.add("login", "signed in (from the browser)")
        openWeb(remote)
        return true
    }

    private fun showMessage(s: String) {
        val col = column()
        screen = Rules.Screen.MESSAGE
        text(col, s, 18f)
    }

    private fun showOffline() {
        endWaiting()
        val col = column()
        screen = Rules.Screen.OFFLINE
        text(col, Rules.OFFLINE_TITLE, 20f)
        text(col, "בדוק שה-Mac דלוק ומחובר לאינטרנט.\nCineHarbor is not answering — is the Mac on?", 14f, "#9CA3AF")
        val retry = Button(this)
        retry.text = Rules.RETRY
        retry.setOnClickListener { connect() }
        col.addView(retry)
        val change = Button(this)
        change.text = "שנה כתובת · Change address"
        change.setOnClickListener { showSetup() }
        col.addView(change)
        // Offline copies: what is on the phone plays without the Mac. Opened by itself the first time in a run.
        val copies = offlineCopies()
        if (copies > 0) {
            val phone = Button(this)
            phone.text = OFFLINE_BUTTON
            phone.setOnClickListener { openOffline("the On the phone button") }
            col.addView(phone)
        }
        if (Offline.openWhenNotAnswering(offlineOpened, copies)) openOffline("CineHarbor does not answer")
    }

    // ---------- offline copies for a flight ----------

    /** The copies whole on the phone (a small file read; main thread is fine). */
    private fun offlineCopies(): Int = try {
        OfflineWork.store(this).read().count { it.copied && !it.removed }
    } catch (e: Exception) {
        0
    }

    /** Main thread: "On the phone", the native screen of the copies. */
    private fun openOffline(why: String) {
        offlineOpened = true
        AppLog.add("offline", "opening On the phone ($why)")
        try {
            startActivity(Intent(this, OfflineActivity::class.java))
        } catch (e: Exception) {
            AppLog.add("offline", "On the phone did not open: ${e.javaClass.simpleName}")
        }
    }

    /**
     * Has the phone a connection that reaches the internet? Android's own check (VALIDATED): a plane's Wi-Fi before its
     * sign-in, or no network at all, is not one.
     */
    private fun connectedNow(): Boolean = try {
        val cm = getSystemService(android.net.ConnectivityManager::class.java)
        val caps = cm?.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        caps != null && caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    } catch (e: Exception) {
        // Not known: the page decides, as before.
        true
    }

    /** A fresh start with no connection and copies on the phone: straight to them (Offline.openAtStart). */
    private fun offlineAtStart() {
        if (Offline.openAtStart(connectedNow(), offlineCopies())) openOffline("the app started with no connection")
    }

    /** With copies kept or asked: the 6-hour look on Wi-Fi stays scheduled, and anything owed to Core is sent. */
    private fun offlineWorkAtStart() {
        val items = try { OfflineWork.store(this).read() } catch (e: Exception) { emptyList() }
        if (items.isEmpty()) return
        OfflineWork.everySixHours(this)
        // Also when nothing is owed: the report's run fetches new or changed subtitles on any network (small files).
        OfflineWork.report(this)
    }

    // ---------- waiting while CineHarbor restarts ----------

    /**
     * When the waiting began (SystemClock.elapsedRealtime), 0 when none runs; and the page it should open
     * again. Main thread only. Kept while its retries open the page and the page fails again, so the two
     * minutes are counted once; ended by a page that is up, "not answering", the address form or the sign-in.
     */
    private var waitingSince = 0L
    private var waitingPath = "/"
    /** What the last look at the outside address during this waiting said about the sign-in; null: not asked. */
    private var waitingOutside: Rules.Auth? = null
    /** The words the waiting screen shows now, and whether it has "Sign in" (null: it is not built). Main thread only. */
    private var waitingShown: Pair<Rules.WaitReason, Boolean>? = null

    /**
     * A page opened on home with no look that just found CineHarbor there (SystemClock.elapsedRealtime), 0 when no
     * limit runs; and that page's WebView. Main thread only. Cleared when the page finishes loading on its address,
     * by a move in place, and by every openWeb (which arms it again for its own page on home).
     */
    private var slowLoadAt = 0L
    private var slowLoadWeb: WebView? = null

    /** Main thread, at the end of openWeb, for a page on home that no look just found up (Rules.slowLoadLimited). */
    private fun armSlowLoad() {
        slowLoadAt = SystemClock.elapsedRealtime()
        slowLoadWeb = web
        main.removeCallbacks(slowLoadCheck)
        main.postDelayed(slowLoadCheck, Rules.SLOW_LOAD_MS)
    }

    private fun clearSlowLoad() {
        main.removeCallbacks(slowLoadCheck)
        slowLoadAt = 0L
        slowLoadWeb = null
    }

    /**
     * Twenty seconds after a page was opened on home with no look that found CineHarbor there: if it has not
     * finished loading, the waiting screen (Rules.slowLoadWaits), which tries again every 5 s and ends after two
     * minutes. A home that takes the connection and never answers used to leave an empty page for good.
     */
    private val slowLoadCheck = Runnable {
        if (isDestroyed) return@Runnable
        val w = web
        val due = Rules.slowLoadWaits(slowLoadAt, SystemClock.elapsedRealtime(), screen, w != null && w === slowLoadWeb)
        clearSlowLoad()
        if (!due) return@Runnable
        AppLog.add("connect", "home is slow: the page did not load within ${Rules.SLOW_LOAD_MS / 1000} s — waiting")
        // The screen first, as for Cloudflare's error page: the load stopped after it must not count as the page up.
        showWaiting(Rules.pageToSave(screen, w?.url, base, reopenPath), Rules.WaitReason.SLOW)
        w?.stopLoading()
    }

    /**
     * CineHarbor does not answer for now (it restarts several times a day): say so, and try again every 5 s
     * by itself (connect, which keeps this screen up while it looks). After two minutes of it, the
     * "not answering" screen (Rules.waitingOver). [failedUrl]: the page that failed, opened again after.
     */
    private fun showWaiting(failedUrl: String?, reason: Rules.WaitReason, from: Long = 0L) {
        val now = SystemClock.elapsedRealtime()
        if (waitingSince == 0L) waitingPath = failedUrl?.let { Rules.pathOf(it, base) } ?: "/"
        // [from]: a waiting that began before the screen came (home refusing the page for a minute already).
        waitingSince = Rules.waitingSince(waitingSince, if (from != 0L) from else now)
        // At the end of a look, connect has cleared `connecting` already; a failed page load while a look runs
        // leaves the step to that look (its end comes back here).
        val step = Rules.waitingStep(inFront, connecting, Rules.waitingOver(waitingSince, now))
        if (step == Rules.WaitStep.GIVE_UP) {
            giveUpWaiting()
            return
        }
        // One retry pending at a time.
        main.removeCallbacks(retryWaiting)
        // Built again only when what it shows changes: its words (the last look found home slow, or refusing), and
        // the "Sign in" button (the last look at the outside address said the sign-in has ended, or not).
        val signIn = Rules.signInButton(waitingOutside)
        if (screen != Rules.Screen.WAITING || waitingShown != reason to signIn) {
            val col = column()
            screen = Rules.Screen.WAITING
            waitingShown = reason to signIn
            text(col, Rules.waitingTitle(reason), 20f)
            text(col, Rules.waitingText(reason), 14f, "#9CA3AF")
            val retry = Button(this)
            retry.text = Rules.RETRY
            retry.setOnClickListener { connect() }
            col.addView(retry)
            if (signIn) {
                val out = Button(this)
                out.text = Rules.SIGN_IN_OUTSIDE
                out.setOnClickListener { signInFromWaiting() }
                col.addView(out)
            }
        }
        // In the background nothing is pending (LATER): the return takes the step (onResume).
        if (step == Rules.WaitStep.RETRY) main.postDelayed(retryWaiting, Rules.WAITING_RETRY_MS)
    }

    /** Main thread, posted by showWaiting (removed by onDestroy with everything posted). */
    private val retryWaiting = Runnable {
        if (isDestroyed || screen != Rules.Screen.WAITING) return@Runnable
        takeWaitingStep()
    }

    /**
     * The waiting screen's next step (Rules.waitingStep): look again, give up after two minutes, or nothing
     * while the app is away or a look already runs. Main thread, with the waiting screen up.
     */
    private fun takeWaitingStep() {
        main.removeCallbacks(retryWaiting)
        when (Rules.waitingStep(inFront, connecting, Rules.waitingOver(waitingSince, SystemClock.elapsedRealtime()))) {
            Rules.WaitStep.LATER -> {}
            Rules.WaitStep.GIVE_UP -> giveUpWaiting()
            Rules.WaitStep.RETRY -> connect()
        }
    }

    /**
     * Two minutes of waiting: "not answering", or, when the outside address asked for a sign-in, that address
     * (its sign-in comes up). Home refusing and the outside address wanting a sign-in is also what another
     * network with some device at the home address looks like after the sign-in ended: there, waiting or
     * Retry would never end.
     */
    private fun giveUpWaiting() {
        val remote = prefs.getString("remote", null)?.takeIf { it.isNotBlank() }
        val end = Rules.waitingGivesUp(waitingOutside)
        AppLog.add("connect", "CineHarbor did not come back within two minutes — ${if (end == Rules.GiveUp.SIGN_IN && remote != null) "the outside address asks for a sign-in: opening it" else "not answering"}")
        if (end == Rules.GiveUp.SIGN_IN && remote != null) openOutsideSignIn(remote) else showOffline()
    }

    /**
     * The waiting screen's "Sign in" (shown only while the outside address asked for a sign-in, Rules.signInButton):
     * at once what the give-up would do after two minutes.
     */
    private fun signInFromWaiting() {
        // Nothing while a look runs, as Retry: its end would put the waiting screen back over the sign-in.
        if (!Rules.waitingSignInNow(screen, connecting)) return
        val remote = prefs.getString("remote", null)?.takeIf { it.isNotBlank() } ?: return
        AppLog.add("login", "Sign in tapped on the waiting screen — opening the outside address")
        openOutsideSignIn(remote)
    }

    /**
     * The waiting ends on the outside address, whose redirect brings Cloudflare's sign-in up: the browser sign-in
     * (onPageStarted -> browserLogin -> openSignInBrowser, the one place it opens), or the sign-in inside the app
     * after "Sign in here".
     */
    private fun openOutsideSignIn(remote: String) {
        endWaiting()
        openWeb(remote)
    }

    /** The waiting is over (the page is up, or another screen took over): no retry, and the next one counts anew. */
    private fun endWaiting() {
        main.removeCallbacks(retryWaiting)
        waitingSince = 0L
        waitingPath = "/"
        waitingOutside = null
        waitingShown = null
    }

    /** First start without the setup link: ask for the home address. */
    private fun showSetup() {
        endWaiting()
        val col = column()
        screen = Rules.Screen.SETUP
        text(col, "CineHarbor", 26f)
        text(col, "הכי פשוט: פתח את CineHarbor בדפדפן → הגדרות → אפליקציית אנדרואיד → \"פתח את האפליקציה עם ההגדרות של הבית\".\nאו הקלד את כתובת הבית:", 14f, "#9CA3AF")
        val input = EditText(this)
        input.hint = "home.example.com"
        input.inputType = InputType.TYPE_TEXT_VARIATION_URI
        input.setTextColor(Color.WHITE)
        input.setHintTextColor(Color.parseColor("#6B7280"))
        // The saved address as it is (Rules.formShown), remembered: Continue on a box nobody edited writes nothing.
        val shown = Rules.formShown(prefs.getString("lan", null), prefs.getString("remote", null))
        input.setText(shown)
        col.addView(input)
        // Said under the box when what was typed is not a plain web address; nothing is saved then.
        val wrong = text(col, Rules.FORM_NOT_ADDRESS, 14f, "#FCA5A5")
        wrong.visibility = View.GONE
        val go = Button(this)
        go.text = "המשך · Continue"
        go.setOnClickListener {
            // An edited box is saved as a setup link would save it (Rules.formSave -> Rules.formAddress): the Mac's own
            // address (a private network) as the home address, with its scheme and port; any other as the outside address.
            when (val entry = Rules.formSave(shown, input.text.toString())) {
                Rules.FormEntry.Empty -> {}
                // Nobody edited the box: nothing is written, and Continue goes on as it does.
                Rules.FormEntry.Unchanged -> connect()
                Rules.FormEntry.NotAddress -> {
                    wrong.visibility = View.VISIBLE
                    AppLog.add("setup", "the address typed in the form is not a plain web address — nothing saved")
                }
                is Rules.FormEntry.Ok -> {
                    prefs.edit().putString(if (entry.home) "lan" else "remote", entry.address).apply()
                    connect()
                }
            }
        }
        col.addView(go)
    }

    // ---------- updates ----------
    //
    // Like a store app: the new version downloads quietly in the background (no messages) and installs by
    // itself when the app is closed or in the background. Android asks once, the first time (it has to:
    // "allow CineHarbor to install updates" and one confirm); from then on there is nothing to press.

    data class Update(val version: String, val code: Long, val url: String, val sha256: String, val notes: String)

    private var lastCheck = 0L
    @Volatile private var latest: Update? = null
    /** The downloaded, verified update waiting to be installed. */
    @Volatile private var ready: Pair<Update, java.io.File>? = null
    @Volatile private var downloading = false
    /**
     * When the running install started (SystemClock.elapsedRealtime), or 0 when none waits for Android's
     * answer. Not a plain "installing" flag: an answer that never comes must not block updates for ever.
     */
    @Volatile private var installStartedAt = 0L
    /** The Update button was tapped while the download ran: install when it ends (main thread only). */
    private var installAfterDownload = false
    private var askedPermission = false
    /** The running install started by itself (no tap): never pop Android's confirm screen up for it. */
    @Volatile private var autoInstall = false
    /**
     * The install session the app committed last (0 while none is made yet): only Android's answer for it is
     * taken (Rules.installAnswerOurs). Set on the install's thread before the commit, read on the main thread.
     */
    @Volatile private var installSession = 0
    /**
     * The session Android asked the owner about (its question ends the install's waiting), until its final answer
     * came: the owner's Cancel or a failure is then logged as the install's own, with Android's message
     * (Rules.finalAfterQuestion). 0 for none. Main thread only.
     */
    private var installAsked = 0
    /**
     * The mark of the install waiting here (Rules.newInstallToken), null while none was committed by this activity. It
     * travels in the Intent of the PendingIntent the install gives Android, so only Android's answer carries it.
     * Memory only, never logged: a new screen or a new process has none, and takes no answer. Main thread only.
     */
    private var installToken: String? = null

    /** Is there a newer app? If so, fetch it quietly. (The screens update by themselves; this is only the app.) */
    private fun checkForUpdate() {
        lastCheck = System.currentTimeMillis()
        thread {
            try {
                val c = URL("$UPDATES/android/manifest.json?x=${System.currentTimeMillis() / 60000}").openConnection() as HttpURLConnection
                c.connectTimeout = 8000
                c.readTimeout = 8000
                val j = JSONObject(c.inputStream.bufferedReader().readText())
                val u = Update(j.optString("version"), j.optLong("versionCode"), j.optString("url"), j.optString("sha256"), j.optString("notes"))
                if (u.code <= versionCode || u.url.isEmpty()) return@thread
                latest = u
                download(u)
            } catch (e: Exception) {
                AppLog.add("update", "check failed: ${e.message}")
            }
        }
    }

    /** Takes the one download slot; false when a download already runs (checked and set under one lock). */
    @Synchronized
    private fun claimDownload(): Boolean {
        if (downloading) return false
        downloading = true
        return true
    }

    /**
     * Downloads the update into the app's own storage and checks its fingerprint. Silent. Every way out
     * hands a waiting Update tap to [downloadEnded], except "another download runs": that one's end does.
     */
    private fun download(u: Update) {
        if (ready?.first?.code == u.code) {
            onMain { downloadEnded() }
            return
        }
        if (!claimDownload()) return
        try {
            val dir = java.io.File(cacheDir, "updates").apply { mkdirs() }
            val name = "cineharbor-${u.code}.apk"
            dir.listFiles()?.forEach { if (it.name != name) it.delete() }
            val file = java.io.File(dir, name)
            if (!(file.exists() && (u.sha256.isEmpty() || sha256(file) == u.sha256))) {
                // A file of its own: another activity's download may run at the same time (Rules.downloadFile).
                val tmp = Rules.downloadFile(dir, u.code)
                try {
                    val c = URL(u.url).openConnection() as HttpURLConnection
                    c.connectTimeout = 15000
                    c.readTimeout = 60000
                    c.inputStream.use { input -> tmp.outputStream().use { input.copyTo(it, 64 * 1024) } }
                    if (u.sha256.isNotEmpty() && sha256(tmp) != u.sha256) {
                        AppLog.add("update", "download did not match its fingerprint — discarded")
                        return
                    }
                    // Not "ready" with a file that is not there.
                    if (!tmp.renameTo(file)) throw java.io.IOException("the downloaded file could not be kept")
                } finally {
                    // Discarded, failed or renamed: nothing of this download is left under its own name.
                    tmp.delete()
                }
            }
            ready = u to file
            AppLog.add("update", "app ${u.version} downloaded — installs when the app is in the background")
        } catch (e: Exception) {
            AppLog.add("update", "download failed: ${e.message}")
        } finally {
            // Cleared before the hand-over is posted, so the main thread sees the download as ended.
            downloading = false
            onMain { downloadEnded() }
        }
    }

    /** Main thread: a download ended (or found its file already there); carry out a waiting Update tap. */
    private fun downloadEnded() {
        when (Rules.downloadEnded(installAfterDownload, downloading, ready != null)) {
            Rules.DownloadEnd.NOTHING -> {}
            Rules.DownloadEnd.INSTALL -> {
                installAfterDownload = false
                install(userAsked = true)
            }
            Rules.DownloadEnd.FORGET -> {
                installAfterDownload = false
                AppLog.add("update", "the download failed, so the Update tap was not carried out — the next tap tries again")
            }
        }
    }

    private fun sha256(f: java.io.File): String {
        val d = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                d.update(buf, 0, n)
            }
        }
        return d.digest().joinToString("") { "%02x".format(it) }
    }

    /** Android 12+, allowed to install, and the app installed itself last time: updates need no tap. */
    private fun canUpdateSilently(): Boolean {
        if (Build.VERSION.SDK_INT < 31 || !packageManager.canRequestPackageInstalls()) return false
        return try {
            packageManager.getInstallSourceInfo(packageName).installingPackageName == packageName
        } catch (e: Exception) {
            false
        }
    }

    override fun onStop() {
        visible = false
        // Away, the app does not look by itself: its return looks anyway (onResume).
        stopSelfLook()
        super.onStop()
        // Left the app: a ready update installs now, out of sight (the next open is the new version).
        if (ready != null && !isChangingConfigurations && canUpdateSilently()) install(userAsked = false)
    }

    /**
     * Installs the downloaded update. Without a tap (userAsked = false) only when Android allows it silently;
     * otherwise from the page's "Update" button: Android's one-time permission and confirm, nothing else.
     */
    private fun install(userAsked: Boolean) {
        val (u, file) = ready ?: return
        val now = SystemClock.elapsedRealtime()
        if (Rules.installBusy(installStartedAt, now)) {
            if (userAsked) AppLog.add("update", "an install is already waiting for Android's answer")
            return
        }
        if (installStartedAt != 0L) AppLog.add("update", "Android never answered the last install — starting again")
        installStartedAt = 0L
        if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
            if (!userAsked) return
            askedPermission = true
            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
            return // continues in onResume
        }
        installStartedAt = now
        autoInstall = !userAsked
        // Its session is made on the thread below; until then no answer is this install's. An older session asked
        // about is forgotten: one install at a time, and its late answer is not this one's.
        installSession = 0
        installAsked = 0
        // A new mark for this install: an older install's late answer carries its own, and is not this one's.
        val token = Rules.newInstallToken()
        installToken = token
        AppLog.add("update", "installing ${u.version}${if (userAsked) "" else " (automatic)"}")
        thread {
            try {
                val installer = packageManager.packageInstaller
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
                params.setAppPackageName(packageName)
                if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                val id = installer.createSession(params)
                // Before the commit, so the answer always finds it.
                installSession = id
                installer.openSession(id).use { session ->
                    file.inputStream().use { input ->
                        session.openWrite("cineharbor.apk", 0, file.length()).use { out ->
                            input.copyTo(out, 64 * 1024)
                            session.fsync(out)
                        }
                    }
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                    // The session in an extra of the app's own: Android adds its own session extra to every answer
                    // only on newer versions. The install's mark goes next to it, the same way: Android sends the
                    // answer through this PendingIntent and fills its own extras in beside the app's (it never
                    // removes them), and no other app can read them, so only Android's answer carries the mark.
                    // Android's own extras cannot do that: the session's number can be learned by any app.
                    val status = Intent(this, MainActivity::class.java).setAction(ACTION_INSTALL_STATUS)
                        .putExtra(EXTRA_INSTALL_SESSION, id).putExtra(EXTRA_INSTALL_TOKEN, token)
                        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    session.commit(PendingIntent.getActivity(this, id, status, flags).intentSender)
                }
            } catch (e: Exception) {
                // Only this install's own mark: a later install cannot have started (busy for 2 minutes).
                installStartedAt = 0L
                AppLog.add("update", "install failed: ${e.message}")
            }
        }
    }

    /**
     * Android's answer: confirm once (first update only), or the result. [newActivity]: the answer started a
     * new activity (the one that installed is gone), so whether the install was tapped is not known.
     */
    private fun onInstallStatus(intent: Intent, newActivity: Boolean = false) {
        // Any app can send this exported activity an "install status". The install's mark is read first: an answer
        // without exactly that mark is not the app's, and nothing else of it is read or used (Rules.readInstallAnswer).
        // A new activity (newActivity) has no mark, so it reads nothing of any answer. Every read of the answer is
        // made there, inside one try: an answer whose extras cannot be read is one log line, never the end of the app.
        // Nothing below reads the Intent again. An answer that is not acted on is one log line that says which case it is
        // (Rules.installAnswerIgnored): with no install waiting here, without the mark, or unreadable.
        val answer = when (val a = Rules.readInstallAnswer(installToken, IntentAnswer(intent))) {
            is Rules.InstallAnswer.Read -> a
            Rules.InstallAnswer.NotOurs, Rules.InstallAnswer.NoneWaiting, is Rules.InstallAnswer.Unreadable -> {
                Rules.installAnswerIgnored(a)?.let { AppLog.add("update", it) }
                return
            }
        }
        val status = answer.status
        // Only the answer for the session this activity committed, while that install waits, is acted on.
        val answerSession = answer.session
        // A new activity (newActivity) committed nothing: its session and start time are 0, so it takes no answer.
        if (!Rules.installAnswerOurs(installSession, installStartedAt, answerSession)) {
            // The final answer of an install Android asked the owner about: its own, logged with Android's message,
            // and nothing else changes (its question already ended the waiting).
            if (Rules.finalAfterQuestion(installAsked, answerSession, final = status != PackageInstaller.STATUS_PENDING_USER_ACTION)) {
                installAsked = 0
                AppLog.add("update", if (status == PackageInstaller.STATUS_SUCCESS) "installed" else "not installed (status $status): ${answer.message}")
                return
            }
            AppLog.add("update", "an install answer that is not for an install waiting here (status $status) — ignored")
            return
        }
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                // Android's question is only read, and read before anything changes: a forged one is refused
                // and leaves the install waiting, so Android's own answer, which comes once the file is copied,
                // is still taken (it used to be ignored after a forged one had ended the waiting).
                val confirm = answer.question
                val question = confirm?.let { questionPackage(it) }
                if (confirm == null || question == null) {
                    AppLog.add("update", "the install answer asked to open something that is not Android's install question — ignored")
                    return
                }
                installStartedAt = 0L
                // Its final answer (the owner's Cancel, a failure) comes later, to an install no longer waiting.
                installAsked = installSession
                if (!Rules.popConfirm(tapped = !autoInstall, answerInNewActivity = newActivity)) {
                    AppLog.add("update", "Android wants a tap for this update — waiting for the Update button")
                    return
                }
                // A new Intent of the app's own: the question's action, the system installer (the one Android named,
                // when a system app in it takes the action), the session the app committed and the new-task flag,
                // nothing else (no component, data, extras or flags of the answer's). A refusal by
                // Android is one log line, never the end of the app: the next tap on Update starts a new install.
                val start = Intent(confirm.action).setPackage(question).putExtra(PackageInstaller.EXTRA_SESSION_ID, installSession).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                try {
                    startActivity(start)
                } catch (e: Exception) {
                    AppLog.add("update", "Android did not open its install question: ${e.javaClass.simpleName} — the next tap on Update tries again")
                }
            }
            PackageInstaller.STATUS_SUCCESS -> AppLog.add("update", "installed")
            else -> {
                installStartedAt = 0L
                AppLog.add("update", "not installed: ${answer.message}")
            }
        }
    }

    /**
     * The system app to start Android's install question [confirm] in, or null (Rules.confirmPackage). Main thread.
     * The answer's Intent is only read: its action, whether it names a component or a selector, its session, and the
     * package it names. The activities that take the action are listed for a clean Intent of that action alone, so
     * nothing the answer carries (a component, a selector, data or a type) can steer the list; the manifest's
     * `queries` make the installer visible on Android 11+, and only a system one counts. Among several, the one in the
     * package the answer named, when it is one of them; otherwise the first.
     */
    private fun questionPackage(confirm: Rules.Question): String? {
        val action = confirm.action ?: return null
        val found = try {
            @Suppress("DEPRECATION")
            packageManager.queryIntentActivities(Intent(action), 0)
        } catch (e: Exception) {
            emptyList()
        }
        val sys = android.content.pm.ApplicationInfo.FLAG_SYSTEM or android.content.pm.ApplicationInfo.FLAG_UPDATED_SYSTEM_APP
        val handlers = found.map {
            Rules.Handler(android.content.ComponentName(it.activityInfo.packageName, it.activityInfo.name).flattenToString(), (it.activityInfo.applicationInfo.flags and sys) != 0)
        }
        return Rules.confirmPackage(
            action,
            hasComponent = confirm.hasComponent,
            hasSelector = confirm.hasSelector,
            confirmSession = confirm.session,
            committedSession = installSession,
            handlers = handlers,
            named = confirm.named,
        )
    }

    /**
     * The reads of an install answer from the Intent that reached the activity (Rules.readInstallAnswer makes them,
     * the mark first, inside one try: any of them may throw on an answer another app made). Android's question
     * (EXTRA_INTENT) is only read: its action, whether it names a component or a selector, the session it names, and
     * the package it names (the installer Android means).
     */
    private class IntentAnswer(private val intent: Intent) : Rules.AnswerReads {
        override fun token(): String? = intent.getStringExtra(EXTRA_INSTALL_TOKEN)
        override fun status(): Int = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        override fun session(): Int = intent.getIntExtra(EXTRA_INSTALL_SESSION, intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, 0))
        override fun message(): String? = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        override fun question(): Rules.Question? {
            @Suppress("DEPRECATION")
            val q: Intent = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return null
            return Rules.Question(q.action, hasComponent = q.component != null, hasSelector = q.selector != null, session = q.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, 0), named = q.`package`)
        }
    }

    // ---------- bridge for the CineHarbor page ----------

    /**
     * One per WebView ([owner]): a page that was replaced, or an activity that is gone, may no longer act. Every
     * method asks allowed() first: only CineHarbor's own page, on a saved address by scheme, host and port
     * (Rules.onSavedAddress), gets an answer. Cloudflare's pages and other ports of the Mac open inside the app
     * but get nothing.
     */
    inner class Bridge(private val owner: WebView) {
        private fun allowed(): Boolean {
            var ok = false
            val latch = java.util.concurrent.CountDownLatch(1)
            main.post {
                val shown = !isDestroyed && owner === web
                ok = Rules.bridgeAllowed(shown, shown && Rules.onSavedAddress(owner.url, prefs.getString("lan", null), prefs.getString("remote", null)))
                latch.countDown()
            }
            latch.await(1, java.util.concurrent.TimeUnit.SECONDS)
            return ok
        }

        @JavascriptInterface
        fun version(): String = if (allowed()) version else ""

        @JavascriptInterface
        fun versionCode(): Long = if (allowed()) versionCode else 0L

        /** The app's own log (sent with CineHarbor's system log). */
        @JavascriptInterface
        fun log(): String = if (allowed()) AppLog.json() else "[]"

        /** The page's "update the app" button (shown only when the update cannot install by itself yet). */
        @JavascriptInterface
        fun updateApp() {
            if (!allowed()) return
            onMain {
                askedPermission = false
                val u = latest
                // "downloading" first, then "ready": the download sets ready before it clears downloading,
                // so one that ends between the two reads is seen as running or as ready, never as neither.
                val isDownloading = downloading
                val hasReady = ready != null
                when (Rules.updateTap(hasReady, isDownloading, u != null)) {
                    Rules.UpdateTap.INSTALL -> install(userAsked = true)
                    Rules.UpdateTap.AFTER_DOWNLOAD -> {
                        installAfterDownload = true
                        AppLog.add("update", "Update tapped during the download — installs when it ends")
                    }
                    Rules.UpdateTap.DOWNLOAD_THEN_INSTALL -> {
                        installAfterDownload = true
                        // Its end (or the end of a download that started meanwhile) installs: downloadEnded.
                        if (u != null) thread { download(u) }
                    }
                    Rules.UpdateTap.CHECK -> checkForUpdate()
                }
            }
        }

        /** The page saw that a newer app is out: look now (it downloads quietly, installs when the app is left). */
        @JavascriptInterface
        fun checkUpdates() {
            if (!allowed()) return
            onMain { if (System.currentTimeMillis() - lastCheck > 60_000L) checkForUpdate() }
        }

        /** "silent": a newer app installs by itself when the app is in the background; "tap": it needs one tap (first time only); "": none. */
        @JavascriptInterface
        fun updateState(): String = when {
            !allowed() || latest == null -> ""
            canUpdateSilently() -> "silent"
            else -> "tap"
        }

        @JavascriptInterface
        fun device(): String = if (allowed()) "${Build.MANUFACTURER} ${Build.MODEL} · Android ${Build.VERSION.RELEASE}" else ""

        @JavascriptInterface
        fun openExternal(url: String) {
            if (allowed()) onMain { this@MainActivity.openExternal(url) }
        }

        /**
         * The mini player's list changed: while something plays on a TV, the "playing on TV"
         * notification (lock screen too). It ends by itself when nothing plays.
         */
        /**
         * "Share" on a title's page: the phone's share sheet with the page's text (a title and a magnet). The WebView has
         * no share sheet of its own. The text itself is never logged.
         */
        @JavascriptInterface
        fun share(title: String?, text: String?) {
            if (!allowed() || text.isNullOrBlank()) return
            onMain { shareText(title ?: "", text) }
        }

        @JavascriptInterface
        fun nowPlaying(count: Int) {
            if (!allowed() || count <= 0) return
            onMain { startPlaybackNotification() }
        }

        /**
         * The page's requests keep failing (two looks of the mini player without an answer): look again at the
         * address and, outside home, at the sign-in. At most every 25 s, below the page's own 30 s (Rules.pageRecheckDue).
         */
        @JavascriptInterface
        fun lookAgain() {
            if (!allowed()) return
            onMain {
                val now = SystemClock.elapsedRealtime()
                if (Rules.pageRecheckDue(lastPageRecheck, now)) {
                    lastPageRecheck = now
                    recheckRoute("page")
                }
            }
        }

        /**
         * Sound on the phone (the mini player's toggle): the sound of Core's record [id] on this phone (headphones or its speaker),
         * played by the notification's service, which also shows the card. The page tells Core first; Core mutes the TV.
         */
        @JavascriptInterface
        fun phoneSoundStart(id: String?) {
            if (id == null || !allowed() || !Regex("^[0-9a-f]{32}$").matches(id)) return
            onMain {
                val b = base ?: return@onMain
                try {
                    val i = Intent(this@MainActivity, PlaybackService::class.java).setAction(PlaybackService.ACTION_SOUND_START).putExtra(PlaybackService.EXTRA_BASE, b).putExtra(PlaybackService.EXTRA_SOUND, id)
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(i) else startService(i)
                } catch (e: Exception) {
                    AppLog.add("sound", "not started: ${e.javaClass.simpleName}")
                }
            }
        }

        @JavascriptInterface
        fun phoneSoundStop() {
            if (!allowed()) return
            onMain { soundIntent(PlaybackService.ACTION_SOUND_STOP) }
        }

        @JavascriptInterface
        fun phoneSoundResync() {
            if (!allowed()) return
            onMain { soundIntent(PlaybackService.ACTION_SOUND_RESYNC) }
        }

        /** The record whose sound plays on this phone now ('' for none). */
        @JavascriptInterface
        fun phoneSoundId(): String = if (allowed()) PlaybackService.soundId ?: "" else ""

        /**
         * The page tells the home's addresses (Core's /api/app/setup, at each page load). Nothing is saved from
         * here: a change is asked with the setup link's question, and saved only on a yes (Rules.pageServers).
         */
        @JavascriptInterface
        fun setServers(lan: String?, remote: String?) {
            if (!allowed()) return
            onMain { pageServers(lan, remote) }
        }

        // ---- offline copies for a flight (the page's "Take on a flight" and "On the phone") ----

        /** This app copies films to the phone: the page shows "Take on a flight". */
        @JavascriptInterface
        fun offlineSupported(): Boolean = allowed()

        /**
         * This phone's id, which the page sends to Core as X-CineHarbor-Device (the copying sends it too), so each phone
         * has its own list. Random, made once, kept in the app's prefs.
         */
        @JavascriptInterface
        fun offlineDeviceId(): String = if (allowed()) OfflineWork.deviceId(this@MainActivity) else ""

        /** The phone's free room where the copies go, in bytes, for the page's "your phone has 41 GB free". */
        @JavascriptInterface
        fun offlineFreeBytes(): Long = if (allowed()) OfflineWork.freeBytes(this@MainActivity) else 0L

        /** The native "On the phone" screen (the one that works on a plane). */
        @JavascriptInterface
        fun offlineOpen() {
            if (!allowed()) return
            onMain { openOffline("the page asked") }
        }

        /** Copy what the Mac has ready now, if on Wi-Fi (else as soon as the phone is on Wi-Fi; never on mobile data). */
        @JavascriptInterface
        fun offlineSync() {
            if (!allowed()) return
            OfflineWork.copyNow(this@MainActivity)
            OfflineWork.report(this@MainActivity)
        }

        /**
         * The copying now, for the page's "On the phone" (app 1.9.1): a run under way, its item and share, and the last
         * run's time, end and count (Offline.statusJson). "Copy now" said nothing before; now the page says what came of it.
         */
        @JavascriptInterface
        fun offlineStatus(): String = if (allowed()) OfflineWork.statusJson(this@MainActivity) else ""

        /**
         * Play a copy on the phone now, in the app's offline player (app 1.9.3: the page's "Play" on "On the phone" and
         * on a title's page). [id] is Core's item id, which the phone keeps as its own. False: not on this phone.
         */
        @JavascriptInterface
        fun offlinePlay(id: String?): Boolean {
            if (!allowed() || !Offline.idOk(id)) return false
            val item = try { OfflineWork.store(this@MainActivity).get(id!!) } catch (e: Exception) { null }
            if (item == null || !item.copied || item.removed) return false
            onMain {
                try {
                    startActivity(Intent(this@MainActivity, OfflinePlayerActivity::class.java).putExtra(OfflinePlayerActivity.EXTRA_ID, id))
                } catch (e: Exception) {
                    AppLog.add("offline", "the player did not open: ${e.javaClass.simpleName}")
                }
            }
            return true
        }

        /**
         * "Copy on mobile data" (app 1.9.3): the owner allows this one item on mobile data, by his tap (the page shows the
         * size on the button; no dialog). Never while roaming. False: the phone does not know the item yet.
         */
        @JavascriptInterface
        fun offlineCopyOnMobile(id: String?): Boolean {
            if (!allowed() || !Offline.idOk(id)) return false
            return OfflineWork.copyOnMobile(this@MainActivity, id!!)
        }

        /** Stop a copy on mobile data: the allowance goes, the copy under way stops (its part stays for Wi-Fi). */
        @JavascriptInterface
        fun offlineStopMobile(id: String?) {
            if (!allowed() || !Offline.idOk(id)) return
            OfflineWork.stopMobile(this@MainActivity, id!!)
        }

        /** The items this phone allowed on mobile data, as a JSON list of ids (the page's Stop on the row). */
        @JavascriptInterface
        fun offlineMobileAllowed(): String = if (!allowed()) "[]" else try {
            OfflineWork.store(this@MainActivity).read().filter { it.mobileOk && !it.copied && !it.removed }.joinToString(",", "[", "]") { SoundHttp.jsonString(it.id) }
        } catch (e: Exception) {
            "[]"
        }
    }

    /** Main thread: an order to the sound on the phone, only when it plays (a plain start of a running service). */
    private fun soundIntent(action: String) {
        if (PlaybackService.soundId == null) return
        try {
            startService(Intent(this, PlaybackService::class.java).setAction(action))
        } catch (e: Exception) {
            AppLog.add("sound", "not sent: ${e.javaClass.simpleName}")
        }
    }

    private var askedNotifications = false

    /** Main thread: the page says something plays on a TV (or the owner just allowed notifications). */
    private fun startPlaybackNotification() {
        val b = base ?: return
        // A card already up on this address: nothing to do (the page says so again while something plays).
        if (!Rules.startNeeded(PlaybackService.alive, PlaybackService.aliveBase, b)) return
        // Android 13+: notifications need the user's OK (asked once).
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            if (!askedNotifications && !prefs.getBoolean("askedNotifications", false)) {
                askedNotifications = true
                prefs.edit().putBoolean("askedNotifications", true).apply()
                requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), Rules.NOTIFICATION_REQUEST)
            }
            return
        }
        try {
            val i = Intent(this, PlaybackService::class.java).putExtra(PlaybackService.EXTRA_BASE, b)
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i) else startService(i)
        } catch (e: Exception) {
            // In the background Android does not allow starting it: next time the app is open.
            AppLog.add("notification", "not started: ${e.message}")
        }
    }

    /** "Allow notifications?" answered: a yes starts the card now (the page tells the app only on a change). */
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (Rules.startAfterAnswer(requestCode, grantResults.map { it == android.content.pm.PackageManager.PERMISSION_GRANTED })) {
            AppLog.add("notification", "notifications allowed — starting the card")
            startPlaybackNotification()
        }
    }

    /**
     * Main thread: a running card polls [base] too. It never learned of a move between home and outside, so it
     * kept polling the address it started with. A plain start of a service that is in the foreground is
     * allowed; it only changes the address (PlaybackService.ACTION_BASE), and starts nothing.
     */
    private fun tellService() {
        val b = base ?: return
        if (!Rules.tellNeeded(PlaybackService.alive, PlaybackService.aliveBase, b)) return
        try {
            startService(Intent(this, PlaybackService::class.java).setAction(PlaybackService.ACTION_BASE).putExtra(PlaybackService.EXTRA_BASE, b))
        } catch (e: Exception) {
            AppLog.add("notification", "could not tell the card the new address: ${e.message}")
        }
    }

    companion object {
        const val UPDATES = "https://updates.cineharbor.app"
        /** "On the phone" opened by itself once in this run (the app's process): not again at every "not answering". */
        private var offlineOpened = false
        private const val OFFLINE_BUTTON = "בטלפון · On the phone"
        /**
         * Addresses the owner answered Cancel to, since the process started: the page's setServers does not ask
         * them again ("until the app is started again"). Main thread only; kept across a recreation of the activity.
         */
        private val cancelledSetups = HashSet<Rules.SetupChange.Ask>()
        const val ACTION_INSTALL_STATUS = "app.cineharbor.android.INSTALL_STATUS"
        /** The install session an answer is for, put in by the app itself when it commits (onInstallStatus). */
        private const val EXTRA_INSTALL_SESSION = "app.cineharbor.android.INSTALL_SESSION"
        /** The install's mark, put in by the app itself when it commits, next to its session (installToken). */
        private const val EXTRA_INSTALL_TOKEN = "app.cineharbor.android.INSTALL_TOKEN"
        /**
         * Saved settings: when the app last opened the browser for a sign-in (SystemClock.elapsedRealtime), so
         * that its link is taken, also after the app was ended meanwhile (Rules.authLinkAccepted).
         */
        private const val PREF_SIGN_IN_ASKED = "signInAskedAt"
        /** The name the page finds the app under (window.CineHarborApp). */
        const val BRIDGE = "CineHarborApp"
        /** How long a look at the home address may take (it is on this network or it is not), and at the outside one. */
        private const val LAN_PROBE_MS = 1500
        private const val REMOTE_PROBE_MS = 4000
        /** recheckRoute's reason for the app's own look (Rules.selfLookAfter): no settling delay, as for the page's ask. */
        private const val SELF_LOOK = "again"
        // Kept across a recreation of the activity (onSaveInstanceState -> restore).
        private const val SAVED_BASE = "base"
        private const val SAVED_URL = "url"
        private const val SAVED_SHARE = "share"
        private const val SAVED_LOGIN_HERE = "loginHere"
        private const val SAVED_LOGIN_AT = "loginAt"
        private const val SAVED_SETUP = "setup"
        private const val SAVED_SETUP_LAN = "setupLan"
        private const val SAVED_SETUP_REMOTE = "setupRemote"
    }
}

/** The last 200 things worth knowing (start, connection, errors), for the system log. */
object AppLog {
    private val items = ArrayDeque<JSONObject>()
    private val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US)

    @Synchronized
    fun add(kind: String, msg: String) {
        items.addLast(JSONObject().put("at", fmt.format(Date())).put("kind", kind).put("msg", msg.take(500)))
        while (items.size > 200) items.removeFirst()
    }

    @Synchronized
    fun json(): String = JSONArray(items.toList()).toString()
}
